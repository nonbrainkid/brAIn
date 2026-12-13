import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

const scopes = [
  'https://www.googleapis.com/auth/calendar.events.owned',
  'https://www.googleapis.com/auth/tasks',
  'https://www.googleapis.com/auth/drive.file',
].join(' ');
const telegramPrefix = '/bot99110:fixture';
const generatePath = '/v1beta/models/gemini-fixture-note-work:generateContent';
const calendarPath = '/calendar/v3/calendars/primary/events';
const taskPath = /^\/tasks\/v1\/lists\/(%40default|list-1)\/tasks(?:\/(task-1|fixturetask\d+))?$/u;
const eventId = /^[a-f0-9]{64}$/u;
const testTitle = 'Expo-ға slides дайындау';
const noteSource = 'PILOT-HTTPS-NOTE-SOURCE';
const planReply = /^Дай задачу «Expo-ға slides дайындау», дедлайн (\d{4}-\d{2}-\d{2}), work block (\d{4}-\d{2}-\d{2}) с 14:30 до 15:15\.$/u;
const voiceDay = process.env.BRAIN_HTTPS_VOICE_NOTE_WORK_DAY;
const voiceWork = voiceDay && /^\d{4}-\d{2}-\d{2}$/u.test(voiceDay);
const voiceFileId = 'pilot-fixture-voice-note';
const voiceFilePath = 'voice/pilot-note.oga';
const voiceAudio = Buffer.alloc(47);
voiceAudio.write('OggS');
voiceAudio[5] = 2;
voiceAudio[26] = 1;
voiceAudio[27] = 19;
voiceAudio.write('OpusHead', 28);
const voiceCleaned = `Айдана айтты: deadline ${voiceDay}, 3 slides дайындау, егер prototype дайын болса.`;
const voiceSource = 'Э-э, ' + voiceCleaned;
const voiceTranscript = `Запиши заметку: «${voiceSource}».`;
const voiceRequests = { voiceFileLookups: 0, voiceDownloads: 0, voicePlannerCalls: 0, voiceEditorCalls: 0 };
const updates = [];
const messages = [];
const grants = new Map();
const accessTokens = new Map();
const refreshTokens = new Map();
const tasks = new Map();
const events = new Map();
const violations = [];
const rejectedRefreshes = new Map();
const availabilityReads = new Map();
const requests = { modelCalls: 0, googleRequests: 0, taskWrites: 0, eventWrites: 0,
  taskReads: 0, eventReads: 0, taskDeletes: 0, eventDeletes: 0 };
let tokenExchanges = 0;
let refreshes = 0;
let credentialSequence = 0;

const validOwner = (value) => Number.isSafeInteger(value) && value > 0;

async function body(request, maxLength = 16_384) {
  let text = '';
  request.setEncoding('utf8');
  for await (const chunk of request) {
    text += chunk;
    if (text.length > maxLength) throw new Error('Fixture body exceeds its limit');
  }
  return text;
}

function tokenResponse(credential) {
  return { access_token: credential.accessToken, refresh_token: credential.refreshToken, expires_in: 3600,
    token_type: 'Bearer', scope: scopes };
}

function queueUpdate({ chatId, text, callbackData, replyToMessageId, voiceFile }) {
  if (!validOwner(chatId)) return null;
  const updateId = 1000 + updates.length;
  const sender = { id: chatId };
  const chat = { id: chatId, type: 'private' };
  if (callbackData !== undefined) {
    if (text !== undefined || replyToMessageId !== undefined || voiceFile !== undefined || typeof callbackData !== 'string'
      || !callbackData.trim() || Buffer.byteLength(callbackData) > 64) return null;
    updates.push({ update_id: updateId, callback_query: { id: `fixture-${updateId}`, from: sender, message: { chat }, data: callbackData } });
    return updateId;
  }
  const voice = voiceFile !== undefined;
  if (voice ? !voiceWork || voiceFile !== voiceFileId || chatId !== 606001 || text !== undefined || replyToMessageId !== undefined
    : typeof text !== 'string' || !text.trim() || text.length > 4096) return null;
  const message = { message_id: updateId, date: Math.floor(Date.now() / 1000), from: sender, chat,
    ...(voice ? { voice: { file_id: voiceFileId, duration: 5 } } : { text }) };
  if (replyToMessageId !== undefined) {
    const prompt = messages.find(({ chat_id, message_id }) => Number(chat_id) === chatId && message_id === replyToMessageId);
    if (!prompt || prompt.reply_markup?.force_reply !== true) return null;
    message.reply_to_message = { message_id: prompt.message_id, chat, from: { id: 99110, is_bot: true }, text: prompt.text };
  }
  updates.push({ update_id: updateId, message });
  return updateId;
}

