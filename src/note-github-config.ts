import { createPrivateKey, type KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { gitHubNotesDestinationSchema, type GitHubNotesDestination } from './note-github-api.js';

const mapping = z.record(z.string().regex(/^[1-9]\d{0,19}$/u), gitHubNotesDestinationSchema.extend({
  accountId: z.string().trim().min(1).max(128),
}));

export interface GitHubNotePublishing {
  appId: string;
  privateKey: KeyObject;
  destination(accountId: string, senderId: string): GitHubNotesDestination | null;
}

export function configuredGitHubNotePublishing(env: NodeJS.ProcessEnv = process.env): GitHubNotePublishing | null {
  try {
    const entries = Object.entries(mapping.parse(JSON.parse(env.TELEGRAM_GITHUB_NOTE_REPOS_JSON?.trim() || '{}')));
    if (!entries.length) return null;
    const ids = new Set<number>();
    const names = new Set<string>();
    const bindings = new Map<string, GitHubNotesDestination>();
    for (const [senderId, { accountId, ...destination }] of entries) {
      const name = `${destination.owner}/${destination.repo}`.toLowerCase();
      if (ids.has(destination.repositoryId) || names.has(name)) throw new Error('Duplicate repository');
      ids.add(destination.repositoryId);
      names.add(name);
      bindings.set(JSON.stringify([accountId, senderId]), Object.freeze(destination));
    }
    const appId = env.GITHUB_NOTES_APP_ID?.trim() ?? '';
    const keyPath = env.GITHUB_NOTES_PRIVATE_KEY_PATH?.trim();
    if (!/^[1-9]\d{0,19}$/u.test(appId) || !keyPath) throw new Error('Missing GitHub App credentials');
    const privateKey = createPrivateKey(readFileSync(keyPath));
    if (privateKey.asymmetricKeyType !== 'rsa' || (privateKey.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) {
      throw new Error('Invalid GitHub App key');
    }
    return { appId, privateKey, destination: (accountId, senderId) => bindings.get(JSON.stringify([accountId, senderId])) ?? null };
  } catch {
    throw new Error('GitHub note publishing needs a valid app key and distinct private repository bindings.');
  }
}
