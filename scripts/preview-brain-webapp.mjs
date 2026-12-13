// Local preview of the brain map Mini App (docs/BRAIN_VIEW.md, stage B). Development only.
//
//   npm run build && node scripts/preview-brain-webapp.mjs [--port 5178] [--lang ru|en] [--empty]
//
// Serves the real page, stylesheet and script from dist/ with the same security headers as the server, and answers the two
// API endpoints from a FICTITIOUS second brain (60 made-up notes in 5 folders). There is no authentication here, so it only
// ever listens on 127.0.0.1 and refuses any other address. Nothing in src/ imports this file; importing it throws.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

if (!process.argv[1] || pathToFileURL(resolve(process.argv[1])).href !== import.meta.url) {
  throw new Error('scripts/preview-brain-webapp.mjs is a development tool: run it with node, never import it');
}

const loopback = '127.0.0.1';
const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback;
};
const host = option('host', loopback);
const port = Number(option('port', '5178'));
const language = option('lang', 'ru') === 'en' ? 'en' : 'ru';
const empty = args.includes('--empty');

if (host !== loopback) {
  console.error(`Refusing to start: the preview has no authentication and listens on ${loopback} only.`);
  process.exit(1);
}
if (!Number.isInteger(port) || port < 1024 || port > 65535) {
  console.error('Refusing to start: --port must be 1024-65535.');
  process.exit(1);
}

const dist = new URL('../dist/src/', import.meta.url);
let page;
let view;
let shape;
let script;
try {
  page = await import(new URL('brain-webapp-page.js', dist).href);
  view = await import(new URL('brain-view.js', dist).href);
  ({ brainWebAppSnapshot: shape } = await import(new URL('brain-webapp.js', dist).href));
  script = readFileSync(new URL('brain-webapp/client.js', dist), 'utf8');
} catch {
  console.error('Build first: npm run build');
  process.exit(1);
}

// ---------- fictitious data ----------

const folders = ['Учёба', 'Работа', 'Идеи', 'Здоровье', 'Reading'];
const titles = [
  ['Курсовая по ООП', 'Учёба', ['ооп', 'дедлайн']], ['Лекция: паттерны проектирования', 'Учёба', ['ооп', 'лекции']],
  ['Конспект по базам данных', 'Учёба', ['sql', 'лекции']], ['Экзамен по матанализу — вопросы', 'Учёба', ['экзамен']],
  ['Lab 3: linked lists', 'Учёба', ['алгоритмы', 'дедлайн']], ['Графы: BFS и DFS', 'Учёба', ['алгоритмы']],
  ['Нормализация таблиц', 'Учёба', ['sql']], ['Семинар по философии', 'Учёба', ['лекции']],
  ['Подготовка к сессии', 'Учёба', ['экзамен', 'план']], ['Big-O cheat sheet', 'Учёба', ['алгоритмы']],
  ['Диплом: выбор темы', 'Учёба', ['план']], ['Английский: неправильные глаголы', 'Учёба', ['english']],
  ['Стендап команды, понедельник', 'Работа', ['встречи']], ['Ретро спринта 14', 'Работа', ['встречи', 'команда']],
  ['Баг с авторизацией в мобилке', 'Работа', ['баги']], ['Code review checklist', 'Работа', ['команда']],
  ['Задачи на неделю', 'Работа', ['план']], ['Созвон с заказчиком', 'Работа', ['встречи', 'клиенты']],
  ['Release notes v2.3', 'Работа', ['релиз']], ['Онбординг нового разработчика', 'Работа', ['команда']],
  ['Метрики после релиза', 'Работа', ['релиз', 'аналитика']], ['Вопросы к собеседованию', 'Работа', ['команда']],
  ['Бюджет проекта на квартал', 'Работа', ['клиенты', 'план']],
  ['Идеи для стартапа', 'Идеи', ['стартап']], ['Бот для учёта расходов', 'Идеи', ['стартап', 'боты']],
  ['Pitch deck: структура', 'Идеи', ['стартап', 'питч']], ['Сервис обмена конспектами', 'Идеи', ['стартап', 'учёба']],
  ['Подкаст про продуктивность', 'Идеи', ['контент']], ['Telegram mini app для кафе', 'Идеи', ['боты']],
  ['Название для проекта', 'Идеи', ['питч']], ['Конкуренты и их цены', 'Идеи', ['стартап', 'аналитика']],
  ['Идея: карта знаний', 'Идеи', ['контент']], ['Hackathon team ideas', 'Идеи', ['команда', 'стартап']],
  ['Тренировка: ноги', 'Здоровье', ['спорт']], ['План питания на неделю', 'Здоровье', ['еда', 'план']],
  ['Сон: наблюдения', 'Здоровье', ['сон']], ['Пробежка 5 км', 'Здоровье', ['спорт']],
  ['Записаться к стоматологу', 'Здоровье', ['дела']], ['Витамины и анализы', 'Здоровье', ['дела']],
  ['Медитация 10 минут', 'Здоровье', ['сон']], ['Рецепт овсянки', 'Здоровье', ['еда']],
  ['Atomic Habits — notes', 'Reading', ['привычки', 'книги']], ['«Мастер и Маргарита»: цитаты', 'Reading', ['книги']],
  ['Clean Code, chapter 3', 'Reading', ['книги', 'ооп']], ['Статья про внимание', 'Reading', ['привычки']],
  ['Deep Work: key ideas', 'Reading', ['книги', 'привычки']], ['Список книг на лето', 'Reading', ['книги', 'план']],
  ['Designing Data-Intensive Apps', 'Reading', ['книги', 'sql']], ['Лонгрид о стартапах в Алматы', 'Reading', ['стартап']],
  ['Купить подарок маме', undefined, ['дела']], ['Пароль от Wi-Fi в коворкинге — спросить', undefined, ['дела']],
  ['Мысли после прогулки', undefined, []], ['Фото доски с лекции', undefined, ['лекции']],
  ['Список покупок', undefined, ['еда']], ['Random thought about time', undefined, []],
  ['Поездка на выходные', undefined, ['план']], ['Фильмы посмотреть', undefined, []],
  ['Голосовое: планы на месяц', undefined, ['план']], ['Ссылки с митапа', undefined, ['встречи']],
  ['Черновик эссе по истории', 'Учёба', ['дедлайн']],
];
const linkPairs = [[0, 1], [0, 42], [1, 15], [2, 6], [2, 47], [3, 8], [4, 5], [4, 9], [5, 9], [10, 8], [13, 12], [14, 18],
  [16, 22], [17, 22], [18, 20], [23, 24], [23, 25], [23, 26], [23, 30], [25, 29], [27, 31], [28, 24], [32, 23], [33, 35],
  [34, 37], [36, 38], [40, 44], [41, 45], [44, 43], [46, 24], [50, 33], [56, 16], [57, 17]];