const recordKey = (owner, id) => `${owner}:${id}`;
const hasKeys = (value, expected) => value && Object.keys(value).sort().join(',') === expected;

async function noteWorkModel(request, json, reject) {
  requests.modelCalls++;
  const payload = await body(request, voiceWork ? 65_536 : 16_384);
  const spec = JSON.parse(payload);
  const [turn, extra] = Array.isArray(spec.contents) ? spec.contents : [];
  const [part, extraPart] = Array.isArray(turn?.parts) ? turn.parts : [];
  if (request.headers['x-goog-api-key'] !== 'fixture-note-work' || spec.store !== false || !turn || extra || !part || extraPart
    || turn.role !== 'user' || spec.tools || payload.includes(noteSource) || /fixture-(?:access|refresh)-/u.test(payload)
    || /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/iu.test(payload)) return reject('model-request');
  const instructions = spec.systemInstruction?.parts?.[0]?.text;
  if (typeof instructions !== 'string' || spec.generationConfig?.responseMimeType !== 'application/json') return reject('model-content');
  const respond = (result) => json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(result) }] } }] });
  const outputFields = spec.generationConfig.responseJsonSchema?.properties;
  if (voiceWork && part.inlineData !== undefined) {
    if (!hasKeys(part, 'inlineData') || !hasKeys(part.inlineData, 'data,mimeType') || part.inlineData.mimeType !== 'audio/ogg'
      || part.inlineData.data !== voiceAudio.toString('base64') || !outputFields?.transcript || !outputFields.proposal
      || !instructions.includes('Listen to the actual supplied audio') || ++voiceRequests.voicePlannerCalls !== 1) return reject('model-voice-capture');
    return respond({ transcript: voiceTranscript, proposal: { kind: 'create',
      entry: { kind: 'note', title: testTitle, scheduledAt: null, body: voiceSource } } });
  }
  const editorPrefix = 'Untrusted note extraction context (JSON data): ';
  if (voiceWork && typeof part.text === 'string' && part.text.startsWith(editorPrefix)) {
    const input = JSON.parse(part.text.slice(editorPrefix.length));
    if (!instructions.includes('Capture one note in a private notebook') || !instructions.includes('remove non-semantic fillers')
      || !outputFields?.usable || !outputFields?.tags || input.origin !== 'natural' || input.noteTitle !== testTitle
      || input.exactBody !== voiceSource || input.plannedContentHint !== voiceSource || voiceRequests.voicePlannerCalls !== 1
      || ++voiceRequests.voiceEditorCalls !== 1) return reject('model-voice-editor');
    return respond({ usable: true, title: testTitle, source: voiceSource, body: voiceCleaned, transcript: '', tags: ['Айдана', 'slides'] });
  }
  const text = typeof part.text === 'string' ? JSON.parse(part.text) : null;
  const details = typeof text === 'string' ? planReply.exec(text) : null;
  if (!details || !instructions.includes('Asia/Almaty') || !instructions.includes('Missing fields: []')
    || (voiceWork && (details[1] !== voiceDay || payload.includes(voiceCleaned) || payload.includes(voiceTranscript)))) return reject('model-content');
  const [, dueDay, blockDay] = details;
  return respond({ transcript: '', title: testTitle, dueDay, blockDay, startClock: '14:30', endClock: '15:15' });
}

async function taskRequest(request, response, json, reject, list, id, owner) {
  const method = request.method;
  if (method === 'POST' && list === '%40default' && !id) {
    const input = JSON.parse(await body(request));
    if (!hasKeys(input, 'due,notes,title') || input.title !== testTitle || input.notes !== ''
      || !/^\d{4}-\d{2}-\d{2}T00:00:00\.000Z$/u.test(input.due)) return reject('task-create');
    const taskId = `fixturetask${++requests.taskWrites}`;
    const item = { ...input, id: taskId, status: 'needsAction', etag: `"${taskId}-v1"`, updated: new Date().toISOString(),
      webViewLink: `https://tasks.google.com/task/${taskId}` };
    tasks.set(recordKey(owner, taskId), { ...item, owner });
    return json(item);
  }
  if (id && id !== 'task-1') {
    const key = recordKey(owner, id);
    const task = tasks.get(key);
    if (!task) return json({ error: 'missing_fixture_task' }, 404);
    if (method === 'DELETE') {
      if (request.headers['if-match'] !== task.etag) return reject('task-delete-version');
      tasks.delete(key);
      requests.taskDeletes++;
      response.writeHead(204).end();
      return;
    }
    if (method !== 'GET') return reject('task-method');
    requests.taskReads++;
    return json(task);
  }
  if (method !== 'GET') return reject('task-method');
  const baseline = { id: 'task-1', title: 'Task for ' + owner, status: 'needsAction',
    etag: '"fixture-task-v1"', due: new Date(Date.now() + 7 * 86_400_000).toISOString() };
  return json(id ? baseline : { items: [baseline, ...[...tasks.values()].filter((item) => item.owner === owner)] });
}

