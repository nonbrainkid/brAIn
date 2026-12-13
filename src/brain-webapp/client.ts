/**
 * The brain map Mini App page script (docs/BRAIN_VIEW.md, stage B). It runs in the browser, inside Telegram: compiled by tsc
 * into dist/src/brain-webapp/client.js and served as /app/brain/app.js. No imports, no dependencies, no network access other
 * than this origin's two POST endpoints.
 *
 * Security rules of this file:
 *  - note text (titles, folders, tags, bodies) is only ever set with textContent or drawn on the canvas, never parsed as HTML;
 *  - styles change only through the CSSOM (element.style / classList), which the page's CSP allows, never a style attribute;
 *  - initData goes in the Authorization header of a POST, never into a URL, storage or a log.
 */
export {};

type Language = 'ru' | 'en';
type Note = { id: string; title: string; folder?: string; tags: string[]; receivedAt: string; snippet: string; photo?: true };
type Label = { key: string; name: string; count: number };
type Snapshot = {
  notes: Note[]; folders: Label[]; unfiled: number; tags: Label[]; links: { from: string; to: string }[];
  sharedTags: { a: string; b: string; count: number }[]; truncated: boolean;
};
type ApiResult<T> = { ok: true; data: T } | { ok: false; kind: 'auth' | 'missing' | 'network' };

interface TelegramBackButton { show(): void; hide(): void; onClick(callback: () => void): void }
interface TelegramWebApp {
  initData?: string;
  themeParams?: Record<string, string | undefined>;
  ready?(): void;
  expand?(): void;
  isVersionAtLeast?(version: string): boolean;
  disableVerticalSwipes?(): void;
  onEvent?(event: string, callback: () => void): void;
  BackButton?: TelegramBackButton;
}
declare global {
  interface Window { Telegram?: { WebApp?: TelegramWebApp } }
}

// ---------- launch data ----------

const webApp: TelegramWebApp | undefined = window.Telegram?.WebApp;
const hashParams = new URLSearchParams(location.hash.slice(1));

/** initData from the SDK, or from the launch fragment when telegram-web-app.js did not load. */
const initData = (webApp?.initData || hashParams.get('tgWebAppData') || '').slice(0, 4096);

function parseJson(value: string | null | undefined): unknown {
  if (!value) return undefined;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

function launchLanguage(): Language {
  const user = parseJson(new URLSearchParams(initData).get('user'));
  const code = user && typeof user === 'object' ? (user as { language_code?: unknown }).language_code : undefined;
  if (typeof code !== 'string' || !code) return 'ru';
  return /^(?:ru|kk)\b/iu.test(code) ? 'ru' : 'en';
}

const language = launchLanguage();

const copy = {
  ru: {
    loading: 'Загружаю карту…',
    empty: 'Пока нет заметок — отправь голосовое в чат',
    auth: 'Открой карту заново из бота',
    network: 'Не удалось загрузить карту. Проверь интернет и попробуй ещё раз.',
    retry: 'Повторить',
    graph: 'Граф',
    list: 'Список',
    search: 'Поиск по заголовкам',
    all: 'Все',
    unfiled: 'Без папки',
    shared: 'Общие теги',
    close: 'Закрыть',
    truncated: (count: number) => `Показаны последние ${count} заметок`,
    bodyLoading: 'Загружаю текст…',
    bodyFailed: 'Полный текст не загрузился. Нажми на заметку ещё раз.',
    bodyMissing: 'Этой заметки больше нет.',
    related: 'Связанные заметки',
    nothing: 'Ничего не найдено',
    photo: 'фото',
    locale: 'ru-RU',
  },
  en: {
    loading: 'Loading the map…',
    empty: 'No notes yet — send a voice message in the chat',
    auth: 'Open the map again from the bot',
    network: 'Could not load the map. Check the connection and try again.',
    retry: 'Retry',
    graph: 'Graph',
    list: 'List',
    search: 'Search titles',
    all: 'All',
    unfiled: 'No folder',
    shared: 'Shared tags',
    close: 'Close',
    truncated: (count: number) => `Showing the latest ${count} notes`,
    bodyLoading: 'Loading the text…',
    bodyFailed: 'The full text did not load. Tap the note again.',
    bodyMissing: 'This note is gone.',
    related: 'Related notes',
    nothing: 'Nothing found',
    photo: 'photo',
    locale: 'en-GB',
  },
}[language];

// ---------- DOM ----------

function element<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error(`Missing #${id}`);
  return found as T;
}

function make<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const ui = {
  tabGraph: element<HTMLButtonElement>('tab-graph'),
  tabList: element<HTMLButtonElement>('tab-list'),
  search: element<HTMLInputElement>('search'),
  folderChips: element<HTMLDivElement>('folder-chips'),
  tagChips: element<HTMLDivElement>('tag-chips'),
  stage: element<HTMLElement>('stage'),
  canvas: element<HTMLCanvasElement>('graph'),
  list: element<HTMLDivElement>('list'),
  notice: element<HTMLParagraphElement>('notice'),
  overlay: element<HTMLDivElement>('overlay'),
  legend: element<HTMLDivElement>('legend'),
  sharedToggle: element<HTMLInputElement>('toggle-shared'),
  sharedLabel: element<HTMLSpanElement>('toggle-shared-label'),
  state: element<HTMLDivElement>('state'),
  spinner: element<HTMLDivElement>('spinner'),
  stateText: element<HTMLParagraphElement>('state-text'),
  retry: element<HTMLButtonElement>('retry'),
  sheet: element<HTMLElement>('sheet'),
  sheetTitle: element<HTMLHeadingElement>('sheet-title'),
  sheetClose: element<HTMLButtonElement>('sheet-close'),
  sheetMeta: element<HTMLParagraphElement>('sheet-meta'),
  sheetTags: element<HTMLDivElement>('sheet-tags'),
  sheetBody: element<HTMLDivElement>('sheet-body'),
  sheetStatus: element<HTMLParagraphElement>('sheet-status'),
  sheetLinksTitle: element<HTMLHeadingElement>('sheet-links-title'),
  sheetLinks: element<HTMLDivElement>('sheet-links'),
};

