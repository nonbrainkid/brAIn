import type { AgentReply } from './agent.js';
import type { ChannelEvent } from './channels.js';
import {
  commandPromptFor, commandPromptMac, commandPromptText, leadingShortId, longShortId, nilUuid, parseKnownCommand, type CommandIdKind,
} from './commands.js';
import type { BotLanguage } from './telegram-profiles.js';

/** Looks up full ids that start with a short id. Each one is bound to the requester and asks the store the full command uses. */
export type PrefixResolver = (prefix: string, limit: number) => Promise<string[]>;

export interface TappedCommandOptions {
  language: () => Promise<BotLanguage>;
  /** Whether the requester may use the agent at all. Without access nothing is looked up and no prompt is sent. */
  active: () => Promise<boolean>;
  resolvers: Partial<Record<CommandIdKind, PrefixResolver>>;
  /** Channels without ForceReply (WhatsApp) skip the prompts and keep the usage text. Default true. */
  prompts?: boolean;
  /** The inbox key that signs prompt marks. Without it no prompt is sent. */
  promptKey?: Buffer;
}

export type TappedCommandResult = { event: ChannelEvent } | { reply: AgentReply };

const listLimit = 6;

const ambiguous: Record<BotLanguage, string> = {
  ru: 'Под этот короткий ID подходит несколько записей. Выбери нужную:',
  en: 'Several records match this short ID. Pick one:',
  kk: 'Бұл қысқа ID-ге бірнеше жазба сәйкес келеді. Қажеттісін таңда:',
};

/**
 * Finishes a command the user tapped, after the access checks and before the handlers see it.
 *  - A short id (`/note_show_322c609e` is `/note_show 322c609e` by now) becomes the full id of the requester's OWN record.
 *    Unknown, someone else's or no access: the nil UUID, so the handler answers exactly as for a full id that does not exist.
 *    More than one match: a list of tappable commands with 12 hex characters instead of a guess.
 *  - A command that still needs free text gets a ForceReply prompt; the reply is turned into the typed command at ingress.
 */
export async function finishTappedCommand(event: ChannelEvent, options: TappedCommandOptions): Promise<TappedCommandResult> {
  if (event.input.kind !== 'text' || event.provenance !== 'direct' || event.chatId !== event.senderId) return { event };
  const text = event.input.text.trim();
  const parsed = parseKnownCommand(text);
  if (!parsed) return { event };
  let current = text;
  const prefix = leadingShortId(parsed);
  if (prefix && parsed.spec.id) {
    const resolve = options.resolvers[parsed.spec.id];
    const ids = resolve && await options.active() ? await resolve(prefix, listLimit + 1) : [];
    if (ids.length > 1) return { reply: ambiguousReply(parsed.spec.name, prefix, parsed.args.split(/\s+/u).slice(1), ids, await options.language()) };
    current = text.replace(/^(\/\S+\s+)\S+/u, (_, head: string) => `${head}${ids[0] ?? nilUuid}`);
  }
  const prompt = commandPromptFor(current);
  if (prompt && options.prompts !== false && options.promptKey && await options.active() && await ownsTarget(current, prompt, options)) {
    return { reply: { text: commandPromptText(prompt.spec, await options.language(), prompt.id,
      commandPromptMac(options.promptKey, { accountId: event.accountId, senderId: event.senderId, chatId: event.chatId }, prompt.spec.name, prompt.id)), bindReplyPrompt: async () => undefined } };
  }
  return current === text ? { event } : { event: { ...event, input: { kind: 'text', text: current } } };
}

/** A prompt is only sent for a target the requester owns; anything else goes on to the handler, which answers "not found". */
async function ownsTarget(text: string, prompt: { spec: { id?: CommandIdKind }; id?: string }, options: TappedCommandOptions): Promise<boolean> {
  if (!prompt.id || !prompt.spec.id) return true;
  const full = /^\/\S+\s+(\S+)/u.exec(text)?.[1]?.toLowerCase().replaceAll('-', '');
  const resolve = options.resolvers[prompt.spec.id];
  if (!full || !resolve) return false;
  const ids = await resolve(full.slice(0, 12), 7);
  return ids.some((candidate) => candidate.replaceAll('-', '').toLowerCase() === full);
}

function ambiguousReply(name: string, prefix: string, extra: string[], ids: string[], language: BotLanguage): AgentReply {
  const numbers = extra.every((part) => /^[0-9]{1,10}$/u.test(part)) ? extra.filter(Boolean) : [];
  const lines = ids.slice(0, listLimit).map((id) => {
    const longer = prefix.length < 12 ? `/${[name, longShortId(id), ...numbers].join('_')}` : '';
    return longer && longer.length <= 33 ? longer : `/${name} ${id}`;
  });
  return { text: `${ambiguous[language]}\n${lines.join('\n')}` };
}
