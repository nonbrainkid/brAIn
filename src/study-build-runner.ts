import type { ChannelEvent } from './channels.js';
import { SubscriptionInactiveError } from './subscriptions.js';
import { runStudyBuild, studyPlannerCopy, studyQuestionMarker, type StudyPlannerOptions } from './study-planner.js';
import type { ClaimedStudyBuild, StudyBuildJob, StudyBuildResult, StudyStore } from './study-store.js';

/**
 * The background loop of the smart study planner (docs/SMART_PLANNER.md, "Background builds"). A plan build calls a slow
 * model (up to STUDY_PLAN_TIMEOUT_MS), so the inbox loop only accepts it (gates, daily count, one row in study_plan_jobs,
 * the progress line as the reply) and this loop runs it, at most `concurrency` at a time, then sends the preview as its own
 * message. Nothing here is a fire-and-forget promise: the row is the build.
 *
 * - One row per owner, so one build in flight per owner. The row is deleted only after the owner has been told the outcome.
 * - A worker that dies leaves a lease that expires; the next claim resumes the build. The finished outcome is stored before
 *   it is sent, so a retried send never calls the model (or creates a second preview) again.
 * - After `maxAttempts` claims, or past the job's expiry, the build ends: the count is given back and the owner gets the
 *   localised failure line.
 * - stop() lets running builds finish within a grace period, then releases the rest to the queue for the next start.
 */

export type StudyBuildQueue = Pick<StudyStore, 'claimBuild' | 'renewBuild' | 'saveBuildResult' | 'finishBuild' | 'releaseBuild'>;

export interface StudyBuildHandlers {
  /** Runs the slow part. `check` throws when the lease is lost or the worker is shutting down. */
  build(job: StudyBuildJob, check: () => Promise<void>): Promise<StudyBuildResult>;
  /** Sends the outcome to the owner. */
  deliver(job: StudyBuildJob, result: StudyBuildResult): Promise<void>;
  /** The build cannot finish: gives its count back and tells the owner. */
  failed(job: StudyBuildJob): Promise<void>;
  /** The owner lost access (or cannot be reached): gives the count back, tells no one. */
  dropped(job: StudyBuildJob): Promise<void>;
  /** A delivery error that retrying cannot fix, such as a blocked bot. */
  permanent?(error: unknown): boolean;
}

export interface StudyBuildRunnerOptions {
  queue: StudyBuildQueue;
  handlers: StudyBuildHandlers;
  concurrency: number;
  maxAttempts?: number;
  leaseSeconds?: number;
  pollMs?: number;
  now?: () => number;
}

class StudyBuildAbandoned extends Error {}

export class StudyBuildRunner {
  readonly #running = new Map<string, { subjectKey: string; done: Promise<void> }>();
  readonly #abandon = new Set<string>();
  readonly #maxAttempts: number;
  readonly #leaseSeconds: number;
  #paused = false;
  #loop: Promise<void> | null = null;

  constructor(private readonly options: StudyBuildRunnerOptions) {
    if (!Number.isInteger(options.concurrency) || options.concurrency < 1) throw new Error('The study build concurrency must be at least 1.');
    this.#maxAttempts = options.maxAttempts ?? 3;
    this.#leaseSeconds = options.leaseSeconds ?? 60;
  }

  get running(): number {
    return this.#running.size;
  }