document.documentElement.lang = language;
ui.tabGraph.textContent = copy.graph;
ui.tabList.textContent = copy.list;
ui.search.placeholder = copy.search;
ui.sharedLabel.textContent = copy.shared;
ui.sheetClose.setAttribute('aria-label', copy.close);
ui.retry.textContent = copy.retry;
ui.stateText.textContent = copy.loading;

// ---------- theme ----------

const brand = { bg: '#140C12', surface: '#21161E', text: '#F6EEF3', hint: '#A8949F', accent: '#FF7AB6' };
const palette = { bg: brand.bg, text: brand.text, hint: brand.hint, accent: brand.accent, light: false };
const folderColors = ['#FF7AB6', '#7AA2FF', '#5CD6A0', '#FFB86B', '#B48CFF', '#4FD1E0', '#F2D45C', '#FF6B6B', '#9BD45C', '#D98CB3'];

function hexColor(value: string | undefined): string | undefined {
  return value && /^#[0-9a-f]{6}$/iu.test(value) ? value : undefined;
}

function luminance(hex: string): number {
  const channel = (offset: number) => parseInt(hex.slice(offset, offset + 2), 16) / 255;
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

function themeParams(): Record<string, string | undefined> {
  if (webApp?.themeParams && Object.keys(webApp.themeParams).length) return webApp.themeParams;
  const fromHash = parseJson(hashParams.get('tgWebAppThemeParams'));
  return fromHash && typeof fromHash === 'object' ? fromHash as Record<string, string | undefined> : {};
}

/** Telegram's colours where it gave valid ones, the brAIn palette otherwise. Applied through CSS custom properties. */
function applyTheme(): void {
  const theme = themeParams();
  const bg = hexColor(theme.bg_color) ?? brand.bg;
  const light = luminance(bg) > 0.5;
  const values: Record<string, string> = {
    '--bg': bg,
    '--surface': hexColor(theme.secondary_bg_color) ?? hexColor(theme.section_bg_color) ?? (light ? '#F1ECEF' : brand.surface),
    '--surface-2': hexColor(theme.section_bg_color) ?? (light ? '#E6DEE3' : '#2D2029'),
    '--line': hexColor(theme.section_separator_color) ?? (light ? '#DDD3D9' : '#34262F'),
    '--overlay': light ? 'rgba(255, 255, 255, 0.82)' : 'rgba(20, 12, 18, 0.78)',
    '--text': hexColor(theme.text_color) ?? (light ? '#1E1419' : brand.text),
    '--hint': hexColor(theme.hint_color) ?? (light ? '#7D6B75' : brand.hint),
    '--accent': hexColor(theme.accent_text_color) ?? hexColor(theme.link_color) ?? brand.accent,
    '--button': hexColor(theme.button_color) ?? brand.accent,
    '--button-text': hexColor(theme.button_text_color) ?? brand.bg,
  };
  const root = document.documentElement;
  for (const [name, value] of Object.entries(values)) root.style.setProperty(name, value);
  root.classList.toggle('is-light', light);
  palette.bg = bg;
  palette.text = values['--text']!;
  palette.hint = values['--hint']!;
  palette.accent = values['--accent']!;
  palette.light = light;
  requestDraw();
}

// ---------- API ----------

async function api<T>(path: string, body: Record<string, unknown>): Promise<ApiResult<T>> {
  if (!initData) return { ok: false, kind: 'auth' };
  try {
    const response = await fetch(path, {
      method: 'POST',
      headers: { 'Authorization': `tma ${initData}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      cache: 'no-store',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    });
    if (response.status === 401 || response.status === 403) return { ok: false, kind: 'auth' };
    if (response.status === 404) return { ok: false, kind: 'missing' };
    if (!response.ok) return { ok: false, kind: 'network' };
    return { ok: true, data: await response.json() as T };
  } catch {
    return { ok: false, kind: 'network' };
  }
}

const text = (value: unknown, max: number): string => typeof value === 'string' ? value.slice(0, max) : '';

/** Keeps only well-formed parts of the server's answer. */
function readSnapshot(value: unknown): Snapshot | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Partial<Record<keyof Snapshot, unknown>>;
  if (!Array.isArray(raw.notes)) return null;
  const labels = (items: unknown): Label[] => Array.isArray(items) ? items.flatMap((item: unknown) => {
    const label = item as Partial<Label> | null;
    return label && typeof label.key === 'string' && label.key && typeof label.name === 'string' && typeof label.count === 'number'
      ? [{ key: label.key.slice(0, 120), name: label.name.slice(0, 120), count: label.count }] : [];
  }) : [];
  const notes = raw.notes.slice(0, 1000).flatMap((item: unknown): Note[] => {
    const note = item as Partial<Note> | null;
    if (!note || typeof note.id !== 'string' || !note.id || typeof note.title !== 'string') return [];
    return [{
      id: note.id.slice(0, 64), title: note.title.slice(0, 200) || '…',
      ...(typeof note.folder === 'string' && note.folder ? { folder: note.folder.slice(0, 120) } : {}),
      tags: Array.isArray(note.tags) ? note.tags.filter((tag): tag is string => typeof tag === 'string' && tag.length > 0).slice(0, 12) : [],
      receivedAt: text(note.receivedAt, 40), snippet: text(note.snippet, 200), ...(note.photo === true ? { photo: true as const } : {}),
    }];
  });
  const pairs = <T>(items: unknown, read: (item: Record<string, unknown>) => T | null): T[] => Array.isArray(items)
    ? items.flatMap((item: unknown) => {
      const found = item && typeof item === 'object' ? read(item as Record<string, unknown>) : null;
      return found ? [found] : [];
    }) : [];
  return {
    notes,
    folders: labels(raw.folders),
    unfiled: typeof raw.unfiled === 'number' ? raw.unfiled : 0,
    tags: labels(raw.tags),
    links: pairs(raw.links, (link) => typeof link.from === 'string' && typeof link.to === 'string' ? { from: link.from, to: link.to } : null),
    sharedTags: pairs(raw.sharedTags, (pair) => typeof pair.a === 'string' && typeof pair.b === 'string'
      ? { a: pair.a, b: pair.b, count: typeof pair.count === 'number' && pair.count > 0 ? pair.count : 1 } : null),
    truncated: raw.truncated === true,
  };
}

// ---------- graph model ----------

const linkKind = 0;
const sharedKind = 1;

type Graph = {
  notes: Note[];
  n: number;
  index: Map<string, number>;
  x: Float32Array; y: Float32Array; vx: Float32Array; vy: Float32Array;
  fixed: Uint8Array; fx: Float32Array; fy: Float32Array;
  radius: Float32Array;
  color: string[];
  /** Normalized titles for search. */
  search: string[];
  edgeA: Int32Array; edgeB: Int32Array; edgeKind: Uint8Array; edgeLength: Float32Array; edgeStrength: Float32Array; edgeBias: Float32Array;
  /** Edge numbers per node. */
  edgesOf: number[][];
  /** Node numbers, biggest first: the order labels are drawn in. */
  byRadius: number[];
};

let snapshot: Snapshot | null = null;
let graph: Graph | null = null;
const folderColor = new Map<string, string>();
const folderName = new Map<string, string>();
const tagName = new Map<string, string>();

function normalize(value: string): string {
  return value.normalize('NFKC').toLowerCase().replaceAll('ё', 'е').trim();
}

function colorOf(note: Note): string {
  return note.folder ? folderColor.get(note.folder) ?? palette.hint : palette.hint;
}

function buildGraph(data: Snapshot): Graph {
  const notes = data.notes;
  const n = notes.length;
  const index = new Map(notes.map((note, position) => [note.id, position]));
  const edges: { a: number; b: number; kind: number; weight: number }[] = [];
  const seen = new Set<string>();
  for (const link of data.links) {
    const a = index.get(link.from);
    const b = index.get(link.to);
    if (a === undefined || b === undefined || a === b) continue;
    const key = a < b ? `${a}|${b}` : `${b}|${a}`;
    if (seen.has(key)) continue;
    seen.add(key);
    edges.push({ a, b, kind: linkKind, weight: 1 });
  }
  for (const pair of data.sharedTags.slice(0, 2000)) {
    const a = index.get(pair.a);
    const b = index.get(pair.b);
    if (a === undefined || b === undefined || a === b) continue;
    const key = a < b ? `${a}|${b}` : `${b}|${a}`;
    if (seen.has(key)) continue;
    seen.add(key);
    edges.push({ a, b, kind: sharedKind, weight: Math.min(pair.count, 3) });
  }
  const m = edges.length;
  const degree = new Float32Array(n);
  const linkDegree = new Float32Array(n);
  const edgesOf: number[][] = Array.from({ length: n }, () => []);
  edges.forEach((edge, number) => {
    degree[edge.a]!++;
    degree[edge.b]!++;
    if (edge.kind === linkKind) {
      linkDegree[edge.a]!++;
      linkDegree[edge.b]!++;
    }
    edgesOf[edge.a]!.push(number);
    edgesOf[edge.b]!.push(number);
  });
  const graphModel: Graph = {
    notes, n, index,
    x: new Float32Array(n), y: new Float32Array(n), vx: new Float32Array(n), vy: new Float32Array(n),
    fixed: new Uint8Array(n), fx: new Float32Array(n), fy: new Float32Array(n),
    radius: new Float32Array(n),
    color: notes.map(colorOf),
    search: notes.map((note) => normalize(note.title)),
    edgeA: new Int32Array(m), edgeB: new Int32Array(m), edgeKind: new Uint8Array(m),
    edgeLength: new Float32Array(m), edgeStrength: new Float32Array(m), edgeBias: new Float32Array(m),
    edgesOf,
    byRadius: [],
  };
  edges.forEach((edge, number) => {
    const da = degree[edge.a]!;
    const db = degree[edge.b]!;
    graphModel.edgeA[number] = edge.a;
    graphModel.edgeB[number] = edge.b;
    graphModel.edgeKind[number] = edge.kind;
    graphModel.edgeLength[number] = edge.kind === linkKind ? 46 : 70;
    graphModel.edgeStrength[number] = (edge.kind === linkKind ? 1 : 0.25 * edge.weight) / Math.min(da, db);
    graphModel.edgeBias[number] = da / (da + db);
  });
  for (let i = 0; i < n; i++) graphModel.radius[i] = 4 + Math.min(11, 1.5 * Math.sqrt(linkDegree[i]! * 3 + degree[i]!));
  graphModel.byRadius = [...Array(n).keys()].sort((first, second) => graphModel.radius[second]! - graphModel.radius[first]!);

  // Phyllotaxis start, notes of one folder next to each other: the layout settles quickly and folders start as clusters.
  const order = [...Array(n).keys()].sort((first, second) =>
    (notes[first]!.folder ?? '￿').localeCompare(notes[second]!.folder ?? '￿') || first - second);
  order.forEach((node, position) => {
    const radius = 9 * Math.sqrt(0.5 + position);
    const angle = position * Math.PI * (3 - Math.sqrt(5));
    graphModel.x[node] = radius * Math.cos(angle);
    graphModel.y[node] = radius * Math.sin(angle);
  });
  return graphModel;
}

// ---------- simulation ----------

const alphaMin = 0.003;
const alphaDecay = 1 - Math.pow(alphaMin, 1 / 280);
const velocityKeep = 0.6;
const charge = -42;
const maxChargeDistance2 = 420 * 420;
const gravity = 0.045;
/** A hard cap on simulation steps between two settles, whatever happens. */
const maxTicks = 700;
let alpha = 1;
let alphaTarget = 0;
let ticks = 0;

function tick(model: Graph): void {
  alpha += (alphaTarget - alpha) * alphaDecay;
  const { n, x, y, vx, vy } = model;
  for (let e = 0; e < model.edgeA.length; e++) {
    const a = model.edgeA[e]!;
    const b = model.edgeB[e]!;
    let dx = x[b]! + vx[b]! - x[a]! - vx[a]!;
    let dy = y[b]! + vy[b]! - y[a]! - vy[a]!;
    let length = Math.sqrt(dx * dx + dy * dy) || 1e-3;
    length = (length - model.edgeLength[e]!) / length * alpha * model.edgeStrength[e]!;
    dx *= length;
    dy *= length;
    const bias = model.edgeBias[e]!;
    vx[b]! -= dx * bias;
    vy[b]! -= dy * bias;
    vx[a]! += dx * (1 - bias);
    vy[a]! += dy * (1 - bias);
  }
  // Repulsion between every pair (at most 500 notes: about 125 000 pairs, a few milliseconds).
  const strength = charge * alpha;
  for (let i = 0; i < n; i++) {
    const xi = x[i]!;
    const yi = y[i]!;
    let fx = 0;
    let fy = 0;
    for (let j = i + 1; j < n; j++) {
      let dx = x[j]! - xi;
      let dy = y[j]! - yi;
      let distance2 = dx * dx + dy * dy;
      if (distance2 > maxChargeDistance2) continue;
      if (distance2 < 1) {
        dx = ((i * 7 + j * 13) % 11 - 5) * 0.1 || 0.1;
        dy = ((i * 3 + j * 5) % 7 - 3) * 0.1 || 0.1;
        distance2 = Math.max(1, dx * dx + dy * dy);
      }
      const w = strength / distance2;
      fx += dx * w;
      fy += dy * w;
      vx[j]! -= dx * w;
      vy[j]! -= dy * w;
    }
    vx[i]! += fx - xi * gravity * alpha;
    vy[i]! += fy - yi * gravity * alpha;
  }
  for (let i = 0; i < n; i++) {
    if (model.fixed[i]) {
      x[i] = model.fx[i]!;
      y[i] = model.fy[i]!;
      vx[i] = 0;
      vy[i] = 0;
      continue;
    }
    vx[i]! *= velocityKeep;
    vy[i]! *= velocityKeep;
    x[i]! += vx[i]!;
    y[i]! += vy[i]!;
  }
  ticks++;
}

function settled(): boolean {
  return (alpha < alphaMin && alphaTarget === 0) || ticks >= maxTicks;
}

function reheat(target: number): void {
  alphaTarget = target;
  if (target > 0) {
    alpha = Math.max(alpha, target);
    ticks = Math.min(ticks, maxTicks - 200);
  }
  requestDraw();
}

// ---------- view ----------

const view = { x: 0, y: 0, k: 1 };
let autoFit = true;
/** Set once the settled layout has been fitted to the canvas (cleared on every load). */
let settledFit = false;
let width = 0;
let height = 0;
let ratio = 1;
const context = ui.canvas.getContext('2d', { alpha: false });

function resize(): void {
  const box = ui.canvas.getBoundingClientRect();
  ratio = Math.min(2, window.devicePixelRatio || 1);
  width = Math.max(1, box.width);
  height = Math.max(1, box.height);
  ui.canvas.width = Math.round(width * ratio);
  ui.canvas.height = Math.round(height * ratio);
  if (autoFit) fit(false);
  requestDraw();
}

function fit(smooth: boolean): void {
  if (!graph || !graph.n) {
    view.x = width / 2;
    view.y = height / 2;
    return;
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < graph.n; i++) {
    const r = graph.radius[i]!;
    minX = Math.min(minX, graph.x[i]! - r);
    maxX = Math.max(maxX, graph.x[i]! + r);
    minY = Math.min(minY, graph.y[i]! - r);
    maxY = Math.max(maxY, graph.y[i]! + r);
  }
  const padding = 20;
  const k = Math.max(0.15, Math.min(2.2, (width - padding * 2) / Math.max(1, maxX - minX), (height - padding * 2 - 40) / Math.max(1, maxY - minY)));
  const x = width / 2 - (minX + maxX) / 2 * k;
  const y = (height - 40) / 2 - (minY + maxY) / 2 * k;
  const step = smooth ? 0.18 : 1;
  view.k += (k - view.k) * step;
  view.x += (x - view.x) * step;
  view.y += (y - view.y) * step;
}

function toWorld(screenX: number, screenY: number): { x: number; y: number } {
  return { x: (screenX - view.x) / view.k, y: (screenY - view.y) / view.k };
}

function zoomAt(screenX: number, screenY: number, k: number): void {
  const next = Math.max(0.1, Math.min(6, k));
  const world = toWorld(screenX, screenY);
  view.k = next;
  view.x = screenX - world.x * next;
  view.y = screenY - world.y * next;
}

// ---------- filters ----------

/** null: no folder filter; '': notes without a folder; otherwise a folder key. */
let folderFilter: string | null = null;
let tagFilter: string | null = null;
let query = '';
let active = new Uint8Array(0);
let filtering = false;
let showShared = true;
let selected = -1;

function matches(note: Note, position: number): boolean {
  if (folderFilter !== null && (folderFilter === '' ? note.folder !== undefined : note.folder !== folderFilter)) return false;
  if (tagFilter !== null && !note.tags.includes(tagFilter)) return false;
  return !query || (graph?.search[position] ?? '').includes(query);
}

function applyFilters(): void {
  if (!graph) return;
  filtering = folderFilter !== null || tagFilter !== null || query !== '';
  active = new Uint8Array(graph.n);
  graph.notes.forEach((note, position) => {
    active[position] = matches(note, position) ? 1 : 0;
  });
  for (const chip of ui.folderChips.children) {
    const key = (chip as HTMLElement).dataset.key;
    chip.classList.toggle('is-active', key === 'all' ? folderFilter === null : key === `f:${folderFilter ?? ''}` && folderFilter !== null);
  }
  for (const chip of ui.tagChips.children) {
    const key = (chip as HTMLElement).dataset.key;
    chip.classList.toggle('is-active', key === `t:${tagFilter ?? ''}` && tagFilter !== null);
  }
  if (!ui.list.hidden) renderList();
  requestDraw();
}

// ---------- drawing ----------

let drawQueued = false;

function requestDraw(): void {
  if (drawQueued) return;
  drawQueued = true;
  requestAnimationFrame(frame);
}

function frame(): void {
  drawQueued = false;
  if (!graph || !context) return;
  if (!settled()) {
    // Bounded work per frame: during the first layout as many steps as fit in about 9 ms, otherwise one.
    const started = performance.now();
    const budget = autoFit ? 9 : 0;
    do tick(graph); while (!settled() && performance.now() - started < budget);
    if (autoFit) fit(true);
    requestDraw();
  } else if (autoFit && !settledFit) {
    // The layout has settled: one exact fit of both axes, unless the user already panned or zoomed.
    settledFit = true;
    fit(false);
  }
  draw(graph, context);
}

type LabelBox = { centre: number; left: number; right: number; top: number; bottom: number };

/** The screen box of a label of `textWidth` pixels centred at `centre` with its top edge at `top`. */
function labelBox(textWidth: number, centre: number, top: number): LabelBox {
  const half = textWidth / 2 + 3;
  return { centre, left: centre - half, right: centre + half, top, bottom: top + 14 };
}

function labelsOverlap(a: LabelBox, b: LabelBox): boolean {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

function shortTitle(title: string): string {
  return title.length > 28 ? `${title.slice(0, 27)}…` : title;
}

function draw(model: Graph, ctx: CanvasRenderingContext2D): void {
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = palette.bg;
  ctx.fillRect(0, 0, ui.canvas.width, ui.canvas.height);
  if (ui.list.hidden === false) return;
  ctx.setTransform(ratio * view.k, 0, 0, ratio * view.k, ratio * view.x, ratio * view.y);
  const left = -view.x / view.k - 20;
  const top = -view.y / view.k - 20;
  const right = (width - view.x) / view.k + 20;
  const bottom = (height - view.y) / view.k + 20;
  const visible = (i: number) => model.x[i]! >= left && model.x[i]! <= right && model.y[i]! >= top && model.y[i]! <= bottom;
  const lit = (i: number) => !filtering || active[i] === 1;
  const near = selected >= 0 ? new Set(model.edgesOf[selected]!.flatMap((e) => [model.edgeA[e]!, model.edgeB[e]!])) : null;

  // Shared tags: faint dashed lines; explicit links: solid accent lines.
  for (const kind of showShared ? [sharedKind, linkKind] : [linkKind]) {
    ctx.beginPath();
    for (let e = 0; e < model.edgeA.length; e++) {
      if (model.edgeKind[e] !== kind) continue;
      const a = model.edgeA[e]!;
      const b = model.edgeB[e]!;
      if (!lit(a) || !lit(b) || (!visible(a) && !visible(b))) continue;
      ctx.moveTo(model.x[a]!, model.y[a]!);
      ctx.lineTo(model.x[b]!, model.y[b]!);
    }
    ctx.lineWidth = (kind === linkKind ? 1.6 : 1) / view.k;
    ctx.setLineDash(kind === linkKind ? [] : [3 / view.k, 4 / view.k]);
    ctx.strokeStyle = kind === linkKind ? palette.accent : palette.hint;
    ctx.globalAlpha = kind === linkKind ? (selected >= 0 ? 0.45 : 0.75) : (palette.light ? 0.35 : 0.22);
    ctx.stroke();
  }
  ctx.setLineDash([]);
  if (selected >= 0) {
    ctx.beginPath();
    for (const e of model.edgesOf[selected]!) {
      if (model.edgeKind[e] === sharedKind && !showShared) continue;
      ctx.moveTo(model.x[model.edgeA[e]!]!, model.y[model.edgeA[e]!]!);
      ctx.lineTo(model.x[model.edgeB[e]!]!, model.y[model.edgeB[e]!]!);
    }
    ctx.globalAlpha = 0.95;
    ctx.lineWidth = 2 / view.k;
    ctx.strokeStyle = palette.accent;
    ctx.stroke();
  }

  // Nodes, one path per colour; dimmed ones first.
  const groups = new Map<string, number[]>();
  const dimmed: number[] = [];
  for (let i = 0; i < model.n; i++) {
    if (!visible(i)) continue;
    if (!lit(i) || (near && !near.has(i) && i !== selected)) {
      dimmed.push(i);
      continue;
    }
    const color = model.color[i]!;
    const group = groups.get(color);
    if (group) group.push(i);
    else groups.set(color, [i]);
  }
  ctx.globalAlpha = filtering ? 0.12 : 0.35;
  ctx.fillStyle = palette.hint;
  ctx.beginPath();
  for (const i of dimmed) {
    ctx.moveTo(model.x[i]! + model.radius[i]!, model.y[i]!);
    ctx.arc(model.x[i]!, model.y[i]!, model.radius[i]!, 0, Math.PI * 2);
  }
  ctx.fill();
  ctx.globalAlpha = 1;
  for (const [color, nodes] of groups) {
    ctx.fillStyle = color;
    ctx.beginPath();
    for (const i of nodes) {
      ctx.moveTo(model.x[i]! + model.radius[i]!, model.y[i]!);
      ctx.arc(model.x[i]!, model.y[i]!, model.radius[i]!, 0, Math.PI * 2);
    }
    ctx.fill();
  }
  if (selected >= 0) {
    ctx.beginPath();
    ctx.arc(model.x[selected]!, model.y[selected]!, model.radius[selected]! + 4 / view.k, 0, Math.PI * 2);
    ctx.lineWidth = 2.5 / view.k;
    ctx.strokeStyle = palette.text;
    ctx.stroke();
  }

  // Labels in screen space, bounded per frame (at most ~90 forced and 400 candidates measured).
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.font = '11px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  ctx.globalAlpha = 0.92;
  ctx.fillStyle = palette.text;
  // Forced labels (the selected note, its neighbours, search matches) are always drawn; the rest greedily by size, skipping any
  // label whose box would overlap one already drawn. Zoomed in, more of them fit and so more are shown.
  const limit = view.k >= 1.6 ? 120 : view.k >= 0.9 ? 60 : view.k >= 0.55 ? 24 : 12;
  const labelled = new Set<number>();
  const boxes: LabelBox[] = [];
  const place = (i: number, force: boolean): void => {
    let label = shortTitle(model.notes[i]!.title);
    // Label coordinates are CSS px (the transform above applies the pixel ratio); keep the box inside the canvas with a margin.
    const margin = 4;
    const room = Math.max(0, width - margin * 2 - 6);
    let textWidth = ctx.measureText(label).width;
    while (textWidth > room && label.length > 1) {
      label = `${label.replace(/…$/, '').slice(0, -1)}…`;
      textWidth = ctx.measureText(label).width;
    }
    const wanted = model.x[i]! * view.k + view.x;
    const centre = Math.min(Math.max(wanted, margin + textWidth / 2 + 3), Math.max(margin + textWidth / 2 + 3, width - margin - textWidth / 2 - 3));
    const box = labelBox(textWidth, centre, (model.y[i]! + model.radius[i]!) * view.k + view.y + 3);
    if (!force && boxes.some((other) => labelsOverlap(box, other))) return;
    boxes.push(box);
    labelled.add(i);
    ctx.fillText(label, box.centre, box.top);
  };
  if (selected >= 0) {
    if (visible(selected)) place(selected, true);
    let forced = 0;
    for (const i of near ?? []) if (i !== selected && visible(i) && lit(i) && ++forced <= 45) place(i, true);
  }
  if (filtering && (query || tagFilter !== null)) {
    let forced = 0;
    for (let i = 0; i < model.n && forced < 45; i++) if (active[i] && !labelled.has(i) && visible(i)) { place(i, true); forced++; }
  }
  let attempts = 0;
  for (const i of model.byRadius) {
    if (labelled.size >= limit + 45 || ++attempts > 400) break;
    if (labelled.has(i) || !visible(i) || !lit(i) || (filtering && !active[i])) continue;
    place(i, false);
  }
  ctx.globalAlpha = 1;
}

// ---------- pointer input ----------

type Gesture =
  | { kind: 'none' }
  | { kind: 'press'; node: number; startX: number; startY: number; viewX: number; viewY: number; at: number; moved: boolean }
  | { kind: 'pinch'; distance: number; k: number; world: { x: number; y: number } };

const pointers = new Map<number, { x: number; y: number }>();
let gesture: Gesture = { kind: 'none' };

function local(event: PointerEvent | WheelEvent): { x: number; y: number } {
  const box = ui.canvas.getBoundingClientRect();
  return { x: event.clientX - box.left, y: event.clientY - box.top };
}

function hit(screenX: number, screenY: number): number {
  if (!graph) return -1;
  const world = toWorld(screenX, screenY);
  let best = -1;
  let bestDistance = Infinity;
  const slack = 10 / view.k;
  for (let i = 0; i < graph.n; i++) {
    const dx = graph.x[i]! - world.x;
    const dy = graph.y[i]! - world.y;
    const distance = Math.sqrt(dx * dx + dy * dy) - graph.radius[i]!;
    if (distance < slack && distance < bestDistance) {
      best = i;
      bestDistance = distance;
    }
  }
  return best;
}

function pinchState(): { distance: number; x: number; y: number } {
  const [first, second] = [...pointers.values()];
  if (!first || !second) return { distance: 1, x: 0, y: 0 };
  return { distance: Math.max(1, Math.hypot(first.x - second.x, first.y - second.y)), x: (first.x + second.x) / 2, y: (first.y + second.y) / 2 };
}

function release(): void {
  if (gesture.kind === 'press' && gesture.node >= 0 && graph) graph.fixed[gesture.node] = 0;
  if (alphaTarget) reheat(0);
}

ui.canvas.addEventListener('pointerdown', (event) => {
  if (!graph) return;
  ui.canvas.setPointerCapture(event.pointerId);
  const point = local(event);
  pointers.set(event.pointerId, point);
  if (pointers.size === 1) {
    gesture = { kind: 'press', node: hit(point.x, point.y), startX: point.x, startY: point.y, viewX: view.x, viewY: view.y,
      at: performance.now(), moved: false };
  } else if (pointers.size === 2) {
    release();
    const pinch = pinchState();
    gesture = { kind: 'pinch', distance: pinch.distance, k: view.k, world: toWorld(pinch.x, pinch.y) };
    autoFit = false;
  }
});

ui.canvas.addEventListener('pointermove', (event) => {
  if (!pointers.has(event.pointerId) || !graph) return;
  const point = local(event);
  pointers.set(event.pointerId, point);
  if (gesture.kind === 'pinch') {
    const pinch = pinchState();
    view.k = Math.max(0.1, Math.min(6, gesture.k * pinch.distance / gesture.distance));
    view.x = pinch.x - gesture.world.x * view.k;
    view.y = pinch.y - gesture.world.y * view.k;
    requestDraw();
    return;
  }
  if (gesture.kind !== 'press') return;
  const dx = point.x - gesture.startX;
  const dy = point.y - gesture.startY;
  if (!gesture.moved && Math.hypot(dx, dy) < 6) return;
  gesture.moved = true;
  autoFit = false;
  if (gesture.node >= 0) {
    const world = toWorld(point.x, point.y);
    graph.fixed[gesture.node] = 1;
    graph.fx[gesture.node] = graph.x[gesture.node] = world.x;
    graph.fy[gesture.node] = graph.y[gesture.node] = world.y;
    reheat(0.25);
  } else {
    view.x = gesture.viewX + dx;
    view.y = gesture.viewY + dy;
  }
  requestDraw();
});

function pointerEnd(event: PointerEvent): void {
  if (!pointers.delete(event.pointerId)) return;
  if (gesture.kind === 'press') {
    const tap = !gesture.moved && event.type === 'pointerup' && performance.now() - gesture.at < 600;
    const node = gesture.node;
    release();
    gesture = { kind: 'none' };
    if (tap) {
      if (node >= 0) openSheet(node);
      else closeSheet();
    }
    return;
  }
  if (gesture.kind === 'pinch') {
    const [rest] = [...pointers.values()];
    gesture = rest ? { kind: 'press', node: -1, startX: rest.x, startY: rest.y, viewX: view.x, viewY: view.y, at: 0, moved: true }
      : { kind: 'none' };
  }
}

ui.canvas.addEventListener('pointerup', pointerEnd);
ui.canvas.addEventListener('pointercancel', pointerEnd);
ui.canvas.addEventListener('wheel', (event) => {
  event.preventDefault();
  const point = local(event);
  autoFit = false;
  zoomAt(point.x, point.y, view.k * Math.exp(-event.deltaY * 0.0015));
  requestDraw();
}, { passive: false });

// ---------- note sheet ----------

const bodies = new Map<string, string>();
let sheetRequest = 0;

function day(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString(copy.locale, { day: 'numeric', month: 'short', year: 'numeric' });
}

function dot(color: string): HTMLSpanElement {
  const mark = make('span', 'dot');
  mark.style.background = color;
  return mark;
}

/** Moves the view so note `i` is in the strip the open sheet leaves visible. */
function reveal(i: number, zoom: boolean): void {
  if (!graph || !ui.list.hidden) return;
  autoFit = false;
  if (zoom) view.k = Math.max(view.k, 1.1);
  const sx = graph.x[i]! * view.k + view.x;
  const sy = graph.y[i]! * view.k + view.y;
  if (zoom || sx < 24 || sx > width - 24) view.x = width / 2 - graph.x[i]! * view.k;
  if (zoom || sy < 24 || sy > height * 0.34) view.y = height * 0.18 - graph.y[i]! * view.k;
}

function focusNode(i: number): void {
  reveal(i, true);
  openSheet(i);
}

function related(i: number): { node: number; mark: string }[] {
  if (!graph) return [];
  const found: { node: number; mark: string; order: number }[] = [];
  for (const e of graph.edgesOf[i]!) {
    const other = graph.edgeA[e] === i ? graph.edgeB[e]! : graph.edgeA[e]!;
    found.push(graph.edgeKind[e] === linkKind ? { node: other, mark: '↔', order: 0 } : { node: other, mark: '#', order: 1 });
  }
  return found.sort((first, second) => first.order - second.order || first.node - second.node).slice(0, 12);
}

function openSheet(i: number): void {
  if (!graph) return;
  const note = graph.notes[i]!;
  selected = i;
  const request = ++sheetRequest;
  ui.sheetTitle.textContent = note.title;

  ui.sheetMeta.replaceChildren(dot(colorOf(note)), make('span', '', note.folder ? folderName.get(note.folder) ?? note.folder : copy.unfiled),
    make('span', '', `· ${day(note.receivedAt)}${note.photo ? ` · ${copy.photo}` : ''}`));

  ui.sheetTags.replaceChildren(...note.tags.map((tag) => {
    const chip = make('button', 'chip', `#${tagName.get(tag) ?? tag}`);
    chip.type = 'button';
    chip.addEventListener('click', () => {
      tagFilter = tag;
      closeSheet();
      applyFilters();
    });
    return chip;
  }));

  const cached = bodies.get(note.id);
  ui.sheetBody.textContent = cached ?? note.snippet;
  ui.sheetStatus.textContent = cached === undefined ? copy.bodyLoading : '';

  const links = related(i);
  ui.sheetLinksTitle.textContent = links.length ? copy.related : '';
  ui.sheetLinks.replaceChildren(...links.map(({ node, mark }) => {
    const row = make('button', 'link-row');
    row.type = 'button';
    row.append(make('span', 'link-kind', mark), make('span', 'link-title', graph!.notes[node]!.title));
    row.addEventListener('click', () => focusNode(node));
    return row;
  }));

  ui.sheet.hidden = false;
  ui.sheet.scrollTop = 0;
  reveal(i, false);
  webApp?.BackButton?.show();
  requestDraw();

  if (cached !== undefined) return;
  void api<{ id?: unknown; body?: unknown }>('/app/brain/api/note', { id: note.id }).then((result) => {
    if (request !== sheetRequest) return;
    if (result.ok && typeof result.data.body === 'string') {
      const body = result.data.body.slice(0, 20_000);
      if (bodies.size >= 60) bodies.delete(bodies.keys().next().value!);
      bodies.set(note.id, body);
      ui.sheetBody.textContent = body;
      ui.sheetStatus.textContent = '';
    } else {
      ui.sheetStatus.textContent = !result.ok && result.kind === 'missing' ? copy.bodyMissing : copy.bodyFailed;
    }
  });
}

function closeSheet(): void {
  sheetRequest++;
  if (ui.sheet.hidden && selected < 0) return;
  ui.sheet.hidden = true;
  selected = -1;
  webApp?.BackButton?.hide();
  requestDraw();
}

ui.sheetClose.addEventListener('click', closeSheet);
webApp?.BackButton?.onClick(closeSheet);
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && (!ui.sheet.hidden || selected >= 0)) closeSheet();
});

