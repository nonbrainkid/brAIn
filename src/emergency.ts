import type { Pool } from 'pg';
import { z } from 'zod';
import { detectEmergency, emergencyLanguage, type EmergencyCategory, type EmergencyLanguage } from './emergency-detect.js';
import { emergencyLocationReply, emergencyReply, type EmergencyReplyText } from './emergency-reply.js';
import { privacySubject } from './telegram-privacy.js';

/** Emergency help is off unless EMERGENCY_HELP_ENABLED is exactly "true". Off keeps every existing behavior. */
export function emergencyHelpEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.EMERGENCY_HELP_ENABLED?.trim() === 'true';
}

const sessionMs = 15 * 60_000;
const windowMs = 10 * 60_000;
const maxRepliesPerWindow = 8;

/**
 * Short-lived "this person just got emergency help" marker (minutes). Memory first; with a pool it is also written to
 * emergency_sessions (a keyed hash and a language, never coordinates or text) so the poller can answer a location after the
 * worker sent the help. Every method swallows storage errors: help must never fail because of bookkeeping.
 */
export class EmergencyState {
  readonly #memory = new Map<string, { language: EmergencyLanguage; expires: number }>();

  constructor(private readonly options: { pool?: Pick<Pool, 'query'>; key?: Buffer; accountId?: string; now?: () => number } = {}) {}

  #now(): number { return (this.options.now ?? Date.now)(); }
  #subject(senderId: string): string | null {
    const { key, accountId } = this.options;
    return key && accountId ? privacySubject(key, 'telegram', accountId, senderId) : null;
  }

  async mark(senderId: string, language: EmergencyLanguage): Promise<void> {
    const expires = this.#now() + sessionMs;
    this.#memory.set(senderId, { language, expires });
    if (this.#memory.size > 2000) for (const [id, value] of this.#memory) if (value.expires < this.#now()) this.#memory.delete(id);
    const subject = this.#subject(senderId);
    if (!subject || !this.options.pool) return;
    try {
      await this.options.pool.query(`
        INSERT INTO emergency_sessions (subject_key, language, expires_at)
        VALUES ($1, $2, statement_timestamp() + interval '15 minutes')
        ON CONFLICT (subject_key) DO UPDATE SET language = EXCLUDED.language, expires_at = EXCLUDED.expires_at
      `, [subject, language]);
    } catch { /* The in-memory marker still works inside this process. */ }
  }

  async active(senderId: string): Promise<{ language: EmergencyLanguage } | null> {
    const local = this.#memory.get(senderId);
    if (local && local.expires > this.#now()) return { language: local.language };
    this.#memory.delete(senderId);
    const subject = this.#subject(senderId);
    if (!subject || !this.options.pool) return null;
    try {
      const { rows } = await this.options.pool.query<{ language: EmergencyLanguage }>(
        'SELECT language FROM emergency_sessions WHERE subject_key = $1 AND expires_at > statement_timestamp()', [subject]);
      return rows[0] ? { language: rows[0].language } : null;
    } catch { return null; }
  }

  async purge(): Promise<void> {
    try { await this.options.pool?.query('DELETE FROM emergency_sessions WHERE expires_at < statement_timestamp()'); }
    catch { /* The table exists only after migration 056. */ }
  }
}

export interface EmergencySender {
  sendText(chatId: string, text: string): Promise<void>;
  sendLocationRequest(chatId: string, text: string, buttonText: string): Promise<void>;
}

/** Sends one emergency reply: with the one-time location button in a private chat, plain text otherwise. */
export async function sendEmergencyReply(sender: EmergencySender, chatId: string, reply: EmergencyReplyText): Promise<void> {
  if (reply.locationButton) await sender.sendLocationRequest(chatId, reply.text, reply.locationButton);
  else await sender.sendText(chatId, reply.text);
}

const incomingMessage = z.object({
  chat: z.object({ id: z.number().int().refine((id) => id !== 0 && Number.isSafeInteger(id)), type: z.string().max(20) }),
  from: z.object({ id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER), is_bot: z.boolean().optional(),
    language_code: z.unknown().optional() }),
  text: z.string().max(4096).optional(),
  location: z.object({ latitude: z.number(), longitude: z.number(), horizontal_accuracy: z.number().optional(),
    live_period: z.number().optional() }).optional(),
  forward_origin: z.unknown().optional(),
  via_bot: z.unknown().optional(),
}).passthrough();
const incomingUpdate = z.object({ message: incomingMessage.optional(), callback_query: z.unknown().optional() }).passthrough();

/**
 * Ingestion-side handler, wired next to the payment handler in the poller and the webhook. It sees the raw update before
 * the inbox, so an emergency is answered even when the database, the worker or Gemini is down, and coordinates never reach
 * the inbox. A throw is never propagated: when the reply cannot be sent the update simply continues into the normal flow,
 * where the worker detects it again.
 */
export class EmergencyUpdates {
  readonly #recent = new Map<string, number[]>();

  constructor(private readonly sender: EmergencySender, private readonly state: EmergencyState,
    private readonly now: () => number = Date.now) {}

  async handle(update: unknown): Promise<boolean> {
    try {
      return await this.#handle(update);
    } catch {
      console.error('Emergency help could not answer an update.');
      return false;
    }
  }

  #allowed(chatId: string): boolean {
    const now = this.now();
    const times = (this.#recent.get(chatId) ?? []).filter((at) => now - at < windowMs);
    if (times.length >= maxRepliesPerWindow) { this.#recent.set(chatId, times); return false; }
    times.push(now);
    this.#recent.set(chatId, times);
    if (this.#recent.size > 2000) for (const [id, list] of this.#recent) if (!list.some((at) => now - at < windowMs)) this.#recent.delete(id);
    return true;
  }

  async #handle(update: unknown): Promise<boolean> {
    const parsed = incomingUpdate.safeParse(update);
    const message = parsed.success ? parsed.data.message : undefined;
    if (!message || message.from.is_bot || message.forward_origin !== undefined || message.via_bot !== undefined) return false;
    const chatId = String(message.chat.id);
    const senderId = String(message.from.id);
    const hint = typeof message.from.language_code === 'string' ? message.from.language_code : undefined;
    const privateChat = message.chat.type === 'private';

    if (message.location && !message.text) {
      const active = await this.state.active(senderId);
      if (!active || message.location.live_period !== undefined) return false;
      const reply = emergencyLocationReply(message.location.latitude, message.location.longitude, active.language,
        message.location.horizontal_accuracy);
      if (!reply) return false;
      await this.sender.sendText(chatId, reply);
      return true;
    }
    if (!message.text) return false;
    const match = detectEmergency(message.text);
    if (match.level !== 'strong' || !match.category) return false;
    if (!this.#allowed(chatId)) return false;
    const language = emergencyLanguage(message.text, hint);
    await sendEmergencyReply(this.sender, chatId, emergencyReply(match.category, language, { privateChat }));
    await this.state.mark(senderId, language);
    return true;
  }
}

export interface TextEmergency { level: 'strong' | 'weak'; category: EmergencyCategory; language: EmergencyLanguage }

/** Worker-side classification of a direct text message. */
export function textEmergency(text: string, hint?: string): TextEmergency | null {
  const match = detectEmergency(text);
  if (match.level === 'none' || !match.category) return null;
  return { level: match.level, category: match.category, language: emergencyLanguage(text, hint) };
}
