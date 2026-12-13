/**
 * The one place that knows the bot's slash commands.
 *
 * Telegram highlights (and sends on a tap) only `/[A-Za-z0-9_]{1,32}`. A hyphen ends the command and a tap never carries the
 * text after a space. So everything the bot prints uses the underscore name, and a command that needs a target carries a short
 * id inside the name: `/note_show_322c609e`. The handlers keep matching their old hyphenated form (`/note-show <id>`), so
 * `normalizeCommandText` rewrites any accepted spelling into that form once, at ingress. Nothing else rewrites commands.
 */
import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import { brainViewEnabled } from './config.js';
import type { BotLanguage } from './telegram-profiles.js';

/** What a short id in a command name refers to. Each kind is resolved only among the requester's own records. */
export type CommandIdKind = 'note' | 'reminder' | 'brief' | 'contact' | 'booking' | 'meeting' | 'group';

/** A feature flag a command belongs to. While it is off the command is not a known command at all. */
export type CommandFeature = 'brainView';

const featureEnabled: Record<CommandFeature, () => boolean> = {
  // Read at call time, like the worker's own flag: BRAIN_VIEW_ENABLED.
  brainView: () => brainViewEnabled(),
};

type Prompt = Record<BotLanguage, string>;

export interface CommandSpec {
  /** The canonical, printed name: underscores only, at most 32 characters including the id suffix. */
  name: string;
  /** The form the handlers match. Defaults to the canonical name with hyphens. */
  legacy: string;
  /** Other accepted spellings of this command. */
  aliases: readonly string[];
  id?: CommandIdKind;
  /** How many numeric segments may follow the id in the name, e.g. a page or a slot number. */
  numbers: number;
  /** Words that may end the name after the id, e.g. `_on` or `_polished`. */
  words: readonly string[];
  /** When set, the command needs free text and a tap on it only gets this ForceReply prompt. */
  prompt?: Prompt;
  /** Put between the id and a prompted reply, for commands whose text is `| part | part`. */
  glue: string;
  /** Known only while this feature is on: normalizing, parsing and tapped prompts all ignore it otherwise. */
  feature?: CommandFeature;
}

type Options = {
  id?: CommandIdKind; numbers?: number; words?: string[]; prompt?: Prompt; glue?: string; legacy?: string; aliases?: string[];
  feature?: CommandFeature;
};

const prompts = {
  note: { ru: 'Пришли текст заметки ответом на это сообщение', en: 'Send the note text as a reply to this message', kk: 'Жазба мәтінін осы хабарламаға жауап ретінде жібер' },
  correct: { ru: 'Пришли исправленный текст ответом на это сообщение', en: 'Send the corrected text as a reply to this message', kk: 'Түзетілген мәтінді осы хабарламаға жауап ретінде жібер' },
  tags: { ru: 'Пришли теги через запятую (до 4) ответом на это сообщение. «clear» очистит теги', en: 'Send up to 4 tags, separated by commas, as a reply to this message. “clear” removes the tags', kk: 'Үтірмен бөлінген 4 теггке дейін осы хабарламаға жауап ретінде жібер. «clear» тегтерді өшіреді' },
  folder: { ru: 'Пришли название новой папки ответом на это сообщение: до 60 символов, буквы, цифры, пробелы и дефисы. «clear» уберёт заметку из папки', en: 'Send the new folder name as a reply to this message: up to 60 characters, letters, digits, spaces and hyphens. “clear” takes the note out of its folder', kk: 'Жаңа папка атауын осы хабарламаға жауап ретінде жібер: 60 таңбаға дейін, әріптер, сандар, бос орын және дефис. «clear» жазбаны папкадан шығарады' },
  remind: { ru: 'Пришли напоминание ответом на это сообщение: ГГГГ-ММ-ДД ЧЧ:ММ текст', en: 'Send the reminder as a reply to this message: YYYY-MM-DD HH:MM text', kk: 'Еске салуды осы хабарламаға жауап ретінде жібер: ЖЖЖЖ-АА-КК СС:ММ мәтін' },
  moveTime: { ru: 'Пришли новое время ответом на это сообщение: ГГГГ-ММ-ДД ЧЧ:ММ', en: 'Send the new time as a reply to this message: YYYY-MM-DD HH:MM', kk: 'Жаңа уақытты осы хабарламаға жауап ретінде жібер: ЖЖЖЖ-АА-КК СС:ММ' },
  issue: { ru: 'Опиши проблему ответом на это сообщение', en: 'Describe the issue as a reply to this message', kk: 'Мәселені осы хабарламаға жауап ретінде сипатта' },
  code: { ru: 'Пришли код привязки ответом на это сообщение', en: 'Send the binding code as a reply to this message', kk: 'Байланыстыру кодын осы хабарламаға жауап ретінде жібер' },
  edit: {
    ru: 'Пришли новый бриф ответом на это сообщение: ГГГГ-ММ-ДД ЧЧ:ММ-ЧЧ:ММ ГГГГ-ММ-ДД ЧЧ:ММ бюджет_KZT | город | название | что нужно',
    en: 'Send the new brief as a reply to this message: YYYY-MM-DD HH:MM-HH:MM YYYY-MM-DD HH:MM budget_KZT | city | title | deliverables',
    kk: 'Жаңа брифті осы хабарламаға жауап ретінде жібер: ЖЖЖЖ-АА-КК СС:ММ-СС:ММ ЖЖЖЖ-АА-КК СС:ММ бюджет_KZT | қала | атауы | не керек',
  },
  link: { ru: 'Пришли ответом на это сообщение: имя исполнителя | https://ссылка-на-источник', en: 'Send as a reply to this message: provider name | https://source-link', kk: 'Осы хабарламаға жауап ретінде жібер: орындаушы аты | https://дереккөз-сілтемесі' },
} satisfies Record<string, Prompt>;