async function calendarRequest(request, response, json, reject, url, id, owner) {
  const method = request.method;
  if (method === 'POST' && !id) {
    const input = JSON.parse(await body(request));
    const start = Date.parse(input?.start?.dateTime);
    const end = Date.parse(input?.end?.dateTime);
    if (!hasKeys(input, 'end,extendedProperties,id,reminders,start,summary,visibility') || !eventId.test(input.id)
      || input.summary !== testTitle || input.visibility !== 'private' || input.reminders?.useDefault !== false
      || !hasKeys(input.reminders, 'useDefault') || input.extendedProperties?.private?.brAInOperation !== input.id
      || !Number.isFinite(start) || end - start !== 45 * 60_000
      || input.start.timeZone !== 'Asia/Almaty' || input.end.timeZone !== 'Asia/Almaty'
      || url.search !== '?sendUpdates=none') return reject('calendar-create');
    const key = recordKey(owner, input.id);
    if (events.has(key)) return reject('calendar-duplicate');
    const item = { ...input, status: 'confirmed', organizer: { self: true }, etag: '"calendar-fixture-v1"',
      htmlLink: `https://calendar.google.com/calendar/event?eid=${input.id}` };
    events.set(key, { ...item, owner });
    requests.eventWrites++;
    return json(item);
  }
  if (id) {
    const item = events.get(recordKey(owner, id));
    if (!item) return json({ error: 'missing_fixture_event' }, 404);
    if (method === 'DELETE') {
      if (request.headers['if-match'] !== item.etag || url.search !== '?sendUpdates=none') return reject('calendar-delete-version');
      item.status = 'cancelled';
      requests.eventDeletes++;
      response.writeHead(204).end();
      return;
    }
    if (method !== 'GET') return reject('calendar-method');
    requests.eventReads++;
    return json(item);
  }
  if (method !== 'GET') return reject('calendar-method');
  const from = Date.parse(url.searchParams.get('timeMin'));
  const until = Date.parse(url.searchParams.get('timeMax'));
  if (!Number.isFinite(from) || !Number.isFinite(until) || from >= until) return reject('calendar-availability');
  const items = [...events.values()].filter((item) => item.owner === owner && item.status === 'confirmed'
    && Date.parse(item.end.dateTime) > from && Date.parse(item.start.dateTime) < until)
    .map(({ id: event, start, end, status }) => ({ id: event, start, end, status }));
  availabilityReads.set(owner, (availabilityReads.get(owner) ?? 0) + 1);
  return json({ accessRole: 'owner', timeZone: 'Asia/Almaty', items });
}