// ---------- top bar, legend and list ----------

function chip(key: string, label: string, count: number | undefined, color: string | undefined, onTap: () => void): HTMLButtonElement {
  const button = make('button', 'chip');
  button.type = 'button';
  button.dataset.key = key;
  if (color) button.append(dot(color));
  button.append(make('span', 'chip-name', label));
  if (count !== undefined) button.append(make('span', 'chip-count', String(count)));
  button.addEventListener('click', onTap);
  return button;
}

function renderChips(data: Snapshot): void {
  const folders = [
    chip('all', copy.all, undefined, undefined, () => {
      folderFilter = null;
      tagFilter = null;
      applyFilters();
    }),
    ...data.folders.slice(0, 40).map((folder) => chip(`f:${folder.key}`, folder.name, folder.count, folderColor.get(folder.key), () => {
      folderFilter = folderFilter === folder.key ? null : folder.key;
      applyFilters();
    })),
    ...(data.unfiled && data.folders.length ? [chip('f:', copy.unfiled, data.unfiled, palette.hint, () => {
      folderFilter = folderFilter === '' ? null : '';
      applyFilters();
    })] : []),
  ];
  ui.folderChips.replaceChildren(...folders);
  ui.tagChips.replaceChildren(...data.tags.slice(0, 40).map((tag) => chip(`t:${tag.key}`, `#${tag.name}`, tag.count, undefined, () => {
    tagFilter = tagFilter === tag.key ? null : tag.key;
    applyFilters();
  })));
}

