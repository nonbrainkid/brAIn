import { telegramWorkspaces } from './config.js';
import { NotionNotePublisher, NotionPublicationError } from './note-notion-api.js';
import { createNotionWorkspace } from './notion-mcp.js';
import type { NotionOnboarding } from './notion-oauth.js';
import type { TelegramIdentity } from './telegram-profiles.js';
import type { DataSourceIds } from './agent-contracts.js';

export type TelegramWorkspaceSettings = NonNullable<ReturnType<ReturnType<typeof telegramWorkspaces>['get']>>;
type Workspace = Awaited<ReturnType<typeof createNotionWorkspace>>;
export type NotionRequestWrapper = (request: typeof fetch, beforeDispatch?: () => Promise<void>) => typeof fetch;
export const workspaceKey = (ids: DataSourceIds) => JSON.stringify([ids.meeting, ids.task, ids.note, ids.person ?? null]);

const guardedRequest: NotionRequestWrapper = (request, beforeDispatch) => async (input, init) => {
  await beforeDispatch?.();
  return request(input, init);
};

export class TelegramNotion {
  private readonly open = new Map<string, { token: string; binding: string; workspace: Workspace }>();

  constructor(readonly manual = telegramWorkspaces(), private readonly onboarding?: NotionOnboarding | null,
    private readonly wrapRequest: NotionRequestWrapper = guardedRequest) {}

  async settings(identity: TelegramIdentity): Promise<TelegramWorkspaceSettings | null> {
    const manual = this.manual.get(identity.senderId);
    if (manual) return manual;
    const linked = await this.onboarding?.get(identity);
    if (!linked) return null;
    return { token: linked.token, dataSourceIds: linked.dataSourceIds, timezone: 'Asia/Almaty' };
  }

  async notePublisher(identity: TelegramIdentity, beforeDispatch: () => Promise<void>) {
    const manual = this.manual.get(identity.senderId);
    const onboarding = manual ? undefined : this.onboarding;
    const linked = await onboarding?.getForPublication(identity);
    const settings = manual ?? linked;
    if (!settings) return null;

    const binding = workspaceKey(settings.dataSourceIds);
    const checkBinding = async () => {
      await beforeDispatch();
      if (manual) {
        if (this.manual.get(identity.senderId) !== manual) throw new NotionPublicationError('definite');
      } else {
        const current = await onboarding?.getForPublication(identity);
        if (!current || current.generation !== linked?.generation || workspaceKey(current.dataSourceIds) !== binding) {
          throw new NotionPublicationError('definite');
        }
      }
    };
    const request = this.wrapRequest(fetch, checkBinding);
    let token = settings.token;
    const authenticatedRequest: typeof fetch = async (input, init) => {
      if (!onboarding || !linked) return request(input, init);
      const usedToken = token;
      const headers = new Headers(init?.headers);
      headers.set('authorization', `Bearer ${usedToken}`);
      const response = await request(input, { ...init, headers });
      if (response.status !== 401) return response;
      await checkBinding();
      const refreshed = await onboarding.refresh(identity, usedToken, linked.generation).catch(() => null);
      if (!refreshed || workspaceKey(refreshed.dataSourceIds) !== binding) return response;
      token = refreshed.token;
      headers.set('authorization', `Bearer ${token}`);
      await response.body?.cancel().catch(() => undefined);
      return request(input, { ...init, headers, signal: AbortSignal.timeout(7_000) });
    };

    const sourceId = settings.dataSourceIds.note;
    return { sourceId, publisher: new NotionNotePublisher({ token, sourceId }, authenticatedRequest) };
  }

  manualSources(): string[] {
    return [...this.manual.values()].flatMap((value) => Object.values(value.dataSourceIds).filter((id): id is string => Boolean(id)));
  }

  async workspace(identity: TelegramIdentity, settings: TelegramWorkspaceSettings, beforeDispatch?: () => Promise<void>): Promise<Workspace> {
    const sessionKey = JSON.stringify([identity.accountId, identity.senderId]);
    const binding = workspaceKey(settings.dataSourceIds);
    const current = beforeDispatch ? undefined : this.open.get(sessionKey);
    if (current?.token === settings.token && current.binding === binding) return current.workspace;
    if (current) await this.drop(identity);

    let token = settings.token;
    const onboarding = this.manual.has(identity.senderId) ? undefined : this.onboarding;
    const request = this.wrapRequest(fetch, beforeDispatch);
    const authenticatedRequest: typeof fetch = async (input, init) => {
      if (!onboarding) return request(input, init);
      const usedToken = token;
      const headers = new Headers(init?.headers);
      headers.set('authorization', `Bearer ${usedToken}`);
      const response = await request(input, { ...init, headers });
      if (response.status !== 401) return response;
      const refreshed = await onboarding.refresh(identity, usedToken).catch(() => null);
      if (!refreshed || workspaceKey(refreshed.dataSourceIds) !== binding) return response;
      token = refreshed.token;
      const cached = beforeDispatch ? undefined : this.open.get(sessionKey);
      if (cached?.binding === binding) cached.token = token;
      headers.set('authorization', `Bearer ${token}`);
      await response.body?.cancel().catch(() => undefined);
      return request(input, { ...init, headers, signal: AbortSignal.timeout(7_000) });
    };
    const workspace = await createNotionWorkspace(settings, authenticatedRequest);
    if (!beforeDispatch) this.open.set(sessionKey, { token, binding, workspace });
    return workspace;
  }

  async drop(identity: TelegramIdentity): Promise<void> {
    const sessionKey = JSON.stringify([identity.accountId, identity.senderId]);
    const current = this.open.get(sessionKey);
    this.open.delete(sessionKey);
    await current?.workspace.close().catch(() => undefined);
  }

  async close(): Promise<void> {
    const workspaces = [...this.open.values()];
    this.open.clear();
    await Promise.allSettled(workspaces.map(({ workspace }) => workspace.close()));
  }
}