const entries: Array<[string, Options?]> = [
  // Notes (ids are note ids).
  ['note', { prompt: prompts.note }],
  ['note_show', { id: 'note', numbers: 1 }],
  ['note_original', { id: 'note', numbers: 1 }],
  ['note_correct', { id: 'note', prompt: prompts.correct }],
  ['note_tags', { id: 'note', prompt: prompts.tags }],
  ['note_sync', { id: 'note' }],
  ['note_rewrite', { id: 'note', words: ['verbatim', 'clean', 'polished'] }],
  ['note_forget', { id: 'note' }],
  ['note_links', { id: 'note' }],
  ['note_export', { id: 'note' }],
  ['note_notion', { id: 'note' }],
  ['note_work', { id: 'note' }],
  ['note_style'], ['note_link'], ['note_unlink'], ['note_notion_setup'], ['note_github'], ['note_github_connect'],
  ['note_github_disconnect'], ['note_work_remind'],
  // Account and one-off reminders.
  ['delete_my_data'],
  ['remind', { prompt: prompts.remind }],
  ['remind_cancel', { id: 'reminder' }],
  ['remind_task'],
  ['google_connect'], ['google_reconnect'], ['google_disconnect'],
  // Event briefs.
  ['event_show', { id: 'brief' }], ['event_find', { id: 'brief' }], ['event_leads', { id: 'brief' }],
  ['event_status', { id: 'brief' }], ['event_quotes', { id: 'brief' }], ['event_delete', { id: 'brief' }],
  ['event_edit', { id: 'brief', prompt: prompts.edit }], ['event_link', { id: 'brief', prompt: prompts.link, glue: ' | ' }],
  ['event_unlink'], ['event_brief'], ['event_search'], ['event_request'], ['event_contact'],
  ['event_quote'], ['event_quote_source'], ['event_quote_remove'], ['event_quote_reply'],
  // Supplier contacts.
  ['event_supplier', { id: 'contact' }], ['event_send_request', { id: 'contact' }], ['event_stop', { id: 'contact' }],
  ['event_intro', { id: 'contact' }], ['event_bind', { id: 'contact', prompt: prompts.code }], ['event_counter'],
  ['supplier_view'], ['supplier_reply'], ['supplier_stop'],
  // Bookings (the organizer's and the supplier's side).
  ['event_book'], ['event_replace'],
  ['event_booking', { id: 'booking' }], ['event_book_stop', { id: 'booking' }], ['event_cancel', { id: 'booking' }],
  ['event_cancel_status', { id: 'booking' }], ['event_move_status', { id: 'booking' }],
  ['event_move', { id: 'booking', prompt: prompts.moveTime }], ['event_ready', { id: 'booking' }],
  ['event_complete', { id: 'booking' }], ['event_delivery', { id: 'booking' }], ['event_run', { id: 'booking' }],
  ['event_run_plan'], ['event_run_remind'], ['event_issues', { id: 'booking' }], ['event_issue', { id: 'booking', prompt: prompts.issue }],
  ['event_issue_view'], ['event_issue_alerts', { id: 'booking', words: ['on', 'off'] }], ['event_resolve'],
  ['supplier_booking', { id: 'booking' }], ['supplier_delivery', { id: 'booking' }], ['supplier_delivered', { id: 'booking' }],
  ['supplier_run', { id: 'booking' }], ['supplier_run_remind'], ['supplier_issues', { id: 'booking' }],
  ['supplier_issue', { id: 'booking', prompt: prompts.issue }], ['supplier_issue_view'], ['supplier_cancel'], ['supplier_move'],
  // One-to-one meetings.
  ['meet_status', { id: 'meeting' }], ['meet_cancel', { id: 'meeting' }], ['meet_book', { id: 'meeting' }],
  ['meet_invite', { id: 'meeting' }], ['meet_move', { id: 'meeting', prompt: prompts.moveTime }],
  ['slot_view'], ['slot_vote'], ['slot_email'], ['slot_withdraw'],
  // Group meetings.
  ['meet_group'],
  ['meet_group_status', { id: 'group' }], ['meet_group_invite', { id: 'group' }], ['meet_group_change', { id: 'group' }],
  ['meet_group_close', { id: 'group' }], ['meet_group_cancel', { id: 'group' }],
  ['meet_group_move', { id: 'group', prompt: prompts.moveTime }],
  ['meet_group_book', { id: 'group', numbers: 2 }],
  ['meet_group_view'], ['meet_group_vote'], ['meet_group_email'], ['meet_group_withdraw'],
  // Voice, linked channels, e-mail and automatic negotiation (only on the main line).
  ['call_me'], ['call_to'], ['voice_name'], ['link_whatsapp'], ['unlink_whatsapp'], ['notify_via'],
  ['google_gmail'], ['google_gmail_read'],
  ['event_auto'], ['event_auto_stop'], ['event_auto_log', { id: 'brief' }],
  ['event_email'], ['event_emails'], ['event_email_edit'], ['event_email_reply'], ['event_email_check'],
  // Provider listings (one per owner, so they need no id).
  ['provider_listing'], ['provider_publish'], ['provider_unlist'],
  // The study planner (STUDY_PLANNER_ENABLED).
  ['study_plan'], ['study_plan_undo'],
  // The brain view (BRAIN_VIEW_ENABLED): the overview page and a folder name typed for one note. Unknown while the flag is off.
  ['brain', { feature: 'brainView' }], ['note_folder', { id: 'note', prompt: prompts.folder, feature: 'brainView' }],
];