  /** Claims jobs while there is a free slot. Returns how many it started. Never awaits a build. */
  async poll(): Promise<number> {
    let started = 0;
    while (!this.#paused && this.#running.size < this.options.concurrency) {
      const claimed = await this.options.queue.claimBuild(this.#leaseSeconds);
      if (!claimed) break;
      const run = this.#run(claimed).catch(() => console.error('A study plan build failed')).finally(() => this.#running.delete(claimed.leaseId));
      this.#running.set(claimed.leaseId, { subjectKey: claimed.subjectKey, done: run });
      started += 1;
    }
    return started;
  }

  /** Resolves when no build is running. */
  async idle(): Promise<void> {
    while (this.#running.size) await Promise.allSettled([...this.#running.values()].map(({ done }) => done));
  }

  /** Starts the polling loop. */
  start(): void {
    if (this.#loop) return;
    const pollMs = this.options.pollMs ?? 1_000;
    this.#loop = (async () => {
      while (!this.#paused) {
        let started = 0;
        try {
          started = await this.poll();
        } catch {
          console.error('Study plan queue poll failed');
        }
        if (this.#paused) break;
        await new Promise((resolve) => setTimeout(resolve, started ? 100 : pollMs));
      }
    })();
  }

  /** Stops claiming new builds. Running ones continue until stop(). */
  pause(): void {
    this.#paused = true;
  }

  /** Waits up to graceMs for running builds, then releases the others to the queue (the next worker resumes them). */
  async stop(graceMs: number): Promise<void> {
    this.#paused = true;
    await this.#loop?.catch(() => undefined);
    const finished = Promise.allSettled([...this.#running.values()].map(({ done }) => done));
    let timer: NodeJS.Timeout | undefined;
    const timedOut = await Promise.race([finished.then(() => false), new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(true), graceMs); })]);
    if (timer) clearTimeout(timer);
    if (!timedOut) return;
    // Still running: forbid any further step of those builds and hand them back now, so the next start resumes them at once.
    for (const [leaseId, { subjectKey }] of [...this.#running]) {
      this.#abandon.add(leaseId);
      await this.options.queue.releaseBuild(subjectKey, leaseId, 0).catch(() => undefined);
    }
  }

  async #run(claimed: ClaimedStudyBuild): Promise<void> {
    const { queue, handlers } = this.options;
    const { subjectKey, leaseId, job } = claimed;
    if (!job) {
      await queue.finishBuild(subjectKey, leaseId);
      return;
    }
    let lost = false;
    const check = async () => {
      if (lost || this.#abandon.has(leaseId)) throw new StudyBuildAbandoned();
    };
    const heartbeat = setInterval(() => {
      queue.renewBuild(subjectKey, leaseId, this.#leaseSeconds).then((renewed) => { if (!renewed) lost = true; }, () => { lost = true; });
    }, Math.max(1_000, this.#leaseSeconds * 1_000 / 3));
    heartbeat.unref();
    const now = (this.options.now ?? Date.now)();
    try {
      if (!claimed.result && (claimed.attempts > this.#maxAttempts || Date.parse(claimed.expiresAt) <= now)) {
        await handlers.failed(job);
        await queue.finishBuild(subjectKey, leaseId);
        return;
      }
      if (claimed.result && claimed.attempts > this.#maxAttempts + 2) {
        // The preview is stored and can be shown with «покажи план»; sending it keeps failing.
        await queue.finishBuild(subjectKey, leaseId);
        return;
      }
      let result = claimed.result;
      if (!result) {
        result = await handlers.build(job, check);
        await check();
        if (!await queue.saveBuildResult(subjectKey, leaseId, result)) throw new StudyBuildAbandoned();
      }
      await check();
      await handlers.deliver(job, result);
      await queue.finishBuild(subjectKey, leaseId);
    } catch (error) {
      if (error instanceof StudyBuildAbandoned) {
        // Shutting down: give the build back at once. A lost lease belongs to someone else already.
        if (!lost) await queue.releaseBuild(subjectKey, leaseId, 0).catch(() => undefined);
        return;
      }
      if (error instanceof SubscriptionInactiveError) {
        await handlers.dropped(job).catch(() => undefined);
        await queue.finishBuild(subjectKey, leaseId);
        return;
      }
      if (handlers.permanent?.(error)) {
        await handlers.dropped(job).catch(() => undefined);
        await queue.finishBuild(subjectKey, leaseId);
        return;
      }
      await queue.releaseBuild(subjectKey, leaseId, Math.min(60, 5 * claimed.attempts));
    } finally {
      clearInterval(heartbeat);
    }
  }
}

export interface StudyBuildGlue {
  /** The planner options for the owner of `event`; `check` is the build's own lease check, added to the access check. */
  optionsFor(event: ChannelEvent, check: () => Promise<void>): StudyPlannerOptions;
  send(chatId: string, text: string, buttons?: Array<{ text: string; data: string }>): Promise<void>;
  /** Remembers the planner's questions, so the owner's answer continues the request (the same record the inline path saves). */
  askQuestions(event: ChannelEvent, request: string, question: string): Promise<void>;
  refund(event: ChannelEvent): Promise<void>;
  permanent?(error: unknown): boolean;
}

/** The handlers a worker plugs into the runner: build with the planner, send with Telegram. */
export function studyBuildHandlers(glue: StudyBuildGlue): StudyBuildHandlers {
  return {
    build: async (job, check) => {
      const options = glue.optionsFor(job.event, check);
      const outcome = await runStudyBuild(job.event, options, job.language, job.request);
      if ('reply' in outcome) {
        const { text, buttons } = outcome.reply;
        return { reply: { text, ...(buttons?.length ? { buttons: buttons.map(({ text: label, data }) => ({ text: label, data })) } : {}) } };
      }
      return outcome;
    },
    deliver: async (job, result) => {
      if ('reply' in result) {
        await glue.send(job.event.chatId, result.reply.text, result.reply.buttons);
        return;
      }
      const question = `${studyQuestionMarker}${result.questions.join('\n')}`;
      await glue.askQuestions(job.event, result.request, question);
      await glue.send(job.event.chatId, question);
    },
    failed: async (job) => {
      await glue.refund(job.event);
      await glue.send(job.event.chatId, studyPlannerCopy(job.language).modelFailed);
    },
    dropped: (job) => glue.refund(job.event),
    ...(glue.permanent ? { permanent: glue.permanent } : {}),
  };
}