function renderLegend(data: Snapshot): void {
  const items = data.folders.slice(0, 8).map((folder) => [folder.name, folderColor.get(folder.key) ?? palette.hint] as const);
  if (data.unfiled && data.folders.length) items.push([copy.unfiled, palette.hint]);
  ui.legend.replaceChildren(...items.map(([name, color]) => {
    const item = make('span', 'legend-item');
    item.append(dot(color), make('span', 'legend-name', name));
    return item;
  }));
}

function renderList(): void {
  if (!graph || !snapshot) return;
  const groups = new Map<string, number[]>();
  for (const folder of snapshot.folders) groups.set(folder.key, []);
  groups.set('', []);
  graph.notes.forEach((note, position) => {
    if (filtering && !active[position]) return;
    const key = note.folder ?? '';
    const group = groups.get(key);
    if (group) group.push(position);
    else groups.set(key, [position]);
  });
  const sections: HTMLElement[] = [];
  for (const [key, members] of groups) {
    if (!members.length) continue;
    const details = make('details', 'folder');
    details.open = filtering || groups.size <= 4;
    const summary = make('summary');
    summary.append(dot(key ? folderColor.get(key) ?? palette.hint : palette.hint),
      make('span', 'folder-name', key ? folderName.get(key) ?? key : copy.unfiled), make('span', 'folder-count', String(members.length)));
    details.append(summary);
    for (const position of members) {
      const note = graph.notes[position]!;
      const row = make('button', 'note-row');
      row.type = 'button';
      row.append(make('span', 'note-title', note.title), make('span', 'note-date', day(note.receivedAt)));
      row.addEventListener('click', () => openSheet(position));
      details.append(row);
    }
    sections.push(details);
  }
  ui.list.replaceChildren(...(sections.length ? sections : [make('p', 'list-empty', copy.nothing)]));
}

