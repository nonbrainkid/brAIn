/**
 * Twilio webhooks of the voice agent (docs/VOICE.md). Registered only for the flows whose flag is on; with every flag off
 * no /voice route exists (404). Every request must carry a valid X-Twilio-Signature over the full public URL and the POST
 * parameters, and the AccountSid of this deployment, before anything else is read: otherwise 403.
 *
 * - /voice/live/*    the owner's own call, started from Telegram only. The call opens with the one-time code sent in Telegram
 *                    (/voice/live/pin): until it is accepted nothing is read and nothing is done. Each utterance goes through the inbox to the worker,
 *                    which answers with the same agent; this process waits for the answer and speaks it.
 * - /voice/third/*   a call to a third party; one turn is computed here (voice-third-party.ts) with no access to user data.
 * - /voice/inbound   any call to a brAIn line: screened. Caller ID is never trusted and never unlocks private data.
 * - /voice/status    call end reports; the worker then sends the Telegram summary.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ChannelEvent } from './channels.js';
import type { VoiceAgentSettings } from './config.js';
import { saysGoodbye, saysNo, saysYes, screeningComplete, screeningSummary, disclosureLine } from './voice-rules.js';
import type { LiveBrief, ScreeningBrief, ThirdPartyBrief, VoiceOwner, VoiceSession, VoiceSessionStore } from './voice-session-store.js';
import { silenceTurn, thirdPartyTurn, type CallBrain } from './voice-third-party.js';
import { emptyTwiml, gatherTwiml, hangupTwiml, parseTwilioForm, redirectTwiml, rejectTwiml, spokenCode, speakable, twilioParam, validCallSid,
  validTwilioSignature, type TwilioParams, type VoiceLanguage } from './voice-twilio.js';

export type EnabledVoiceAgent = Extract<VoiceAgentSettings, { enabled: true }>;

export type VoiceWebhookStore = Pick<VoiceSessionStore, 'session' | 'sessionByCall' | 'answered' | 'saveTurn' | 'countEmpty' | 'end' | 'nextLiveTurn'
  | 'verifyPin' | 'waitForLiveReply' | 'liveReply' | 'abandonLiveTurn' | 'isBlocked' | 'createScreening'>;

export interface VoiceWebhookOptions {
  settings: EnabledVoiceAgent;
  store: VoiceWebhookStore;
  /** Telegram account whose inbox receives the owner's spoken requests. */
  telegramAccount: string;
  enqueue(event: ChannelEvent): Promise<void>;
  /** Privacy subject of a Telegram owner. */
  subjectFor(senderId: string): string;
  /** Language and time zone of a screening line's owner. */
  ownerFor(senderId: string): Promise<VoiceOwner>;
  /** The isolated model of third-party calls; absent: a fixed script is used. */
  brain?: CallBrain;
  now?: () => Date;
  /** How long one webhook waits for the worker before keeping the caller on hold (Twilio allows 15 s per request). */
  liveWaitMs?: number;
  log?: (line: string) => void;
}

const terminal = new Set(['completed', 'busy', 'no-answer', 'failed', 'canceled']);
const liveRedirects = 3;

const liveLines = {
  ru: {
    greeting: 'Это brAIn, слушаю вас. Можно создать заметку, задачу или напоминание, или спросить о расписании. Действия, которые что-то меняют, подтверждайте словом «да».',
    kazakh: 'Казахского голоса у телефонии пока нет, поэтому говорю по-русски.',
    more: 'Что-нибудь ещё? Если всё, скажите «пока».',
    bye: 'До связи! Итоги пришлю в Телеграм.',
    timeUp: 'Время разговора закончилось. Продолжим в Телеграме. До свидания!',
    wait: 'Секунду, думаю.',
    late: 'Не успеваю ответить, пришлю ответ в Телеграм. Что-нибудь ещё?',
    declined: 'Хорошо, не делаю.',
    failed: 'Не получилось передать запрос. Попробуйте ещё раз чуть позже.',
    pinPrompt: 'Это brAIn. Назовите или наберите код из Telegram.',
    pinWrong: 'Код не подошёл. Попробуйте ещё раз: назовите или наберите код из Telegram.',
    pinFailed: 'Код не подошёл. Звонок завершён. До свидания.',
  },
  en: {
    greeting: 'This is brAIn, I’m listening. You can create a note, a task or a reminder, or ask about your schedule. Confirm any change by saying yes.',
    kazakh: '',
    more: 'Anything else? If that’s all, say bye.',
    bye: 'Talk soon! I’ll send a summary to Telegram.',
    timeUp: 'Our time is up. Let’s continue in Telegram. Goodbye!',
    wait: 'One moment.',
    late: 'This is taking too long, I’ll send the answer to Telegram. Anything else?',
    declined: 'Okay, I won’t do it.',
    failed: 'I couldn’t pass that on. Please try again a bit later.',
    pinPrompt: 'This is brAIn. Please say or key in the code from Telegram.',
    pinWrong: 'That code did not match. Please try again: say or key in the code from Telegram.',
    pinFailed: 'That code did not match. This call is ending. Goodbye.',
  },
} as const;