const specs: CommandSpec[] = entries.map(([name, options = {}]) => ({
  name,
  legacy: options.legacy ?? name.replaceAll('_', '-'),
  aliases: options.aliases ?? [],
  ...(options.id ? { id: options.id } : {}),
  numbers: options.numbers ?? 0,
  words: options.words ?? [],
  ...(options.prompt ? { prompt: options.prompt } : {}),
  glue: options.glue ?? ' ',
  ...(options.feature ? { feature: options.feature } : {}),
}));

/** Every command the bot has, whatever its feature flags. */
export const commandSpecs: readonly CommandSpec[] = specs;

/** A command only while its feature (if any) is on. */
function available(spec: CommandSpec | undefined): CommandSpec | undefined {
  return spec && (!spec.feature || featureEnabled[spec.feature]()) ? spec : undefined;
}

/** The bot's command list right now: commands of a feature that is off are left out. */
export function availableCommandSpecs(): CommandSpec[] {
  return specs.filter((spec) => available(spec));
}
/** Longest Telegram command (without the slash). */
export const maxCommandLength = 32;

const byWord = new Map<string, CommandSpec>();
for (const spec of specs) {
  for (const word of [spec.name, spec.legacy, ...spec.aliases]) byWord.set(word.replaceAll('-', '_').toLowerCase(), spec);
}
const byLegacy = new Map(specs.map((spec) => [spec.legacy, spec]));

