import { lstat, mkdtemp, open, readFile, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs, parseEnv } from 'node:util';
import { parseWorkspaceSettings, telegramWorkspaces } from './config.js';
import { compactId, notionId } from './notion-api.js';
import { provisionNotionWorkspace } from './provision-notion.js';

const mappingKey = 'TELEGRAM_WORKSPACES_JSON';
const senderPattern = /^[1-9]\d{0,19}$/u;
const oauthVariables = ['NOTION_OAUTH_CLIENT_ID', 'NOTION_OAUTH_CLIENT_SECRET', 'NOTION_OAUTH_REDIRECT_URI'];
type Options = { sender: string; timezone: string; apply?: boolean };
type Dependencies = {
  env?: NodeJS.ProcessEnv;
  filename?: string;
  provision?: typeof provisionNotionWorkspace;
  request?: typeof fetch;
};
type WorkspaceSettings = ReturnType<typeof parseWorkspaceSettings>;
type BindingResult = 'checked' | 'saved' | 'unchanged';

class SandboxBindError extends Error {}

function readDotenv(contents: string) {
  const assignments = new Map<string, { index: number; prefix: string; value: string; suffix: string }>();
  const known = new Set<string>();
  const lines = contents.split(/(\r\n|\n)/u);
  for (let index = 0; index < lines.length; index += 2) {
    const line = lines[index] ?? '';
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    const match = /^(?<prefix>[\t \uFEFF]*(?:export[\t ]+)?(?<key>[A-Za-z_][A-Za-z0-9_]*)[\t ]*=[\t ]*)(?<value>.*)$/u.exec(line);
    const groups = match?.groups;
    if (!groups?.prefix || !groups.key || groups.value === undefined) {
      throw new SandboxBindError('The .env file contains an invalid or multiline assignment. Resolve it before binding.');
    }
    const { key, prefix, value: raw } = groups;
    if (known.has(key.toUpperCase())) throw new SandboxBindError('The .env file contains duplicate variable names. Resolve them before binding.');
    known.add(key.toUpperCase());
    if (key.toUpperCase() === mappingKey && key !== mappingKey) {
      throw new SandboxBindError('Use the exact TELEGRAM_WORKSPACES_JSON variable name in .env.');
    }
    const start = raw[0];
    const quoted = /^(['"`]).*?\1(?<suffix>[\t ]*(?:#.*)?)$/u.exec(raw);
    if ((start === '"' || start === "'" || start === '`') && !quoted) {
      throw new SandboxBindError('The .env file contains a multiline quoted value. Resolve it before binding.');
    }
    const value = parseEnv(line)[key];
    if (value === undefined) throw new SandboxBindError('The .env file has an unreadable assignment.');
    const suffix = quoted?.groups?.suffix ?? /[\t ]*(?:#.*)$/u.exec(raw)?.[0] ?? '';
    assignments.set(key, { index, prefix, value, suffix });
  }
  const values = parseEnv(contents);
  if (Object.keys(values).length !== assignments.size || [...assignments].some(([key, assignment]) => values[key] !== assignment.value)) {
    throw new SandboxBindError('The .env file cannot be safely updated line by line.');
  }
  return { values, lines, assignments };
}

async function readLocalFile(filename: string): Promise<string | null> {
  const entry = await lstat(filename).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!entry) return null;
  if (!entry.isFile()) throw new SandboxBindError('A regular .env file is required for the sandbox binding.');
  const bytes = await readFile(filename);
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
}

function serializedMapping(map: ReturnType<typeof telegramWorkspaces>): string {
  return JSON.stringify([...map].sort(([left], [right]) => left.localeCompare(right)));
}

function updateDotenv(contents: string, parsed: ReturnType<typeof readDotenv>, sender: string, workspace: WorkspaceSettings): string {
  const original = JSON.parse(parsed.values[mappingKey] ?? '{}') as Record<string, unknown>;
  const next = JSON.stringify({ ...original, [sender]: workspace }).replaceAll("'", '\\u0027');
  telegramWorkspaces(next);

  const assignment = parsed.assignments.get(mappingKey);
  const eol = contents.includes('\r\n') ? '\r\n' : '\n';
  let result: string;
  if (assignment) {
    parsed.lines[assignment.index] = `${assignment.prefix}'${next}'${assignment.suffix}`;
    result = parsed.lines.join('');
  } else {
    result = `${contents}${contents && !contents.endsWith('\n') ? eol : ''}${mappingKey}='${next}'${eol}`;
  }
  const decoded = readDotenv(result).values;
  if (decoded[mappingKey] !== next || Object.keys(parsed.values).some((key) => key !== mappingKey && decoded[key] !== parsed.values[key])) {
    throw new SandboxBindError('The updated .env file did not round-trip safely.');
  }
  return result;
}

async function atomicReplace(filename: string, expected: string | null, contents: string): Promise<void> {
  const stage = await mkdtemp(join(dirname(filename), 'node_modules', '.brain-sandbox-bind-'));
  const temporary = join(stage, '.env');
  try {
    await writeFile(temporary, contents, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    if (await readLocalFile(filename) !== expected) throw new SandboxBindError('The .env file changed during setup. Rerun after reviewing its current settings.');
    await rename(temporary, filename);
  } finally {
    await unlink(temporary).catch(() => undefined);
    await rmdir(stage).catch(() => undefined);
  }
}

export async function bindTelegramSandbox(options: Options, deps: Dependencies = {}): Promise<BindingResult> {
  const timezone = options.timezone.trim();
  if (!senderPattern.test(options.sender) || !timezone) throw new SandboxBindError('Supply a numeric Telegram sender and a timezone.');
  try {
    new Intl.DateTimeFormat('en', { timeZone: timezone });
  } catch {
    throw new SandboxBindError('Supply a valid timezone such as Asia/Almaty.');
  }

  const filename = deps.filename ?? resolve('.env');
  const lockPath = join(dirname(filename), 'node_modules', '.brain-sandbox-bind.lock');
  const lock = options.apply ? await open(lockPath, 'wx').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'EEXIST') throw new SandboxBindError('A sandbox bind lock is present. Check whether another setup command is running.');
    throw error;
  }) : null;

  try {
    const current = await readLocalFile(filename);
    const parsed = readDotenv(current ?? '');
    const env = deps.env ?? process.env;
    const setting = (key: string) => (env[key] ?? parsed.values[key])?.trim() ?? '';
    const accountId = setting('TELEGRAM_ACCOUNT_ID');
    if (!accountId) throw new SandboxBindError('Set TELEGRAM_ACCOUNT_ID for this bot in the local environment.');
    if (parsed.values.TELEGRAM_ACCOUNT_ID?.trim() && parsed.values.TELEGRAM_ACCOUNT_ID.trim() !== accountId) {
      throw new SandboxBindError('TELEGRAM_ACCOUNT_ID in the shell differs from .env. Select the intended bot account first.');
    }
    const token = setting('NOTION_TOKEN');
    if (!token || /\s/u.test(token)) throw new SandboxBindError('Set a valid NOTION_TOKEN in the local environment.');
    const rootPageId = setting('NOTION_PARENT_PAGE_ID');
    if (!notionId.safeParse(rootPageId).success) throw new SandboxBindError('Set NOTION_PARENT_PAGE_ID to an authorized Notion page ID.');
    if (options.apply && oauthVariables.some((key) => env[key]?.trim() || parsed.values[key]?.trim())) {
      throw new SandboxBindError('Use a manual-only sandbox for this bind. The OAuth route tracks source ownership in PostgreSQL.');
    }

    const mappings = telegramWorkspaces(parsed.values[mappingKey] ?? '{}');
    if (env[mappingKey] !== undefined && serializedMapping(telegramWorkspaces(env[mappingKey])) !== serializedMapping(mappings)) {
      throw new SandboxBindError('TELEGRAM_WORKSPACES_JSON in the shell differs from .env. Use the local file as the only mapping source.');
    }
    const existing = mappings.get(options.sender);
    if (existing && (existing.token !== token || existing.timezone !== timezone)) {
      throw new SandboxBindError('This sender already has a different manual binding. Review it before replacing it.');
    }
    const reserved = new Set([...mappings].flatMap(([sender, workspace]) => sender === options.sender ? []
      : Object.values(workspace.dataSourceIds).filter((id): id is string => Boolean(id)).map(compactId)));
    const request = deps.request ?? globalThis.fetch;
    let overlap = false;
    const protectReservedSources: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const source = /^\/v1\/data_sources\/([0-9a-f-]+)$/iu.exec(url.pathname)?.[1];
      if (url.origin === 'https://api.notion.com' && source && reserved.has(compactId(source))) {
        overlap = true;
        throw new SandboxBindError('A Notion data source is already bound to another Telegram sender.');
      }
      return request(input, init);
    };

    let ids: Awaited<ReturnType<typeof provisionNotionWorkspace>>;
    try {
      ids = await (deps.provision ?? provisionNotionWorkspace)({ token, rootPageId, includePeople: true, checkOnly: !options.apply || Boolean(existing) }, protectReservedSources);
    } catch {
      throw new SandboxBindError(overlap ? 'A Notion data source is already bound to another Telegram sender.'
        : 'Could not verify the four Notion data sources. Check page access and the sandbox schema.');
    }
    const workspace = parseWorkspaceSettings({ token, timezone, dataSourceIds: ids });
    if (!workspace.dataSourceIds.person) throw new SandboxBindError('The verified sandbox must include a People data source.');
    if (Object.values(workspace.dataSourceIds).some((id) => id && reserved.has(compactId(id)))) {
      throw new SandboxBindError('A Notion data source is already bound to another Telegram sender.');
    }
    if (existing && JSON.stringify(existing.dataSourceIds) !== JSON.stringify(workspace.dataSourceIds)) {
      throw new SandboxBindError('This sender already has a different manual binding. Review it before replacing it.');
    }
    if (!options.apply) return 'checked';
    if (existing) return 'unchanged';
    await atomicReplace(filename, current, updateDotenv(current ?? '', parsed, options.sender, workspace));
    return 'saved';
  } finally {
    if (lock) {
      await lock.close();
      await unlink(lockPath);
    }
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const { values } = parseArgs({ args: process.argv.slice(2), options: {
      sender: { type: 'string' }, timezone: { type: 'string' }, apply: { type: 'boolean' },
    } });
    const result = await bindTelegramSandbox({ sender: values.sender ?? '', timezone: values.timezone ?? '', apply: values.apply });
    console.log(result === 'saved' ? 'Telegram sandbox binding saved. Restart the worker and reminder scheduler to load it.'
      : result === 'unchanged' ? 'Existing Telegram sandbox binding verified.' : 'Telegram sandbox verified in read-only mode. Use --apply to save the binding.');
  } catch (error) {
    console.error(error instanceof SandboxBindError ? error.message :
      'Could not bind the Telegram sandbox. Check the command arguments, local configuration and .env file access.');
    process.exitCode = 1;
  }
}
