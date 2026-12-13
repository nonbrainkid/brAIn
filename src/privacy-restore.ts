import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { ActionJournal } from './action-journal.js';
import { ClarificationStore } from './clarifications.js';
import { ConversationMemory } from './conversation-memory.js';
import { SecondBrain } from './second-brain.js';
import { purgeTelegramSubject, telegramErasureRestoreKeysSchema } from './telegram-privacy.js';

const subject = z.string().regex(/^[a-f0-9]{64}$/u);
const digest = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);
const utcInstant = z.iso.datetime().regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/u);
const accountMarker = z.strictObject({
  subjectKey: subject,
  erasedAt: utcInstant,
  keys: telegramErasureRestoreKeysSchema.nullable(),
});
const noteReceipt = z.strictObject({
  subjectKey: subject,
  noteId: z.uuid(),
  operationKey: digest,
  capturedAt: utcInstant,
  sourceKeys: z.array(subject).max(128),
  confirmationKey: digest,
  confirmationExpiresAt: utcInstant,
});
export type RestoredNoteReceipt = z.infer<typeof noteReceipt>;
const systemIdentifier = z.string().refine((value) => {
  if (!/^-?[1-9]\d{0,18}$/u.test(value)) return false;
  const id = BigInt(value);
  const limit = 1n << 63n;
  return id >= -limit && id < limit;
});
const handoffMarker = z.strictObject({
  id: z.uuid(),
  sourceSystemId: systemIdentifier,
  targetSystemId: systemIdentifier,
}).refine(({ sourceSystemId, targetSystemId }) => sourceSystemId !== targetSystemId);
type HandoffMarker = z.infer<typeof handoffMarker>;
const recoveryData = z.strictObject({
  deployment: z.string().min(1).max(128),
  observedAt: utcInstant,
  erasures: z.array(accountMarker).max(20_000),
  notes: z.array(noteReceipt).max(40_000),
  handoff: handoffMarker.optional(),
});
type RecoveryData = z.infer<typeof recoveryData>;
const magic = Buffer.from('brAIn privacy recovery v1\n', 'utf8');
export const maxPrivacyRecoveryBytes = 24 * 1024 * 1024;

export class PrivacyRecoveryError extends Error {}

const keyForRecovery = (key: Buffer) => Buffer.from(hkdfSync('sha256', key, '', 'brAIn privacy recovery file v1', 32));
const noteKey = (note: RestoredNoteReceipt) => `${note.subjectKey}:${note.noteId}`;

export function sealPrivacyRecovery(data: RecoveryData, key: Buffer): Buffer {
  const payload = Buffer.from(JSON.stringify(recoveryData.parse(data)), 'utf8');
  if (payload.length + magic.length + 28 > maxPrivacyRecoveryBytes) throw new PrivacyRecoveryError('Privacy export exceeds its size limit.');
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keyForRecovery(key), nonce);
  cipher.setAAD(magic);
  const encrypted = Buffer.concat([cipher.update(payload), cipher.final()]);
  return Buffer.concat([magic, nonce, cipher.getAuthTag(), encrypted]);
}

export function openPrivacyRecovery(file: Buffer, key: Buffer, deployment: string): RecoveryData {
  if (file.length <= magic.length + 28 || file.length > maxPrivacyRecoveryBytes || !file.subarray(0, magic.length).equals(magic)) {
    throw new PrivacyRecoveryError('Unrecognized privacy recovery file.');
  }
  let data: RecoveryData;
  try {
    const payload = file.subarray(magic.length);
    const decipher = createDecipheriv('aes-256-gcm', keyForRecovery(key), payload.subarray(0, 12));
    decipher.setAAD(magic);
    decipher.setAuthTag(payload.subarray(12, 28));
    data = recoveryData.parse(JSON.parse(Buffer.concat([decipher.update(payload.subarray(28)), decipher.final()]).toString('utf8')));
  } catch {
    throw new PrivacyRecoveryError('Privacy recovery file could not be authenticated and validated.');
  }
  if (data.deployment !== deployment) throw new PrivacyRecoveryError('Privacy recovery file belongs to another deployment.');
  if (new Set(data.erasures.map((row) => row.subjectKey)).size !== data.erasures.length
    || new Set(data.notes.map(noteKey)).size !== data.notes.length) {
    throw new PrivacyRecoveryError('Privacy recovery file contains repeated identities.');
  }
  return data;
}