const screeningLines = {
  ru: {
    // Generic on purpose: an unknown caller learns nothing about the owner, not even a name.
    greeting: 'Здравствуйте! Это ИИ-ассистент brAIn, я отвечаю на звонки этого номера. Разговор автоматически расшифровывается и передаётся владельцу номера. Представьтесь, пожалуйста, и скажите, по какому вопросу вы звоните.',
    askName: 'Спасибо. Как вас зовут?',
    askPurpose: 'Спасибо. По какому вопросу вы звоните?',
    done: 'Спасибо, я всё передам. До свидания!',
    silent: 'Вас не слышно. Перезвоните, пожалуйста, позже. До свидания!',
  },
  en: {
    greeting: 'Hello! This is brAIn, an AI assistant answering calls to this number. This call is transcribed automatically and passed on to the owner of the number. Please say your name and why you are calling.',
    askName: 'Thank you. What is your name?',
    askPurpose: 'Thank you. What are you calling about?',
    done: 'Thank you, I’ll pass this on. Goodbye!',
    silent: 'I can’t hear you. Please call back later. Goodbye!',
  },
} as const;

function voiceOf(language: VoiceOwner['language']): VoiceLanguage {
  return language === 'en' ? 'en' : 'ru';
}

export function registerVoiceRoutes(app: FastifyInstance, options: VoiceWebhookOptions): void {
  const { settings, store } = options;
  const now = options.now ?? (() => new Date());
  const log = options.log ?? ((line: string) => console.log(line));
  const waitMs = options.liveWaitMs ?? 9_000;
  const url = (path: string) => `${settings.baseUrl}${path}`;
  const signed = new WeakMap<FastifyRequest, TwilioParams>();

  app.register(async (scope) => {
    // Twilio posts application/x-www-form-urlencoded. The raw text is kept: the signature is checked before parsing anything.
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', { parseAs: 'string', bodyLimit: 32 * 1024 }, (_request, body, done) => done(null, body));
    scope.addHook('preHandler', async (request, reply) => {
      const params = parseTwilioForm(typeof request.body === 'string' ? request.body : '');
      if (!validTwilioSignature(settings.authToken, url(request.url), params, request.headers['x-twilio-signature'])
        || twilioParam(params, 'AccountSid') !== settings.accountSid) {
        log('Voice webhook rejected: invalid signature');
        return reply.code(403).header('cache-control', 'no-store').type('text/plain; charset=utf-8').send();
      }
      signed.set(request, params);
    });

    const xml = (reply: FastifyReply, body: string) =>
      reply.code(200).header('cache-control', 'no-store').type('text/xml; charset=utf-8').send(body);
    const query = (request: FastifyRequest, name: string): string | undefined => {
      const value = request.query && typeof request.query === 'object' ? Reflect.get(request.query, name) as unknown : undefined;
      return typeof value === 'string' && value.length <= 64 ? value : undefined;
    };
    const paramsOf = (request: FastifyRequest) => signed.get(request) ?? [];
    /** The session of this webhook, only for the very call it was created for. Without ?s= it is found by the call sid. */
    const sessionFor = async (request: FastifyRequest, kind?: VoiceSession['kind']) => {
      const id = query(request, 's');
      const callSid = twilioParam(paramsOf(request), 'CallSid');
      if (!validCallSid(callSid) || (!id && kind)) return null;
      const session = id ? await store.session(id) : await store.sessionByCall(callSid);
      if (!session || (kind && session.kind !== kind)) return null;
      if (session.callSid !== null && session.callSid !== callSid) return null;
      return { session, callSid };
    };
    const elapsed = (session: VoiceSession) => session.answeredAt ? (now().getTime() - session.answeredAt.getTime()) / 1000 : 0;

    scope.post('/voice/status', async (request, reply) => {
      // Outbound calls carry ?s=; a brAIn line's own status callback (screening) is matched by its call sid.
      const found = await sessionFor(request);
      const status = twilioParam(paramsOf(request), 'CallStatus') ?? '';
      if (found && terminal.has(status)) {
        const duration = Number(twilioParam(paramsOf(request), 'CallDuration'));
        await store.end(found.session.id, status, now(), Number.isInteger(duration) && duration >= 0 ? duration : undefined);
        log(`Voice call ended: ${found.session.kind}, ${status}`);
      }
      return xml(reply, emptyTwiml());
    });

    // ---------- the owner's own call ----------

    if (settings.flows.live) {
      const ownCall = (session: VoiceSession, params: TwilioParams) =>
        twilioParam(params, 'Direction') === 'outbound-api' && twilioParam(params, 'To') === (session.brief as LiveBrief | null)?.number;

      scope.post('/voice/live/answer', async (request, reply) => {
        const found = await sessionFor(request, 'live');
        if (!found || !ownCall(found.session, paramsOf(request)) || !await store.answered(found.session.id, found.callSid, now())) {
          return xml(reply, hangupTwiml([], 'ru'));
        }
        const { session } = found;
        const language = voiceOf(session.owner.language);
        // Whoever picks up hears nothing private and can do nothing until the code from Telegram is given.
        return xml(reply, pinGather(session, liveLines[language].pinPrompt));
      });

      const pinGather = (session: VoiceSession, line: string) => gatherTwiml({ lines: [line],
        action: url(`/voice/live/pin?s=${session.id}`), language: voiceOf(session.owner.language), timeoutSeconds: 8, dtmfDigits: 4 });

      scope.post('/voice/live/pin', async (request, reply) => {
        const found = await sessionFor(request, 'live');
        if (!found || found.session.state !== 'active' || !ownCall(found.session, paramsOf(request))) return xml(reply, hangupTwiml([], 'ru'));
        const { session } = found;
        const language = voiceOf(session.owner.language);
        const lines = liveLines[language];
        // A repeated delivery of the request that already unlocked this call must not end it.
        const verdict = session.pinAccepted ? 'ok' : await store.verifyPin(session.id, spokenCode(paramsOf(request)), now());
        if (verdict === 'ok') {
          const greeting = session.owner.language === 'kk' ? [lines.kazakh, lines.greeting] : [lines.greeting];
          return xml(reply, gatherTwiml({ lines: greeting, action: url(`/voice/live/turn?s=${session.id}`), language }));
        }
        if (verdict === 'wrong') return xml(reply, pinGather(session, lines.pinWrong));
        // Three wrong answers, an expired or already used code: nothing was read or done; the owner is told in Telegram.
        await store.end(session.id, 'pin-failed', now());
        log('Voice live call: code not accepted');
        return xml(reply, hangupTwiml([lines.pinFailed], language));
      });

      const speakReply = (session: VoiceSession, text: string) => {
        const language = voiceOf(session.owner.language);
        return gatherTwiml({ lines: [text], action: url(`/voice/live/turn?s=${session.id}`), language, timeoutSeconds: 8 });
      };

      scope.post('/voice/live/turn', async (request, reply) => {
        const found = await sessionFor(request, 'live');
        if (!found || found.session.state !== 'active' || !found.session.pinAccepted) return xml(reply, hangupTwiml([], 'ru'));
        const { session } = found;
        const language = voiceOf(session.owner.language);
        const lines = liveLines[language];
        const action = url(`/voice/live/turn?s=${session.id}`);
        if (elapsed(session) >= session.maxSeconds - 15 || session.turns >= settings.live.maxTurns) {
          await store.end(session.id, 'completed', now());
          return xml(reply, hangupTwiml([lines.timeUp], language));
        }
        // Speech can never become a command: a leading slash is dropped and the text is bounded.
        const heard = speakable(twilioParam(paramsOf(request), 'SpeechResult') ?? '', 600).replace(/^[/\s]+/u, '');
        if (!heard) {
          const empty = await store.countEmpty(session.id);
          if (empty >= 2) {
            await store.end(session.id, 'completed', now());
            return xml(reply, hangupTwiml([lines.bye], language));
          }
          return xml(reply, gatherTwiml({ lines: [lines.more], action, language }));
        }
        if (saysGoodbye(heard)) {
          await store.end(session.id, 'completed', now());
          return xml(reply, hangupTwiml([lines.bye], language));
        }
        let input: ChannelEvent['input'] | null = { kind: 'text', text: heard };
        if (session.pending && saysYes(heard)) input = { kind: 'decision', callbackId: '', data: session.pending.confirm };
        else if (session.pending && saysNo(heard)) {
          input = session.pending.decline ? { kind: 'decision', callbackId: '', data: session.pending.decline } : null;
        }
        const seq = await store.nextLiveTurn(session.id);
        if (seq === null) return xml(reply, hangupTwiml([], language));
        if (!input) return xml(reply, gatherTwiml({ lines: [lines.declined], action, language }));
        if (input.kind === 'decision') input = { ...input, callbackId: `voice:${session.id}:${seq}` };
        const { senderId, language: ownerLanguage } = session.owner;
        try {
          await options.enqueue({
            provider: 'telegram', accountId: options.telegramAccount, eventId: `voice:${session.id}:${seq}`,
            receivedAt: now().toISOString(), chatId: senderId, senderId, languageHint: ownerLanguage, provenance: 'direct',
            channel: 'voice', voiceSession: { id: session.id, seq }, input,
          });
        } catch {
          log('Voice webhook: inbox unavailable');
          return xml(reply, gatherTwiml({ lines: [lines.failed], action, language }));
        }
        const answer = await store.waitForLiveReply(session.id, seq, waitMs);
        if (answer !== null) return xml(reply, speakReply(session, answer));
        return xml(reply, redirectTwiml(url(`/voice/live/wait?s=${session.id}&t=${seq}&n=1`), { line: lines.wait, language }));
      });

      scope.post('/voice/live/wait', async (request, reply) => {
        const found = await sessionFor(request, 'live');
        const seq = Number(query(request, 't'));
        const round = Number(query(request, 'n'));
        if (!found || found.session.state !== 'active' || !found.session.pinAccepted || !Number.isSafeInteger(seq) || seq < 1 || !Number.isInteger(round)
          || round < 1 || round > liveRedirects) return xml(reply, hangupTwiml([], 'ru'));
        const { session } = found;
        const language = voiceOf(session.owner.language);
        const answer = await store.waitForLiveReply(session.id, seq, waitMs);
        if (answer !== null) return xml(reply, speakReply(session, answer));
        if (round < liveRedirects) {
          return xml(reply, redirectTwiml(url(`/voice/live/wait?s=${session.id}&t=${seq}&n=${round + 1}`), { language }));
        }
        // Too slow: the worker's answer goes to Telegram instead, unless it arrived at this very moment.
        if (!await store.abandonLiveTurn(session.id, seq)) {
          const late = await store.liveReply(session.id, seq);
          if (late !== null) return xml(reply, speakReply(session, late));
        }
        return xml(reply, gatherTwiml({ lines: [liveLines[language].late], action: url(`/voice/live/turn?s=${session.id}`), language }));
      });
    }

    // ---------- calls to third parties ----------

    if (settings.flows.thirdParty) {
      scope.post('/voice/third/answer', async (request, reply) => {
        const found = await sessionFor(request, 'third-party');
        const params = paramsOf(request);
        const brief = found?.session.brief as ThirdPartyBrief | null | undefined;
        if (!found || !brief || twilioParam(params, 'Direction') !== 'outbound-api' || twilioParam(params, 'To') !== brief.number
          || !await store.answered(found.session.id, found.callSid, now())) return xml(reply, hangupTwiml([], 'ru'));
        // Answering machine or fax (MachineDetection): hang up without leaving anything on a recording.
        if (/^(?:machine|fax)/u.test(twilioParam(params, 'AnsweredBy') ?? '')) {
          await store.end(found.session.id, 'voicemail', now());
          return xml(reply, hangupTwiml([], brief.calleeLanguage));
        }
        // The disclosure is always the first thing the other party hears.
        const opening = [disclosureLine(brief.name, brief.calleeLanguage), brief.question];
        await store.saveTurn(found.session.id, 0, { transcript: opening.map((text) => ({ speaker: 'brain' as const, text })),
          turns: 0, emptyTurns: 0 });
        return xml(reply, gatherTwiml({ lines: opening, action: url(`/voice/third/turn?s=${found.session.id}`),
          language: brief.calleeLanguage, timeoutSeconds: 7 }));
      });

      scope.post('/voice/third/turn', async (request, reply) => {
        const found = await sessionFor(request, 'third-party');
        const brief = found?.session.brief as ThirdPartyBrief | null | undefined;
        if (!found || !brief || found.session.state !== 'active') return xml(reply, hangupTwiml([], 'ru'));
        const { session } = found;
        const action = url(`/voice/third/turn?s=${session.id}`);
        const heard = speakable(twilioParam(paramsOf(request), 'SpeechResult') ?? '', 1000);
        if (!heard) {
          const silence = silenceTurn(brief, await store.countEmpty(session.id));
          if (silence.hangup) {
            await store.end(session.id, 'completed', now());
            return xml(reply, hangupTwiml(silence.say, brief.calleeLanguage));
          }
          return xml(reply, gatherTwiml({ lines: silence.say, action, language: brief.calleeLanguage, timeoutSeconds: 7 }));
        }
        const turn = await thirdPartyTurn({ brief, transcript: session.transcript, facts: session.facts, turns: session.turns,
          elapsedSeconds: elapsed(session), maxSeconds: session.maxSeconds, maxTurns: settings.thirdParty.maxTurns }, heard, options.brain);
        await store.saveTurn(session.id, session.turns, { transcript: turn.transcript, facts: turn.facts, turns: turn.turns,
          emptyTurns: session.emptyTurns });
        if (turn.reason) log(`Voice third-party turn: ${turn.source}, ${turn.reason}`);
        if (turn.hangup) {
          await store.end(session.id, 'completed', now());
          return xml(reply, hangupTwiml(turn.say, brief.calleeLanguage));
        }
        return xml(reply, gatherTwiml({ lines: turn.say, action, language: brief.calleeLanguage, timeoutSeconds: 7 }));
      });
    }

    // ---------- screening of inbound calls ----------

    if (settings.flows.screening) {
      scope.post('/voice/inbound', async (request, reply) => {
        const params = paramsOf(request);
        const callSid = twilioParam(params, 'CallSid');
        const line = twilioParam(params, 'To') ?? '';
        const senderId = settings.screening.lines.get(line);
        if (!validCallSid(callSid) || twilioParam(params, 'Direction') !== 'inbound' || !senderId) return xml(reply, rejectTwiml());
        // Caller ID can be spoofed: it only decides whether the caller is blocked, never who the caller is to brAIn.
        const from = twilioParam(params, 'From') ?? '';
        const caller = /^\+[1-9]\d{6,14}$/u.test(from) ? from : null;
        const subject = options.subjectFor(senderId);
        if (caller && await store.isBlocked(subject, caller)) {
          log('Voice screening: blocked caller rejected');
          return xml(reply, rejectTwiml());
        }
        const owner = await options.ownerFor(senderId);
        const brief: ScreeningBrief = { caller, line };
        const created = await store.createScreening(subject, owner, brief, callSid, now(), settings.screening.maxSeconds, {
          dailyCalls: settings.screening.dailyCalls, dailyMinutes: settings.minutes.daily, monthlyMinutes: settings.minutes.monthly });
        if (!created.ok) {
          log(`Voice screening: ${created.reason}`);
          return xml(reply, rejectTwiml());
        }
        const language = voiceOf(owner.language);
        const greeting = screeningLines[language].greeting;
        await store.saveTurn(created.id, 0, { transcript: [{ speaker: 'brain', text: greeting }], turns: 0, emptyTurns: 0 });
        return xml(reply, gatherTwiml({ lines: [greeting], action: url(`/voice/screen/turn?s=${created.id}`), language, timeoutSeconds: 7 }));
      });

      scope.post('/voice/screen/turn', async (request, reply) => {
        const found = await sessionFor(request, 'screening');
        if (!found || found.session.state !== 'active') return xml(reply, hangupTwiml([], 'ru'));
        const { session } = found;
        const language = voiceOf(session.owner.language);
        const lines = screeningLines[language];
        const heard = speakable(twilioParam(paramsOf(request), 'SpeechResult') ?? '', 600);
        if (!heard) {
          await store.countEmpty(session.id);
          await store.end(session.id, 'completed', now());
          return xml(reply, hangupTwiml([lines.silent], language));
        }
        const transcript = [...session.transcript, { speaker: 'other' as const, text: heard }];
        const said = transcript.filter(({ speaker }) => speaker === 'other').map(({ text }) => text);
        const turns = session.turns + 1;
        // At most two questions: the greeting, then the missing name or reason.
        const summary = screeningSummary(said);
        const next = screeningComplete(said) || turns >= 2 || elapsed(session) >= session.maxSeconds - 15 ? null
          : !summary.name ? lines.askName : lines.askPurpose;
        await store.saveTurn(session.id, session.turns, { transcript: [...transcript, { speaker: 'brain', text: next ?? lines.done }],
          turns, emptyTurns: session.emptyTurns });
        if (!next) {
          await store.end(session.id, 'completed', now());
          return xml(reply, hangupTwiml([lines.done], language));
        }
        return xml(reply, gatherTwiml({ lines: [next], action: url(`/voice/screen/turn?s=${session.id}`), language, timeoutSeconds: 7 }));
      });
    }
  });
}