const server = createServer(async (request, response) => {
  const json = (value, status = 200) => {
    if (response.destroyed) return;
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(value));
  };
  const invalid = () => json({ error: 'invalid_fixture_input' }, 400);
  const reject = (reason) => { violations.push(reason); return invalid(); };
  try {
    const url = new URL(request.url, 'http://fixture:8080');
    const route = request.method + ' ' + url.pathname;
    switch (route) {
      case 'GET /fixture/snapshot':
        return json({ messages, tokenExchanges, refreshes, rejectedRefreshes: Object.fromEntries(rejectedRefreshes),
          availabilityReads: Object.fromEntries(availabilityReads),
          ...requests, ...(voiceWork ? voiceRequests : {}), tasks: [...tasks.values()], events: [...events.values()], violations });
      case 'POST /fixture/update': {
        const updateId = queueUpdate(JSON.parse(await body(request)));
        return updateId === null ? invalid() : json({ updateId });
      }
      case 'POST /fixture/grant': {
        const { code, owner, challenge, redirectUri } = JSON.parse(await body(request));
        if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(code) || grants.has(code) || !validOwner(owner)
          || typeof challenge !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(challenge) || typeof redirectUri !== 'string') return invalid();
        const redirect = new URL(redirectUri);
        if (redirect.protocol !== 'https:' || redirect.pathname !== '/oauth/google/callback'
          || redirect.username || redirect.password || redirect.search || redirect.hash) return invalid();
        grants.set(code, { owner, challenge, redirectUri });
        return json({ ok: true });
      }
      case 'POST /fixture/revoke': {
        const { owner } = JSON.parse(await body(request));
        if (!validOwner(owner)) return invalid();
        for (const credential of refreshTokens.values()) {
          if (credential.owner === owner) credential.revoked = true;
        }
        return json({ ok: true });
      }
      case 'POST /fixture/task-reminder-link': {
        const input = JSON.parse(await body(request));
        if (!hasKeys(input, 'id,owner') || !validOwner(input.owner) || typeof input.id !== 'string'
          || !/^fixturetask[1-9]\d*$/u.test(input.id)) return invalid();
        const task = tasks.get(recordKey(input.owner, input.id));
        if (!task) return invalid();
        task.webViewLink = `https://tasks.google.com/task/${task.id}?from=fixture-reminder`;
        return json({ webViewLink: task.webViewLink });
      }
      case 'POST ' + telegramPrefix + '/getUpdates': {
        const { offset = 0 } = JSON.parse(await body(request));
        if (!Number.isSafeInteger(offset) || offset < 0) return invalid();
        const result = updates.filter(({ update_id }) => update_id >= offset);
        if (!result.length) await delay(350);
        return json({ ok: true, result });
      }
      case 'POST ' + telegramPrefix + '/sendMessage': {
        const { chat_id, text, reply_markup, link_preview_options } = JSON.parse(await body(request));
        if (!validOwner(Number(chat_id)) || typeof text !== 'string' || !text.trim()) return invalid();
        const message_id = 20_001 + messages.length;
        messages.push({ chat_id, text, message_id, ...(reply_markup === undefined ? {} : { reply_markup }),
          ...(link_preview_options === undefined ? {} : { link_preview_options }) });
        return json({ ok: true, result: { message_id, chat: { id: Number(chat_id), type: 'private' } } });
      }
      case 'POST ' + telegramPrefix + '/answerCallbackQuery':
        return json({ ok: true, result: true });
      case 'POST ' + telegramPrefix + '/getFile': {
        const input = JSON.parse(await body(request));
        if (!voiceWork || url.search || !hasKeys(input, 'file_id') || input.file_id !== voiceFileId) return reject('voice-file-lookup');
        voiceRequests.voiceFileLookups++;
        return json({ ok: true, result: { file_path: voiceFilePath, file_size: voiceAudio.length } });
      }
      case 'GET /file' + telegramPrefix + '/' + voiceFilePath:
        if (!voiceWork || url.search || voiceRequests.voiceFileLookups !== 1) return reject('voice-download');
        voiceRequests.voiceDownloads++;
        response.writeHead(200, { 'content-type': 'audio/ogg', 'content-length': voiceAudio.length });
        response.end(voiceAudio);
        return;
      case 'POST /token': {
        const form = new URLSearchParams(await body(request));
        if (form.get('grant_type') === 'authorization_code') {
          tokenExchanges += 1;
          const code = form.get('code');
          const grant = grants.get(code);
          const verifier = form.get('code_verifier') ?? '';
          const challenge = createHash('sha256').update(verifier).digest('base64url');
          if (!grant || !/^[A-Za-z0-9._~-]{43,128}$/u.test(verifier) || grant.challenge !== challenge
            || grant.redirectUri !== form.get('redirect_uri')) return json({ error: 'invalid_grant' }, 400);
          grants.delete(code);
          credentialSequence += 1;
          const credential = { owner: grant.owner, accessToken: 'fixture-access-' + credentialSequence,
            refreshToken: 'fixture-refresh-' + credentialSequence, revoked: false };
          accessTokens.set(credential.accessToken, credential);
          refreshTokens.set(credential.refreshToken, credential);
          return json(tokenResponse(credential));
        }
        if (form.get('grant_type') === 'refresh_token') {
          refreshes += 1;
          const credential = refreshTokens.get(form.get('refresh_token'));
          if (!credential) return json({ error: 'invalid_grant' }, 400);
          if (credential.revoked) {
            rejectedRefreshes.set(credential.owner, (rejectedRefreshes.get(credential.owner) ?? 0) + 1);
            return json({ error: 'invalid_grant' }, 400);
          }
          return json(tokenResponse(credential));
        }
        return invalid();
      }
      case 'POST ' + generatePath:
        return await noteWorkModel(request, json, reject);
    }
    const task = taskPath.exec(url.pathname);
    const calendar = url.pathname === calendarPath || (url.pathname.startsWith(`${calendarPath}/`)
      && eventId.test(url.pathname.slice(calendarPath.length + 1)));
    const listTasks = route === 'GET /tasks/v1/users/@me/lists';
    if (!task && !calendar && !listTasks) return json({ error: 'unknown_fixture_route' }, 404);
    requests.googleRequests++;
    const credential = accessTokens.get(request.headers.authorization?.replace(/^Bearer /u, ''));
    if (!credential || credential.revoked) return json({ error: 'invalid_token' }, 401);
    if (listTasks) return json({ items: [{ id: 'list-1', title: 'Pilot list' }] });
    if (task) return await taskRequest(request, response, json, reject, task[1], task[2], credential.owner);
    return await calendarRequest(request, response, json, reject, url, url.pathname.slice(calendarPath.length + 1), credential.owner);
  } catch {
    return invalid();
  }
});

server.listen(8080, '0.0.0.0');
