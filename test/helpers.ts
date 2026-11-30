// Shared test ports: an in-memory reporter, a GITHUB_OUTPUT parser, a fake fetch, a fake clock and a
// realistic workflow environment. Nothing here touches the network.
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createReporter, type Reporter } from '../src/core/output.ts';

export interface CapturedReporter {
  reporter: Reporter;
  lines: string[];
  output: string;
  summary: string;
  outputs(): Record<string, string>;
}

/** Parse the GITHUB_OUTPUT file format (name=value and the heredoc form) into a map. */
export function parseOutputs(text: string): Record<string, string> {
  const result: Record<string, string> = {};
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (line === '') continue;
    const heredoc = /^([^=<]+)<<(.+)$/.exec(line);
    if (heredoc) {
      const [, name, delimiter] = heredoc;
      const body: string[] = [];
      for (i++; i < lines.length && lines[i] !== delimiter; i++) body.push(lines[i] ?? '');
      result[name!] = body.join('\n');
      continue;
    }
    const eq = line.indexOf('=');
    if (eq < 0) throw new Error(`Malformed output line: ${line}`);
    result[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return result;
}

export function captureReporter(random: () => string = counter('r')): CapturedReporter {
  const captured: CapturedReporter = {
    lines: [],
    output: '',
    summary: '',
    reporter: undefined as unknown as Reporter,
    outputs: () => parseOutputs(captured.output),
  };
  captured.reporter = createReporter({
    write: (line) => { captured.lines.push(line); },
    appendOutput: (text) => { captured.output += text; },
    appendSummary: (text) => { captured.summary += text; },
    random,
  });
  return captured;
}

export function counter(prefix: string): () => string {
  let n = 0;
  return () => `${prefix}${++n}`;
}

export interface RecordedRequest { method: string; url: string; headers: Record<string, string>; body: unknown; rawBody: string | null }
export type RouteHandler = (request: RecordedRequest, callIndex: number) => Response | Promise<Response>;

export interface FakeFetch { fetch: typeof fetch; requests: RecordedRequest[] }

/** A fetch whose answers come from `handler`; every request is recorded with its parsed JSON body. */
export function fakeFetch(handler: RouteHandler): FakeFetch {
  const requests: RecordedRequest[] = [];
  const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((value, key) => { headers[key.toLowerCase()] = value; });
    const rawBody = typeof init.body === 'string' ? init.body : null;
    let body: unknown = null;
    if (rawBody !== null) { try { body = JSON.parse(rawBody); } catch { body = rawBody; } }
    const request: RecordedRequest = { method: init.method ?? 'GET', url, headers, body, rawBody };
    requests.push(request);
    return handler(request, requests.length - 1);
  }) as typeof fetch;
  return { fetch: fetchImpl, requests };
}

export function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

export function text(status: number, body: string): Response {
  return new Response(body, { status, headers: { 'content-type': 'text/html' } });
}

export interface FakeClock { now(): number; sleep(ms: number): Promise<void>; elapsedMs(): number; sleeps: number[] }

/** Time that only advances when something sleeps; `sleep` resolves immediately. */
export function fakeClock(start = 1_700_000_000_000): FakeClock {
  let current = start;
  const sleeps: number[] = [];
  return {
    now: () => current,
    sleep: async (ms) => { sleeps.push(ms); current += ms; },
    elapsedMs: () => current - start,
    sleeps,
  };
}

export interface WorkflowEnvOptions {
  event?: 'push' | 'pull_request' | 'workflow_dispatch';
  inputs?: Record<string, string>;
  pullRequest?: { number: number; branch: string; headSha: string; title: string; url: string };
  repository?: string;
}

/** A realistic job environment with an event payload on disk and an empty GITHUB_OUTPUT file. */
export function workflowEnv(options: WorkflowEnvOptions = {}): NodeJS.ProcessEnv {
  const dir = mkdtempSync(join(tmpdir(), 'deploy-actions-'));
  const repository = options.repository ?? 'acme/shop';
  const event: Record<string, unknown> = { repository: { name: repository.split('/')[1], full_name: repository } };
  if (options.pullRequest) {
    const pr = options.pullRequest;
    event.pull_request = { number: pr.number, title: pr.title, html_url: pr.url, head: { sha: pr.headSha, ref: pr.branch } };
    event.number = pr.number;
  }
  const eventPath = join(dir, 'event.json');
  writeFileSync(eventPath, JSON.stringify(event));
  const outputPath = join(dir, 'output.txt');
  writeFileSync(outputPath, '');
  const env: NodeJS.ProcessEnv = {
    GITHUB_OUTPUT: outputPath,
    GITHUB_EVENT_PATH: eventPath,
    GITHUB_EVENT_NAME: options.event ?? (options.pullRequest ? 'pull_request' : 'push'),
    GITHUB_REPOSITORY: repository,
    GITHUB_SERVER_URL: 'https://github.com',
    GITHUB_API_URL: 'https://api.github.com',
    GITHUB_RUN_ID: '4242',
    GITHUB_REF_NAME: options.pullRequest ? `${options.pullRequest.number}/merge` : 'main',
    GITHUB_SHA: options.pullRequest ? 'b'.repeat(40) : 'a'.repeat(40),
    GITHUB_ACTOR: 'octocat',
    GITHUB_ACTION_REF: 'v1',
    GITHUB_WORKSPACE: dir,
  };
  if (options.pullRequest) env.GITHUB_HEAD_REF = options.pullRequest.branch;
  for (const [name, value] of Object.entries(options.inputs ?? {})) env[`INPUT_${name.toUpperCase()}`] = value;
  return env;
}

export function workspaceOf(env: NodeJS.ProcessEnv): string {
  return env.GITHUB_WORKSPACE ?? tmpdir();
}

import { readFile as fsReadFile, access, mkdirSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import type { ActionPorts } from '../src/core/action.ts';

export interface TestPorts { ports: ActionPorts; reporter: CapturedReporter; clock: FakeClock; requests: RecordedRequest[] }

/** Ports for an end-to-end action test: fake fetch, fake clock, files under the env's workspace. */
export function testPorts(env: NodeJS.ProcessEnv, handler: RouteHandler, files: Record<string, string> = {}): TestPorts {
  const workspace = workspaceOf(env);
  for (const [relative, content] of Object.entries(files)) {
    const path = join(workspace, relative);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  const reporter = captureReporter();
  const clock = fakeClock();
  const f = fakeFetch(handler);
  const resolve = (path: string) => (isAbsolute(path) ? path : join(workspace, path));
  const ports: ActionPorts = {
    reporter: reporter.reporter,
    fetcher: f.fetch,
    readFile: (path) => new Promise((ok, fail) => fsReadFile(resolve(path), 'utf8', (error, data) => (error ? fail(error) : ok(data)))),
    exists: (path) => new Promise((ok) => access(resolve(path), (error) => ok(!error))),
    now: clock.now,
    sleep: clock.sleep,
  };
  return { ports, reporter, clock, requests: f.requests };
}
