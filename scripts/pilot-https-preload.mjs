const nativeFetch = globalThis.fetch;
const telegramPath = /^\/bot99110:fixture\/(?:getUpdates|sendMessage|answerCallbackQuery)$/u;
const voiceWorkEnabled = /^\d{4}-\d{2}-\d{2}$/u.test(process.env.BRAIN_HTTPS_VOICE_NOTE_WORK_DAY ?? '');
const taskPath = /^\/tasks\/v1\/lists\/(%40default|list-1)\/tasks(?:\/(task-1|fixturetask\d+))?$/u;
const calendarPath = '/calendar/v3/calendars/primary/events';
const calendarItem = /^\/calendar\/v3\/calendars\/primary\/events\/[a-f0-9]{64}$/u;
const generatePath = '/v1beta/models/gemini-fixture-note-work:generateContent';

function fixtureGoogleRoute(url, method) {
  if (url.origin === 'https://tasks.googleapis.com') {
    if (url.pathname === '/tasks/v1/users/@me/lists') return method === 'GET';
    const task = taskPath.exec(url.pathname);
    if (!task) return false;
    const [, list, id] = task;
    if (method === 'GET') return true;
    if (method === 'POST') return !url.search && list === '%40default' && !id;
    return method === 'DELETE' && !url.search && Boolean(id?.startsWith('fixturetask'));
  }
  if (url.origin !== 'https://www.googleapis.com') return false;
  if (url.pathname === calendarPath) return method === 'GET' || (method === 'POST' && url.search === '?sendUpdates=none');
  if (!calendarItem.test(url.pathname)) return false;
  return (method === 'GET' && !url.search) || (method === 'DELETE' && url.search === '?sendUpdates=none');
}

globalThis.fetch = (input, init) => {
  const url = new URL(input);
  const method = init?.method ?? 'GET';
  if (url.href === 'http://127.0.0.1:3000/healthz' && method === 'GET') return nativeFetch(url, init);

  const allowed =
    (url.origin === 'https://api.telegram.org' && telegramPath.test(url.pathname) && method === 'POST' && !url.search)
    || (voiceWorkEnabled && url.origin === 'https://api.telegram.org' && !url.search
      && ((method === 'POST' && url.pathname === '/bot99110:fixture/getFile')
        || (method === 'GET' && url.pathname === '/file/bot99110:fixture/voice/pilot-note.oga')))
    || (url.origin === 'https://oauth2.googleapis.com' && url.pathname === '/token' && method === 'POST' && !url.search)
    || (url.origin === 'https://generativelanguage.googleapis.com' && url.pathname === generatePath && method === 'POST' && !url.search)
    || fixtureGoogleRoute(url, method);
  if (!allowed || url.username || url.password || url.hash) throw new Error('Unexpected request in isolated provider fixture');
  return nativeFetch(new URL(url.pathname + url.search, 'http://fixture:8080'), { ...init, redirect: 'error' });
};
