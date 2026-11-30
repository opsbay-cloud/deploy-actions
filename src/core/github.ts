// Pull request comments through the GitHub REST API with the job's own token.
import { record, str } from './api.ts';
import { VERSION } from './version.ts';

export interface CommentTarget {
  apiUrl: string;
  token: string;
  repository: string;
  issueNumber: number;
  /** Hidden HTML comment that identifies our comment, so re-runs update instead of adding. */
  marker: string;
  body: string;
}

const MAX_PAGES = 10;

function nextLink(header: string | null): string | null {
  if (!header) return null;
  for (const part of header.split(',')) {
    const match = /<([^>]+)>;\s*rel="next"/.exec(part.trim());
    if (match) return match[1]!;
  }
  return null;
}

export async function upsertPullRequestComment(target: CommentTarget, fetcher: typeof fetch): Promise<'created' | 'updated'> {
  const api = new URL(target.apiUrl);
  if (api.protocol !== 'https:' || api.username || api.password || api.search || api.hash) {
    throw new Error('Expected an HTTPS GitHub API URL without credentials, query, or fragment');
  }
  const headers: Record<string, string> = {
    Authorization: `Bearer ${target.token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': `deploy-actions/${VERSION}`,
  };
  const call = async (method: 'POST' | 'PATCH', url: string): Promise<boolean> => {
    const init: RequestInit = {
      method, headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: target.body }), redirect: 'manual', signal: AbortSignal.timeout(30_000),
    };
    const response = await fetcher(url, init);
    await response.body?.cancel();
    if (method === 'PATCH' && (response.status === 403 || response.status === 404)) return false;
    if (!response.ok) throw new Error(`GitHub API HTTP ${response.status} for ${method} ${new URL(url).pathname}`);
    return true;
  };
  const base = `${api.href.replace(/\/+$/, '')}/repos/${target.repository}`;
  let author: number | 'actions-bot' | null | undefined;
  let url: string | null = `${base}/issues/${target.issueNumber}/comments?per_page=100`;
  for (let page = 0; url !== null && page < MAX_PAGES; page++) {
    const response = await fetcher(url, { method: 'GET', headers, redirect: 'manual', signal: AbortSignal.timeout(30_000) });
    if (response.status < 200 || response.status >= 300) throw new Error(`GitHub API HTTP ${response.status} for GET ${new URL(url).pathname}`);
    const comments: unknown = await response.json().catch(() => null);
    if (!Array.isArray(comments)) throw new Error('GitHub API returned an unexpected comment list');
    const marked = comments.filter((comment) => record(comment) && str(comment.body).includes(target.marker));
    if (marked.length && author === undefined) {
      const response = await fetcher(`${api.href.replace(/\/+$/, '')}/user`, {
        headers, redirect: 'manual', signal: AbortSignal.timeout(30_000),
      });
      if (response.ok) {
        const user: unknown = await response.json().catch(() => null);
        author = record(user) && typeof user.id === 'number' ? user.id : null;
      } else {
        await response.body?.cancel();
        author = response.status === 403 ? 'actions-bot' : null;
      }
    }
    const existing = marked.find((comment) => {
      if (!record(comment) || !record(comment.user) || !/^[1-9][0-9]*$/.test(str(comment.id))) return false;
      if (typeof author === 'number') return comment.user.id === author;
      return author === 'actions-bot' && comment.user.type === 'Bot' && comment.user.login === 'github-actions[bot]';
    });
    if (record(existing) && await call('PATCH', `${base}/issues/comments/${existing.id}`)) return 'updated';
    const next = nextLink(response.headers.get('link'));
    if (next === null) break;
    const pageUrl = new URL(next, url);
    if (pageUrl.protocol !== 'https:' || pageUrl.origin !== api.origin || pageUrl.username || pageUrl.password || pageUrl.hash) {
      throw new Error('Unexpected GitHub comment pagination URL');
    }
    url = pageUrl.href;
  }
  await call('POST', `${base}/issues/${target.issueNumber}/comments`);
  return 'created';
}