function showTab(list: boolean): void {
  closeSheet();
  ui.list.hidden = !list;
  ui.overlay.hidden = list;
  ui.tabGraph.classList.toggle('is-active', !list);
  ui.tabList.classList.toggle('is-active', list);
  ui.tabGraph.setAttribute('aria-selected', String(!list));
  ui.tabList.setAttribute('aria-selected', String(list));
  if (list) renderList();
  requestDraw();
}

ui.tabGraph.addEventListener('click', () => showTab(false));
ui.tabList.addEventListener('click', () => showTab(true));
ui.sharedToggle.addEventListener('change', () => {
  showShared = ui.sharedToggle.checked;
  requestDraw();
});

let searchTimer = 0;
ui.search.addEventListener('input', () => {
  window.clearTimeout(searchTimer);
  searchTimer = window.setTimeout(() => {
    query = normalize(ui.search.value.slice(0, 80));
    applyFilters();
  }, 120);
});
ui.search.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') ui.search.blur();
});

// ---------- loading ----------

function showState(message: string, options: { spinner?: boolean; retry?: boolean } = {}): void {
  ui.state.hidden = false;
  ui.spinner.hidden = !options.spinner;
  ui.retry.hidden = !options.retry;
  ui.stateText.textContent = message;
}

async function load(): Promise<void> {
  showState(copy.loading, { spinner: true });
  const result = await api<unknown>('/app/brain/api/snapshot', {});
  if (!result.ok) {
    if (result.kind === 'auth') showState(copy.auth);
    else showState(copy.network, { retry: true });
    return;
  }
  const data = readSnapshot(result.data);
  if (!data) {
    showState(copy.network, { retry: true });
    return;
  }
  if (!data.notes.length) {
    showState(copy.empty);
    return;
  }
  snapshot = data;
  folderColor.clear();
  folderName.clear();
  tagName.clear();
  data.folders.forEach((folder, position) => {
    folderColor.set(folder.key, folderColors[position % folderColors.length]!);
    folderName.set(folder.key, folder.name);
  });
  for (const tag of data.tags) tagName.set(tag.key, tag.name);
  graph = buildGraph(data);
  alpha = 1;
  ticks = 0;
  autoFit = true;
  settledFit = false;
  renderChips(data);
  renderLegend(data);
  ui.notice.hidden = !data.truncated;
  ui.notice.textContent = data.truncated ? copy.truncated(data.notes.length) : '';
  applyFilters();
  ui.state.hidden = true;
  resize();
}

ui.retry.addEventListener('click', () => void load());
new ResizeObserver(() => resize()).observe(ui.stage);

applyTheme();
webApp?.onEvent?.('themeChanged', applyTheme);
webApp?.ready?.();
webApp?.expand?.();
if (webApp?.isVersionAtLeast?.('7.7')) webApp.disableVerticalSwipes?.();
void load();