const commandToken = /^\/([A-Za-z0-9_-]{1,64})(?:@[A-Za-z0-9_]{1,64})?(?=\s|$)/u;
const idSuffix = /^(.+?)_([0-9a-f]{8}|[0-9a-f]{12})((?:_[0-9]{1,10}){0,2}|_[a-z]{2,12})$/u;

/**
 * Rewrites any accepted spelling of a known command into the form the handlers match.
 * `/note_show_322c609e` and `/note_show@brain_bot 322c609e` both become `/note-show 322c609e`; `/note-show <uuid>` is kept.
 * Anything that is not a known command (including the group digest commands) is returned unchanged.
 */
export function normalizeCommandText(text: string): string {
  const token = commandToken.exec(text);
  if (!token) return text;
  const word = token[1]!.toLowerCase().replaceAll('-', '_');
  const rest = text.slice(token[0].length);
  const plain = available(byWord.get(word));
  if (plain) return plain.legacy === plain.name && !token[0].includes('@') ? text : `/${plain.legacy}${rest}`;
  const tapped = idSuffix.exec(word);
  const spec = tapped ? available(byWord.get(tapped[1]!)) : undefined;
  if (!tapped || !spec?.id) return text;
  const numbers = tapped[3] ? tapped[3].slice(1).split('_') : [];
  const named = numbers[0] !== undefined && !/^[0-9]/u.test(numbers[0]);
  if (named ? !spec.words.includes(numbers[0]!) : numbers.length > spec.numbers) return text;
  return `/${spec.legacy} ${[tapped[2]!, ...numbers].join(' ')}${rest}`;
}

/** The first eight hex characters of a UUID, lowercase: the short id used inside a tappable command. */
export function shortId(id: string): string {
  const hex = id.replaceAll('-', '').toLowerCase();
  return /^[0-9a-f]{32}$/u.test(hex) ? hex.slice(0, 8) : id;
}

/** A longer form for lists of ambiguous short ids. */
export function longShortId(id: string): string {
  const hex = id.replaceAll('-', '').toLowerCase();
  return /^[0-9a-f]{32}$/u.test(hex) ? hex.slice(0, 12) : id;
}

/** The tappable command for a target: `tap('note_show', id)` is `/note_show_322c609e`. Numbers follow the id, e.g. a page. */
export function tap(name: string, id: string, ...numbers: Array<number | string>): string {
  // Every real id is a UUID. Anything else cannot be shortened, so it stays a typed command.
  if (!uuidText.test(id)) return `/${name} ${[id, ...numbers].join(' ')}`;
  return `/${[name, shortId(id), ...numbers].join('_')}`;
}

/** A command in its canonical underscore form, for text that carries no target. */
export function cmd(name: string): string {
  return `/${name}`;
}

export const nilUuid = '00000000-0000-0000-0000-000000000000';

export type ParsedCommand = { spec: CommandSpec; args: string };

/** Reads a (normalized) command text. Returns null when the first word is not a known command. */
export function parseKnownCommand(text: string): ParsedCommand | null {
  const match = /^\/([a-z-]+)(?:@[A-Za-z0-9_]+)?(?:\s+([\s\S]*))?$/iu.exec(text.trim());
  const spec = match ? available(byLegacy.get(match[1]!.toLowerCase())) : undefined;
  return spec ? { spec, args: (match![2] ?? '').trim() } : null;
}

const hexId = /^(?:[0-9a-f]{8}|[0-9a-f]{12})$/iu;
const uuidText = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;

/** A short id (8 or 12 hex characters) as the first argument of an id command, lowercase; null for anything else. */
export function leadingShortId(parsed: ParsedCommand): string | null {
  if (!parsed.spec.id) return null;
  const first = parsed.args.split(/\s+/u)[0] ?? '';
  return hexId.test(first) ? first.toLowerCase() : null;
}