// Fixed UTC microseconds for exact ordering and marker equality across snapshots.
function utc(column: 'erased_at' | 'captured_at' | 'confirmation_expires_at' | 'transaction_timestamp()') {
  return `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
}

export async function readPrivacyRecovery(client: PoolClient, deployment: string): Promise<RecoveryData> {
  const { rows: [clock] } = await client.query(`SELECT ${utc('transaction_timestamp()')} AS "observedAt"`);
  const { rows: erasures } = await client.query(`
    SELECT subject_key AS "subjectKey", ${utc('erased_at')} AS "erasedAt", restore_keys AS keys
    FROM telegram_erased_subjects ORDER BY subject_key
    LIMIT 20001
  `);
  const { rows: notes } = await client.query(`
    SELECT subject_key AS "subjectKey", note_id AS "noteId", operation_key AS "operationKey", ${utc('captured_at')} AS "capturedAt",
      capture_source_keys AS "sourceKeys", confirmation_key AS "confirmationKey", ${utc('confirmation_expires_at')} AS "confirmationExpiresAt"
    FROM second_brain_forgotten_notes ORDER BY subject_key, note_id
    LIMIT 40001
  `);
  const result = recoveryData.safeParse({ deployment, observedAt: clock?.observedAt, erasures, notes });
  if (!result.success) throw new PrivacyRecoveryError('Privacy receipts are invalid or exceed the supported export size.');
  return result.data;
}

export async function readSystemIdentifier(client: PoolClient): Promise<string> {
  const { rows: [cluster] } = await client.query<{ systemId: string }>(`
    SELECT system_identifier::text AS "systemId" FROM pg_catalog.pg_control_system()
  `);
  const id = systemIdentifier.safeParse(cluster?.systemId);
  if (!id.success) throw new PrivacyRecoveryError('PostgreSQL did not report a valid cluster identifier.');
  return id.data;
}

async function readHandoffMarker(client: PoolClient): Promise<{ present: boolean; marker?: HandoffMarker }> {
  const { rows: [hold] } = await client.query<{
    id: string | null;
    sourceSystemId: string | null;
    targetSystemId: string | null;
  }>(`
    SELECT handoff_id AS id, handoff_source_system AS "sourceSystemId", handoff_target_system AS "targetSystemId"
    FROM privacy_restore_hold WHERE id = true FOR UPDATE
  `);
  if (!hold) return { present: false };
  if (hold.id === null && hold.sourceSystemId === null && hold.targetSystemId === null) return { present: true };
  const marker = handoffMarker.safeParse(hold);
  if (!marker.success) throw new PrivacyRecoveryError('The database handoff marker is invalid.');
  return { present: true, marker: marker.data };
}

// The caller holds the exclusive recovery lock in the same transaction.
export async function preparePrivacyHandoff(client: PoolClient, deployment: string, targetSystemId: string): Promise<RecoveryData> {
  if (!systemIdentifier.safeParse(targetSystemId).success) throw new PrivacyRecoveryError('Invalid destination cluster identifier.');
  const sourceSystemId = await readSystemIdentifier(client);
  if (sourceSystemId === targetSystemId) throw new PrivacyRecoveryError('The destination must be a different PostgreSQL cluster.');

  const { present, marker } = await readHandoffMarker(client);
  if (present && (!marker || marker.sourceSystemId !== sourceSystemId || marker.targetSystemId !== targetSystemId)) {
    throw new PrivacyRecoveryError('The database is already held for a different recovery or handoff.');
  }
  const handoff = marker ?? { id: randomUUID(), sourceSystemId, targetSystemId };
  if (!present) {
    await client.query(`
      INSERT INTO privacy_restore_hold (id, handoff_id, handoff_source_system, handoff_target_system)
      VALUES (true, $1, $2, $3)
    `, [handoff.id, handoff.sourceSystemId, handoff.targetSystemId]);
  }
  return { ...await readPrivacyRecovery(client, deployment), handoff };
}

export async function validatePrivacyHandoff(client: PoolClient, data: RecoveryData): Promise<void> {
  const handoff = data.handoff;
  if (!handoff) throw new PrivacyRecoveryError('This file covers privacy receipts. Use reconcile to keep the recovered database held.');
  const systemId = await readSystemIdentifier(client);
  if (systemId !== handoff.targetSystemId || systemId === handoff.sourceSystemId) {
    throw new PrivacyRecoveryError('This PostgreSQL cluster is not the authorized handoff destination.');
  }
  const { marker } = await readHandoffMarker(client);
  if (marker?.id !== handoff.id || marker.sourceSystemId !== handoff.sourceSystemId || marker.targetSystemId !== handoff.targetSystemId) {
    throw new PrivacyRecoveryError('The restored dump does not match the signed handoff checkpoint.');
  }
}

export async function reconcilePrivacyRecovery(client: PoolClient, pool: Pool, key: Buffer, data: RecoveryData, releaseHold = true) {
  const hold = await client.query('SELECT id FROM privacy_restore_hold WHERE id = true FOR UPDATE');
  if (hold.rowCount !== 1) throw new PrivacyRecoveryError('Place the isolated restored database on hold before applying recovery.');
  const target = await readPrivacyRecovery(client, data.deployment);
  const sourceErasures = new Map(data.erasures.map((row) => [row.subjectKey, row]));
  const targetErasures = new Map(target.erasures.map((row) => [row.subjectKey, row.erasedAt]));
  const sourceNoteKeys = new Set(data.notes.map(noteKey));
  if (target.erasures.some(({ subjectKey, erasedAt }) => !sourceErasures.has(subjectKey)
    || sourceErasures.get(subjectKey)!.erasedAt < erasedAt)
    || target.notes.some((note) => !sourceNoteKeys.has(noteKey(note))
      && (sourceErasures.get(note.subjectKey)?.erasedAt ?? '') <= (targetErasures.get(note.subjectKey) ?? ''))) {
    throw new PrivacyRecoveryError('The recovery file is older than the restored database privacy state.');
  }

  let accounts = 0;
  for (const record of data.erasures) {
    if (targetErasures.get(record.subjectKey) === record.erasedAt) continue;
    if (!record.keys) throw new PrivacyRecoveryError('An unapplied legacy account erasure requires the original account deletion selectors.');
    await purgeTelegramSubject(client, record.subjectKey, record.keys);
    await client.query(`
      INSERT INTO telegram_erased_subjects (subject_key, erased_at, restore_keys) VALUES ($1, $2, $3)
      ON CONFLICT (subject_key) DO UPDATE SET erased_at = EXCLUDED.erased_at, restore_keys = EXCLUDED.restore_keys
    `, [record.subjectKey, record.erasedAt, record.keys]);
    accounts++;
  }

  const secondBrain = new SecondBrain(pool, key);
  const journal = new ActionJournal(pool, key);
  const conversations = new ConversationMemory(pool, key);
  const clarifications = new ClarificationStore(pool, key);
  let removedNotes = 0;
  for (const receipt of data.notes) {
    try {
      const removed = await secondBrain.restoreForgottenNote(client, receipt, async (note, matchesOperation) => {
        const sources = await journal.scrubSavedNote(client, receipt.subjectKey, receipt.noteId, matchesOperation);
        await conversations.scrubSavedNote(client, receipt.subjectKey,
          note ?? { id: receipt.noteId, receivedAt: receipt.capturedAt, source: '', body: '' });
        await clarifications.scrubNoteWorkPrompts(client, receipt.subjectKey, receipt.noteId);
        return sources;
      });
      removedNotes += Number(removed);
    } catch {
      throw new PrivacyRecoveryError('A saved note receipt conflicts with the restored data or could not be applied.');
    }
  }
  if (releaseHold) await client.query('DELETE FROM privacy_restore_hold WHERE id = true');
  else {
    // A historical snapshot cannot prove that a publication grant is still enabled.
    await client.query('DELETE FROM second_brain_github_grants');
    await client.query('DELETE FROM event_provider_listings');
  }
  return { accounts, removedNotes, receipts: data.notes.length };
}
