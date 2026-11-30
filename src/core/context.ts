// The workflow run's context: repository, commit, run and the event payload the runner wrote to disk.
import { record, str } from './api.ts';

export interface GitHubContext {
  serverUrl: string;
  apiUrl: string;
  repository: string;
  sha: string;
  runId: string;
  refName: string;
  headRef: string;
  actor: string;
  eventName: string;
  actionRef: string;
  event: Record<string, unknown>;
}

const MAX_EVENT_BYTES = 1_048_576;

export async function githubContext(env: NodeJS.ProcessEnv, readFile: (path: string) => Promise<string>): Promise<GitHubContext> {
  let event: Record<string, unknown> = {};
  if (env.GITHUB_EVENT_PATH) {
    try {
      const text = await readFile(env.GITHUB_EVENT_PATH);
      if (Buffer.byteLength(text) <= MAX_EVENT_BYTES) {
        const parsed: unknown = JSON.parse(text);
        if (record(parsed)) event = parsed;
      }
    } catch {
      event = {};
    }
  }
  return {
    serverUrl: env.GITHUB_SERVER_URL || 'https://github.com',
    apiUrl: env.GITHUB_API_URL || 'https://api.github.com',
    repository: env.GITHUB_REPOSITORY ?? '',
    sha: env.GITHUB_SHA ?? '',
    runId: env.GITHUB_RUN_ID ?? '',
    refName: env.GITHUB_REF_NAME ?? '',
    headRef: env.GITHUB_HEAD_REF ?? '',
    actor: env.GITHUB_ACTOR ?? '',
    eventName: env.GITHUB_EVENT_NAME ?? '',
    actionRef: env.GITHUB_ACTION_REF ?? '',
    event,
  };
}

export interface PullRequestContext { number: number; branch: string; headSha: string; title: string; url: string }

/** The pull request of a `pull_request`/`pull_request_target` event, or null for any other event. */
export function pullRequest(ctx: GitHubContext): PullRequestContext | null {
  const pr = ctx.event.pull_request;
  if (!record(pr)) return null;
  const number = typeof pr.number === 'number' ? pr.number : Number(pr.number);
  if (!Number.isInteger(number) || number < 1 || number > 999_999_999) return null;
  const head = record(pr.head) ? pr.head : {};
  return { number, branch: ctx.headRef || str(head.ref), headSha: str(head.sha), title: str(pr.title), url: str(pr.html_url) };
}