const now = Date.now();
const id = (index) => `00000000-0000-4000-8000-${(index + 1).toString(16).padStart(12, '0')}`;
const notes = empty ? [] : titles.map(([title, folder, tags], index) => ({
  id: id(index), status: 'open', title, source: title, tags, ...(folder ? { folder } : {}),
  body: `${title}.\n\nЭто вымышленная заметка для локального превью карты. ${'Здесь мог бы быть текст голосового сообщения, расшифрованный и разложенный по полочкам. '.repeat(1 + index % 3)}\n\n— Пункт один\n— Пункт два`,
  receivedAt: new Date(now - index * 37 * 3600_000).toISOString(), lastEditedAt: new Date(now - index * 37 * 3600_000).toISOString(),
  ...(title.startsWith('Фото') ? { photo: true } : {}),
}));
const links = empty ? [] : linkPairs.map(([from, to]) => ({ from: id(from), to: id(to) }));
// The same shaping as the real endpoint: summaries and snippets only, folder and tag keys.
const snapshot = shape(view.buildBrainSnapshot({ notes, links, truncated: false }));
const byId = new Map(notes.map((note) => [note.id, note]));

// ---------- server ----------

const headers = (csp, type) => ({
  'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
  'content-security-policy': csp,
});
const json = (response, status, value) => {
  response.writeHead(status, headers(page.brainWebAppApiCsp, 'application/json; charset=utf-8'));
  response.end(JSON.stringify(value));
};

const server = createServer((request, response) => {
  const path = new URL(request.url ?? '/', `http://${loopback}`).pathname;
  if (request.method === 'GET' && path === '/app/brain') {
    response.writeHead(200, headers(page.brainWebAppPageCsp, 'text/html; charset=utf-8'));
    return response.end(page.brainWebAppHtml);
  }
  if (request.method === 'GET' && path === '/app/brain/app.js') {
    response.writeHead(200, headers(page.brainWebAppApiCsp, 'text/javascript; charset=utf-8'));
    return response.end(script);
  }
  if (request.method === 'GET' && path === '/app/brain/app.css') {
    response.writeHead(200, headers(page.brainWebAppApiCsp, 'text/css; charset=utf-8'));
    return response.end(page.brainWebAppCss);
  }
  if (request.method === 'POST' && (path === '/app/brain/api/snapshot' || path === '/app/brain/api/note')) {
    const chunks = [];
    let size = 0;
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > 8192) request.destroy();
      else chunks.push(chunk);
    });
    request.on('end', () => {
      let body = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {
        return json(response, 400, { error: 'bad_request' });
      }
      // A little latency, so the loading states are visible.
      setTimeout(() => {
        if (path.endsWith('/snapshot')) return json(response, 200, snapshot);
        const note = typeof body.id === 'string' ? byId.get(body.id.toLowerCase()) : undefined;
        return note ? json(response, 200, { id: note.id, title: note.title, body: note.body }) : json(response, 404, { error: 'not_found' });
      }, 250);
    });
    return undefined;
  }
  return json(response, 404, { error: 'not_found' });
});

server.listen(port, loopback, () => {
  const address = server.address();
  if (!address || typeof address === 'string' || address.address !== loopback) {
    console.error('Refusing to serve: not bound to the loopback address.');
    server.close();
    process.exit(1);
  }
  // A made-up launch fragment: the page reads its language from it, as from Telegram. The preview server never checks it.
  const user = JSON.stringify({ id: 1, first_name: 'Preview', language_code: language });
  const initData = new URLSearchParams({ user, auth_date: String(Math.floor(now / 1000)), hash: '0'.repeat(64) }).toString();
  const fragment = new URLSearchParams({ tgWebAppData: initData, tgWebAppVersion: '8.0', tgWebAppPlatform: 'unknown' }).toString();
  console.log(`Brain map preview (fictitious data, ${notes.length} notes): http://${loopback}:${address.port}/app/brain#${fragment}`);
  console.log('Ctrl+C to stop.');
});
