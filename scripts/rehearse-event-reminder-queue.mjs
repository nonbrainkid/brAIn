import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { bookingExecutionReminderLeadMs, bookingExecutionSchema } from '../dist/src/event-booking-execution-state.js';
import { bookingSlot } from '../dist/src/event-booking-store.js';
import { privacySubject } from '../dist/src/telegram-privacy.js';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const fixtureAccount = /^event-status-fixture-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const senderId = /^[1-9][0-9]{0,19}$/u;

// Advance the disposable queue only after its real opt-in and schedule exist.
export async function makeBookingRemindersDue({ pool, key, accountId, ownerId, supplierId, briefId, bookingId, planId, roles }) {
  const database = URL.parse(process.env.BRAIN_TEST_DATABASE_URL ?? '');
  assert.ok(database?.protocol === 'postgresql:' && database.host === '127.0.0.1:55226'
    && database.username === 'qa_event' && database.pathname === '/brain_event' && !database.search && !database.hash,
  'Use the isolated event-status fixture database.');
  assert.ok(URL.parse(pool.options?.connectionString ?? '')?.href === database.href, 'Unexpected fixture pool connection.');
  assert.ok(!process.env.BRAIN_LIVE_SUPPLIER_CALENDAR, 'Use only simulated providers when advancing the fixture queue.');
  assert.ok(Buffer.isBuffer(key) && key.length === 32 && fixtureAccount.test(accountId), 'Unexpected fixture encryption context.');
  assert.ok(typeof ownerId === 'string' && typeof supplierId === 'string' && ownerId !== supplierId
    && senderId.test(ownerId) && senderId.test(supplierId), 'Unexpected fixture parties.');
  assert.ok([briefId, bookingId, planId].every((id) => uuid.test(id)), 'Unexpected fixture identifiers.');
  assert.ok(Array.isArray(roles) && roles.length > 0 && roles.length === new Set(roles).size
    && roles.every((role) => role === 'owner' || role === 'supplier'), 'Choose distinct fixture reminder roles.');

  const owner = privacySubject(key, 'telegram', accountId, ownerId);
  const supplier = privacySubject(key, 'telegram', accountId, supplierId);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [connection] } = await client.query('SELECT current_database() AS database, current_user AS username');
    assert.equal(connection.database, 'brain_event');
    assert.equal(connection.username, 'qa_event');
    const { rows: [row] } = await client.query(`
      SELECT id, brief_id, owner_subject_key, recipient_subject_key, sealed_payload, execution_next_at
      FROM event_bookings
      WHERE id = $1 AND brief_id = $2 AND owner_subject_key = $3 AND recipient_subject_key = $4
        AND state = 'confirmed' AND calendar_state = 'verified' AND calendar_cancelled_at IS NULL
        AND retained_until > clock_timestamp()
      FOR UPDATE
    `, [bookingId, briefId, owner, supplier]);
    assert.ok(row && row.execution_next_at instanceof Date, 'Expected one verified booking with a scheduled reminder.');

    const aad = Buffer.from(JSON.stringify([row.id, row.owner_subject_key, row.recipient_subject_key, row.brief_id]));
    const sealKey = Buffer.from(hkdfSync('sha256', key, '', 'brAIn event booking content v1', 32));
    const ciphertext = row.sealed_payload;
    const decipher = createDecipheriv('aes-256-gcm', sealKey, ciphertext.subarray(0, 12)).setAAD(aad);
    decipher.setAuthTag(ciphertext.subarray(12, 28));
    const payload = JSON.parse(Buffer.concat([decipher.update(ciphertext.subarray(28)), decipher.final()]).toString('utf8'));
    assert.ok(payload.briefId === briefId && payload.ownerId === ownerId && payload.recipientId === supplierId
      && payload.calendar?.id && !payload.complete, 'Expected the confirmed fixture parties and Calendar event.');
    assert.ok(!['accepted', 'writing', 'cancelled'].includes(payload.cancellation?.state)
      && !['accepted', 'writing'].includes(payload.reschedule?.state), 'Expected a booking without a pending Calendar change.');
    assert.ok(bookingExecutionSchema.safeParse(payload.execution).success, 'Invalid fixture execution data.');
    const { active } = payload.execution;
    const slot = bookingSlot(payload);
    assert.ok(active?.id === planId && active.state === 'agreed' && !active.invalidated
      && Date.parse(active.slot.start) === Date.parse(slot.start)
      && Date.parse(active.slot.end) === Date.parse(slot.end), 'Expected the current agreed run sheet.');
    const { rows: [{ observed_at: observedAt }] } = await client.query('SELECT clock_timestamp() AS observed_at');
    const newTime = observedAt.toISOString();
    for (const role of roles) {
      const reminder = active.reminders?.[role];
      assert.ok(!(role === 'owner' ? payload.ready : payload.delivered), 'The milestone must still be pending.');
      const deadline = Date.parse(role === 'owner' ? active.prepDue : active.deliveryDue);
      const scheduledAt = Date.parse(reminder?.scheduledAt);
      assert.ok(reminder?.state === 'pending' && reminder.attempts === 0 && reminder.nextAt === reminder.scheduledAt
        && scheduledAt === deadline - bookingExecutionReminderLeadMs && scheduledAt > observedAt.getTime(),
      'Expected an untouched, explicitly scheduled reminder 30 minutes ahead of its deadline.');
      reminder.scheduledAt = newTime;
      reminder.nextAt = newTime;
    }
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', sealKey, nonce).setAAD(aad);
    const sealed = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
    const { rowCount } = await client.query(`
      UPDATE event_bookings
      SET sealed_payload = $2, execution_next_at = LEAST(execution_next_at, $3::timestamptz)
      WHERE id = $1 AND retained_until > clock_timestamp()
    `, [bookingId, Buffer.concat([nonce, cipher.getAuthTag(), sealed]), newTime]);
    assert.equal(rowCount, 1);
    await client.query('COMMIT');
    return newTime;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release(true);
  }
}