/** The ForceReply request a tap needs: a command that needs free text, with nothing after its target. Null otherwise. */
export function commandPromptFor(text: string): { spec: CommandSpec; id?: string } | null {
  const parsed = parseKnownCommand(text);
  if (!parsed?.spec.prompt) return null;
  if (!parsed.spec.id) return parsed.args ? null : { spec: parsed.spec };
  const [first = '', ...more] = parsed.args.split(/\s+/u);
  if (more.join('')) return null;
  if (!uuidText.test(first) && !hexId.test(first)) return null;
  return { spec: parsed.spec, id: shortId(first.toLowerCase()) };
}

export const promptMark = '↩ ';

/** Who a prompt was sent to. The mark is bound to all three, so a mark cannot be moved to another user or chat. */
export interface PromptOwner { accountId: string; senderId: string; chatId: string }

const promptPurpose = 'force-reply command prompt v1';

function promptKey(key: Buffer): Buffer {
  return Buffer.from(hkdfSync('sha256', key, '', 'brAIn command prompt mark v1', 32));
}

/** Truncated HMAC (12 bytes, base64url) over the owner, the command, its target and the prompt's purpose. */
export function commandPromptMac(key: Buffer, owner: PromptOwner, name: string, id?: string): string {
  return createHmac('sha256', promptKey(key))
    .update(JSON.stringify([owner.accountId, owner.senderId, owner.chatId, name, id ?? '', promptPurpose]))
    .digest().subarray(0, 12).toString('base64url');
}

/**
 * The prompt the bot sends with ForceReply. Its last line names the command and target and carries a MAC, so the reply needs no
 * stored state and a line copied into any other message (a relayed supplier reply, a note body) is worthless.
 */
export function commandPromptText(spec: CommandSpec, language: BotLanguage, id: string | undefined, mac: string): string {
  return `${spec.prompt![language]}\n\n${promptMark}${spec.name}${id ? `_${id}` : ''} ${mac}`;
}

const promptLanguages: readonly BotLanguage[] = ['ru', 'en', 'kk'];

/**
 * Reads a bot prompt back. Accepted only when the MAC in its last line was made for this owner, and when the WHOLE message is
 * exactly what `commandPromptText` produces in one of the languages (nothing before, nothing after the mark).
 */
export function parseCommandPrompt(promptText: string, key: Buffer, owner: PromptOwner): { spec: CommandSpec; id?: string } | null {
  const last = promptText.split('\n').at(-1) ?? '';
  const marked = /^↩ ([a-z0-9_]+) ([A-Za-z0-9_-]{16})$/u.exec(last);
  if (!marked) return null;
  const word = marked[1]!;
  let found: { spec: CommandSpec; id?: string } | null = null;
  const direct = byWord.get(word);
  if (direct?.prompt && !direct.id && direct.name === word) found = { spec: direct };
  else {
    const tapped = /^(.+)_([0-9a-f]{8}|[0-9a-f]{12})$/u.exec(word);
    const spec = tapped ? byWord.get(tapped[1]!) : undefined;
    if (tapped && spec?.prompt && spec.id && spec.name === tapped[1]) found = { spec, id: tapped[2]! };
  }
  if (!found) return null;
  const actual = Buffer.from(marked[2]!);
  const expected = Buffer.from(commandPromptMac(key, owner, found.spec.name, found.id));
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
  const whole = promptLanguages.some((language) => commandPromptText(found!.spec, language, found!.id, marked[2]!) === promptText);
  return whole ? found : null;
}

/** The command a prompted reply stands for, exactly as if the user had typed it. A note keeps its default mode. */
export function commandFromReply(prompt: { spec: CommandSpec; id?: string }, reply: string): string {
  const text = reply.trim();
  if (prompt.spec.name === 'note') return `/note -- ${text}`;
  return `/${prompt.spec.legacy}${prompt.id ? ` ${prompt.id}` : ''}${prompt.spec.glue}${text}`;
}

/** How long a prompt can be answered, in seconds. */
export const commandPromptTtlSeconds = 15 * 60;
