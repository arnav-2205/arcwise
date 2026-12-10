/**
 * GitHub helpers for signed-in users (moved from the legacy server/auth.ts).
 *
 * OAuth access tokens: the AuthStore contract has no token column, so a token received at sign-in is kept in this
 * process's memory only (never written to disk or the database) and is lost on restart. Without a token, public
 * repositories are listed through the unauthenticated API by the account's numeric id.
 */
import type { UserRecord } from '../contracts/auth';
import { AppError } from '../http/errors';

export interface RepoSummary {
  fullName: string;
  description: string | null;
  language: string | null;
  updatedAt: string;
  defaultBranch: string;
  private: boolean;
}

export class GithubTokenCache {
  private readonly tokens = new Map<string, string>();
  set(userId: string, token: string): void {
    this.tokens.set(userId, token);
    if (this.tokens.size > 10_000) this.tokens.delete(this.tokens.keys().next().value as string);
  }
  get(userId: string): string | null {
    return this.tokens.get(userId) ?? null;
  }
}

const HEADERS = { accept: 'application/vnd.github+json', 'user-agent': 'arcwise' } as const;

/** Public repositories of the signed-in GitHub user, newest first. Email accounts have none. */
export async function listUserRepos(user: UserRecord, token: string | null, doFetch: typeof fetch = fetch): Promise<RepoSummary[]> {
  if (!user.githubId || !/^\d+$/.test(user.githubId)) return [];
  let url: string;
  if (token) {
    url = 'https://api.github.com/user/repos?per_page=50&sort=updated&visibility=public&affiliation=owner,collaborator,organization_member';
  } else {
    const who = await doFetch(`https://api.github.com/user/${user.githubId}`, { signal: AbortSignal.timeout(15_000), headers: HEADERS });
    if (!who.ok) throw new AppError('UPSTREAM_FAILED', `GitHub answered ${who.status} when looking up the account.`);
    const login = ((await who.json()) as { login?: unknown }).login;
    if (typeof login !== 'string') return [];
    url = `https://api.github.com/users/${encodeURIComponent(login)}/repos?per_page=50&sort=updated`;
  }
  const res = await doFetch(url, {
    signal: AbortSignal.timeout(15_000),
    headers: { ...HEADERS, ...(token ? { authorization: `Bearer ${token}` } : {}) },
  });
  if (!res.ok) throw new AppError('UPSTREAM_FAILED', `GitHub answered ${res.status} when listing repositories.`);
  const list = (await res.json()) as {
    full_name: string;
    description: string | null;
    language: string | null;
    pushed_at: string;
    default_branch: string;
    private: boolean;
  }[];
  return list
    .filter(r => !r.private)
    .map(r => ({
      fullName: r.full_name,
      description: r.description,
      language: r.language,
      updatedAt: r.pushed_at,
      defaultBranch: r.default_branch,
      private: r.private,
    }));
}
