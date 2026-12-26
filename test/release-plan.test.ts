import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigError, parseYamlDocument } from '../src/core/config.ts';
import { INPUTS, run } from '../src/release/main.ts';
import { nameList, parseReleaseManifest, planRelease, type PlanInput } from '../src/release/plan.ts';
import { json, testPorts, workflowEnv, type RecordedRequest } from './helpers.ts';

const MANIFEST = `
project: shop
apps:
  web:
    path: apps/web
    needs: [api]
    connections: { API_URL: 'api:8080' }
  api: { path: ./apps/api/ }
  docs: { path: apps/docs }
`;
const INPUT: PlanInput = { apps: '*', changedFiles: '', expectedApps: '', imageTag: 'v42', imageTags: '', imageDigests: '', releaseFile: '.opsbay/release.yaml' };
const plan = (input: Partial<PlanInput> = {}, text = MANIFEST) => planRelease(parseReleaseManifest(text, 'release.yaml'), { ...INPUT, ...input });
const problem = (pattern: RegExp) => (error: unknown) => error instanceof ConfigError && pattern.test(error.message);

test('the plan puts dependencies first and keeps file order otherwise', () => {
  const result = plan();
  assert.deepEqual(result.apps.map(({ name }) => name), ['api', 'web', 'docs']);
  assert.deepEqual(result.expected, ['api', 'docs', 'web']);
  assert.equal(result.apps[0]!.path, 'apps/api');
  assert.deepEqual(result.apps[1]!.connections, [{ target: 'api', port: 8080, variable: 'API_URL' }]);
});

test('the release file refuses unknown fields, unsafe paths, cycles and bad connections', () => {
  const app = (settings: string) => `project: shop\napps:\n  web: ${settings}\n  api: { path: api }\n`;
  const cases: Array<[string, RegExp]> = [
    ['project: shop\napps: {}\n', /1 to 32 apps/],
    ['project: Shop\napps: { web: { path: . } }\n', /project:/],
    [`${MANIFEST}scripts: {}\n`, /Unknown setting in the release file: scripts/],
    [app('{ path: web, run: ./deploy.sh }'), /Unknown setting in apps\.web: run/],
    [app('{}'), /apps\.web\.path/],
    [app('{ path: /etc }'), /relative path/],
    [app('{ path: web/../../x }'), /relative path/],
    [app("{ path: 'web\\\\x' }"), /relative path/],
    [app('{ path: web, config_file: ../config.yaml }'), /config_file must be a relative path/],
    [app('{ path: web, needs: [web] }'), /names the app itself/],
    [app('{ path: web, needs: [api, api] }'), /same app twice/],
    ['project: shop\napps:\n  a: { path: a, needs: [b] }\n  b: { path: b, needs: [a] }\n', /cycle between a, b/],
    [app("{ path: web, connections: { api_url: 'api:80' } }"), /invalid variable/],
    [app("{ path: web, connections: { API_HOST: 'api:80' } }"), /invalid variable/],
    ...['OPSBAY_API_URL', 'AWS_X_URL', 'KUBERNETES_URL', 'DATABASE_URL', 'REDIS_URL', 'POSTGRES_URL', 'S3_URL', 'OTEL_URL']
      .map((name): [string, RegExp] => [app(`{ path: web, connections: { ${name}: 'api:80' } }`), new RegExp(`${name} uses a reserved`)]),
    [app("{ path: web, connections: { API_URL: 'api' } }"), /container port/],
    [app("{ path: web, connections: { API_URL: 'api:70000' } }"), /container port/],
    [app("{ path: web, connections: { API_URL: 'web:80' } }"), /to itself/],
    ['project: shop\napps:\n  __proto__: { path: x }\n', /invalid app name/],
    [`# ${'x'.repeat(65_536)}\n${MANIFEST}`, /64 KiB/],
  ];
  for (const [text, pattern] of cases) assert.throws(() => plan({}, text), problem(pattern), String(pattern));
});

test('changed files select only their apps, and a release has just those apps', () => {
  const web = plan({ apps: '', changedFiles: 'apps/web/src/a.ts\n"apps/web/f\\303\\266.ts"\napps/website/x.ts\nREADME.md\n' });
  assert.deepEqual(web.apps.map(({ name }) => name), ['web']);
  assert.deepEqual(web.expected, ['web']);
  assert.deepEqual(web.apps[0]!.dependsOn, []);
  assert.equal(web.unmatchedFiles, 2);
  assert.deepEqual(plan({ apps: 'docs', changedFiles: 'apps/api/x' }).expected, ['api', 'docs']);
  assert.equal(plan({ apps: '', changedFiles: '.opsbay/release.yaml' }).apps.length, 3);
  assert.deepEqual(plan({ apps: '[]' }).apps, []);
  assert.throws(() => plan({ apps: '', changedFiles: ' ' }), problem(/Choose the apps/));
  assert.throws(() => plan({ apps: 'billing' }), problem(/not in the release file/));
});

test('separate repositories name the whole release and keep remote needs', () => {
  const text = 'project: shop\nexpected_apps: [web, api]\napps:\n  web: { path: ., needs: [api] }\n';
  const fromFile = plan({}, text);
  assert.deepEqual(fromFile.expected, ['api', 'web']);
  assert.deepEqual(fromFile.apps[0]!.dependsOn, ['api']);
  assert.deepEqual(plan({ expectedApps: 'web' }, text).apps[0]!.dependsOn, []);
  assert.throws(() => plan({ expectedApps: 'api' }, text), problem(/does not include web/));
  assert.throws(() => plan({}, 'project: shop\napps:\n  web: { path: ., needs: [apii] }\n'), problem(/names apii/));
});

test('each app gets its own image tag or the shared one', () => {
  const digest = `sha256:${'a'.repeat(64)}`;
  const result = plan({ imageTags: 'api=api-7\n', imageDigests: `api=${digest}` });
  assert.deepEqual(result.apps.map(({ imageTag }) => imageTag), ['api-7', 'v42', 'v42']);
  assert.equal(result.apps[0]!.imageDigest, digest);
  assert.throws(() => plan({ imageTag: '', imageTags: 'api=1' }), problem(/No image tag for/));
  assert.throws(() => plan({ imageTags: 'api=1\napi=2' }), problem(/twice/));
  assert.throws(() => plan({ imageTags: 'api=bad tag' }), problem(/invalid entry/));
  assert.throws(() => plan({ imageTags: 'billing=1' }), problem(/not in the release file/));
});

test('app lists accept commas, lines and JSON arrays', () => {
  for (const text of ['web, api', 'web\napi\n', '["web","api"]']) assert.deepEqual(nameList(text, 'apps'), ['web', 'api']);
  assert.throws(() => nameList('["web"', 'apps'), problem(/JSON/));
  assert.throws(() => nameList('[1]', 'apps'), problem(/invalid app name/));
});

// Release run

const PROJECT = '10000000-0000-4000-8000-000000000000';
const id = (kind: number, app: string) => `${kind}0000000-0000-4000-8000-${Buffer.from(app).toString('hex').padStart(12, '0').slice(-12)}`;
const BASE = { token: 'sample-token', release: 'r-1', environment: 'stage', apps: '*', image_tag: 'v42' };
const FILES = {
  '.opsbay/release.yaml': MANIFEST,
  // Belongs to no app: must never be applied to apps/*.
  '.opsbay/config.yaml': 'environments: { stage: { replicas: 9 } }\n',
  'apps/web/.opsbay/config.yaml': 'environments: { stage: { env: [{ name: LOG_LEVEL, value: info }] } }\n',
};
type Body = Record<string, unknown>;
type Routes = Partial<Record<'start' | 'finish' | 'connections' | 'submit' | 'apps' | 'status', (body: Body, request: RecordedRequest) => Response | undefined>>;

function setup(inputs: Record<string, string> = {}, routes: Routes = {}, files: Record<string, string> = FILES, extraEnv: Record<string, string> = {}) {
  const env = { ...workflowEnv({ inputs: { ...BASE, ...inputs } }), ...extraEnv };
  const t = testPorts(env, (request) => {
    const { pathname } = new URL(request.url);
    const body = (request.body ?? {}) as Body;
    const app = String(body.app);
    if (pathname.endsWith('/project-releases/start')) {
      return routes.start?.(body, request) ?? json(200, { success: true, data: { projectId: PROJECT, appId: id(2, app), attemptId: id(3, app), skip: false } });
    }
    if (pathname.endsWith('/project-releases/finish')) return routes.finish?.(body, request) ?? json(200, { success: true, data: { attemptId: body.attemptId } });
    if (pathname.endsWith('/deploy/connections')) {
      return routes.connections?.(body, request) ?? json(200, { success: true, data: { variables: { API_URL: 'http://internal-api.example:80' } } });
    }
    if (pathname.endsWith('/deploy/submit')) {
      return routes.submit?.(body, request) ?? json(200, { data: { success: true, deploymentId: id(4, app), newImageTag: body.image_tag } });
    }
    if (pathname.endsWith('/deploy/status')) {
      return routes.status?.(body, request) ?? json(200, { data: { healthStatus: 'Healthy', syncStatus: 'Synced', imageTag: 'v42', imageTags: ['v42'] } });
    }
    if (pathname === '/api/v1/apps') return routes.apps?.(body, request) ?? json(200, { data: [] });
    return json(404, {});
  }, files);
  const bodies = (suffix: string) => t.requests.filter(({ url }) => url.endsWith(suffix)).map(({ body }) => body as Body);
  return { ...t, env, bodies, go: () => run(env, t.ports) };
}
const results = (t: ReturnType<typeof setup>) => JSON.parse(t.reporter.outputs().results!) as Array<Record<string, string>>;
const outcomes = (t: ReturnType<typeof setup>) => Object.fromEntries(results(t).map(({ app, outcome }) => [app, outcome]));

test('INPUTS has no duplicates', () => assert.equal(new Set(INPUTS).size, INPUTS.length));

test('a healthy release starts, connects, deploys and finishes each app in order', async () => {
  const t = setup();
  assert.equal(await t.go(), 0, t.reporter.lines.join('\n'));
  assert.deepEqual(t.bodies('/start').map(({ app }) => app), ['api', 'web', 'docs']);
  assert.deepEqual(t.bodies('/start')[1], {
    project: 'shop', environment: 'stage', release: 'r-1', apps: ['api', 'docs', 'web'], app: 'web', imageTag: 'v42',
    repository: 'acme/shop', commit: 'a'.repeat(40), needs: ['api'],
  });
  assert.deepEqual(t.bodies('/connections'), [{ project: 'shop', environment: 'stage', app: 'web', connections: [{ target: 'api', port: 8080, variable: 'API_URL' }] }]);
  const [api, web] = t.bodies('/submit');
  assert.equal(api!.config, undefined, 'the root config is not applied to an app in a subdirectory');
  assert.deepEqual(web!.config, { env: [{ name: 'LOG_LEVEL', value: 'info' }, { name: 'API_URL', value: 'http://internal-api.example:80' }] });
  assert.deepEqual(t.bodies('/finish')[0], { attemptId: id(3, 'api'), outcome: 'healthy', deploymentId: id(4, 'api') });

  const out = t.reporter.outputs();
  assert.deepEqual(Object.keys(out).sort(), ['message', 'outcome', 'results', 'signal_url']);
  assert.equal(out.outcome, 'healthy');
  assert.equal(out.signal_url, `https://portal.opsbay.cloud/projects/${PROJECT}?release=r-1&mapEnv=stage&mapService=${id(2, 'api')}`);
  assert.equal(results(t)[0]!.logs_url, `https://portal.opsbay.cloud/apps/${id(2, 'api')}/logs?env=stage&imageTag=v42`);
  assert.equal(t.reporter.lines[0], '::add-mask::sample-token');
  const shown = t.reporter.lines.filter((line) => !line.startsWith('::add-mask::')).join('\n') + t.reporter.summary + t.reporter.output;
  assert.doesNotMatch(shown, /sample-token|internal-api\.example/);
  assert.ok(t.requests.every(({ url }) => !url.includes('sample-token')));
  assert.match(t.reporter.summary, /^## Opsbay Release · All apps healthy/);
});

test('a failed app stops its dependents, and independent apps continue', async () => {
  const t = setup({}, { submit: (body) => (body.app === 'api' ? json(403, { error: { code: 'FORBIDDEN', message: 'private diagnostic' } }) : undefined) });
  assert.equal(await t.go(), 1);
  assert.deepEqual(outcomes(t), { api: 'failed', web: 'blocked', docs: 'healthy' });
  assert.deepEqual(t.bodies('/start').map(({ app }) => app), ['api', 'docs']);
  assert.deepEqual(t.bodies('/finish')[0], { attemptId: id(3, 'api'), outcome: 'failed' });
  assert.match(t.reporter.outputs().signal_url!, new RegExp(id(2, 'api')));
  assert.match(t.reporter.summary, /\| api \| Failed \|.*\[Signal\]/);
  assert.doesNotMatch(t.reporter.summary + t.reporter.lines.join('\n'), /private diagnostic/);
});

test('an app held for approval stops its dependents without failing the job', async () => {
  const t = setup({}, { submit: (body) => (body.app === 'api' ? json(202, { approvalRequired: true, approvalId: 'appr-7' }) : undefined) });
  assert.equal(await t.go(), 0);
  assert.deepEqual(outcomes(t), { api: 'approval-required', web: 'blocked', docs: 'healthy' });
  assert.equal(t.reporter.outputs().outcome, 'approval-required');
  assert.equal(t.bodies('/finish')[0]!.outcome, 'approval-required');
});

test('a failed release with a held app asks to finish that app before the re-run', async () => {
  const approval = () => json(202, { approvalRequired: true, approvalId: 'appr-7' });
  const instruction = /Approve or promote every waiting app in Opsbay and wait until it is healthy.*Only then choose \*\*Re-run failed jobs\*\* in GitHub, with `confirm_running` enabled/;
  const failed = setup({}, { submit: (body) => (body.app === 'api' ? approval() : body.app === 'docs' ? json(403, {}) : undefined) });
  assert.equal(await failed.go(), 1);
  assert.deepEqual(outcomes(failed), { api: 'approval-required', web: 'blocked', docs: 'failed' });
  assert.match(failed.reporter.summary, /^## Opsbay Release · Release needs attention/);
  assert.match(failed.reporter.summary, instruction);

  const unfinished = setup({ apps: 'api,docs' }, {
    submit: approval,
    start: (body) => (body.app === 'docs' ? refuse('docs', 'RELEASE_IN_PROGRESS') : undefined),
  });
  assert.equal(await unfinished.go(), 1);
  assert.deepEqual(outcomes(unfinished), { api: 'approval-required', docs: 'blocked' });
  assert.match(unfinished.reporter.summary, /^## Opsbay Release · Release not finished/);
  assert.match(unfinished.reporter.summary, instruction);

  const nothingHeld = setup({ apps: 'docs' }, { submit: () => json(403, {}) });
  assert.equal(await nothingHeld.go(), 1);
  assert.doesNotMatch(nothingHeld.reporter.summary, /waiting app/);
});

test('the longest app wait is accepted', async () => {
  const t = setup({ apps: 'api', wait_timeout_seconds: '1800' });
  assert.equal(await t.go(), 0, t.reporter.lines.join('\n'));
});

test('a re-run sends retry and leaves healthy apps alone', async () => {
  const t = setup({}, {
    start: (body) => (body.app === 'api' ? json(200, { success: true, data: { projectId: PROJECT, appId: id(2, 'api'), attemptId: id(3, 'api'), skip: true } }) : undefined),
  }, FILES, { GITHUB_RUN_ATTEMPT: '2' });
  assert.equal(await t.go(), 0);
  assert.ok(t.bodies('/start').every(({ retry }) => retry === true));
  assert.deepEqual(t.bodies('/submit').map(({ app }) => app), ['web', 'docs']);
  assert.equal(t.bodies('/finish').length, 2);
  assert.deepEqual(outcomes(t), { api: 'healthy', web: 'healthy', docs: 'healthy' });
});

test('confirm_running records a verified running image without another deployment', async () => {
  const digest = `sha256:${'c'.repeat(64)}`;
  const t = setup({ apps: 'api', retry: 'true', confirm_running: 'true' }, {
    apps: () => json(200, { data: [{ id: id(2, 'api'), name: 'api', environments: [{ name: 'stage', currentDeploymentId: id(4, 'api'), currentImageTag: 'v42' }] }] }),
    status: () => json(200, { data: { runtimeEvidence: {
      version: 1, appId: id(2, 'api'), deploymentId: id(4, 'api'), environment: 'stage', phase: 'running',
      expected: { imageDigest: digest }, observed: { imageDigest: digest, readyPods: 1 },
    } } }),
  });
  assert.equal(await t.go(), 0);
  assert.equal(t.bodies('/submit').length, 0);
  assert.ok(t.requests[0]?.url.endsWith('/start'), 'verify runtime only after dependencies are ready');
  assert.deepEqual(t.bodies('/finish'), [{ attemptId: id(3, 'api'), outcome: 'healthy', deploymentId: id(4, 'api') }]);
  const refused = setup({ confirm_running: 'true' });
  assert.equal(await refused.go(), 1);
  assert.equal(refused.requests.length, 0);
});

test('a problem in any app stops the release before the first request', async () => {
  const cases: Array<[Record<string, string>, Record<string, string>, RegExp]> = [
    [{}, { ...FILES, 'apps/docs/.opsbay/config.yaml': 'environments: { stage: { replcas: 2 } }' }, /Unknown setting in environments\.stage: replcas/],
    [{}, { ...FILES, 'apps/web/.opsbay/config.yaml': 'environments: { stage: { env: [{ name: API_URL, value: x }] } }' }, /API_URL is set by both/],
    [{}, { ...FILES, 'apps/docs/.opsbay/redirects.yaml': 'nope: 1' }, /redirects: list/],
    [{}, {}, /Release file not found/],
    [{ release_file: '../release.yaml' }, FILES, /relative path/],
    [{ environment: 'pr-1' }, FILES, /environment must be/],
    [{ release: 'a/b' }, FILES, /release must be/],
    [{ wait_timeout_seconds: '5m' }, FILES, /whole number/],
    [{ wait_timeout_seconds: '1801' }, FILES, /wait_timeout_seconds must be at most 1800/],
    [{ wait_timeout_seconds: '5400' }, FILES, /wait_timeout_seconds must be at most 1800/],
  ];
  for (const [inputs, files, pattern] of cases) {
    const t = setup(inputs, {}, files);
    assert.equal(await t.go(), 1, String(pattern));
    assert.equal(t.requests.length, 0, String(pattern));
    assert.match(t.reporter.lines.join('\n'), pattern);
    assert.equal(t.reporter.outputs().outcome, 'failed');
  }
});

test('changes outside every app end without a release', async () => {
  const t = setup({ apps: '', changed_files: 'README.md' });
  assert.equal(await t.go(), 0);
  assert.equal(t.requests.length, 0);
  assert.equal(t.reporter.outputs().outcome, 'unchanged');
});

test('a refused start fails that app only and never deploys it', async () => {
  const t = setup({}, { start: (body) => (body.app === 'docs' ? json(409, { error: { code: 'CONFLICT' } }) : undefined) });
  assert.equal(await t.go(), 1);
  assert.deepEqual(outcomes(t), { api: 'healthy', web: 'healthy', docs: 'failed' });
  assert.equal(t.reporter.outputs().signal_url, '');
  assert.deepEqual(t.bodies('/submit').map(({ app }) => app), ['api', 'web']);
  assert.equal(t.bodies('/finish').length, 2);
  assert.match(t.reporter.lines.join('\n'), /release name may already be used/);
});

const refuse = (app: string, code: string, details: Record<string, unknown> = {}) => json(409, {
  error: { code, message: 'private diagnostic', details: { projectId: PROJECT, appId: id(2, app), ...details }, requestId: 'req-1' },
});
const unmet = (outcome: string) => refuse('web', 'RELEASE_DEPENDENCY_UNMET', { dependencies: [{ app: 'api', outcome }] });
const SEPARATE = { '.opsbay/release.yaml': 'project: shop\nexpected_apps: [web, api]\napps:\n  web: { path: ., needs: [api] }\n' };
const signalOf = (app: string) => `https://portal.opsbay.cloud/projects/${PROJECT}?release=r-1&mapEnv=stage&mapService=${id(2, app)}`;

test('an app started before its dependency is not deployed and links to Signal', async () => {
  const t = setup({}, { start: () => unmet('pending') }, SEPARATE);
  assert.equal(await t.go(), 1);
  assert.deepEqual(outcomes(t), { web: 'blocked' });
  assert.equal(t.bodies('/start').length, 1, 'waiting is opt-in');
  assert.equal(t.bodies('/submit').length + t.bodies('/finish').length, 0);
  assert.equal(t.reporter.outputs().signal_url, signalOf('web'));
  assert.equal(results(t)[0]!.logs_url, '');
  const shown = t.reporter.lines.join('\n') + t.reporter.summary;
  assert.match(shown, /Needs api \(not started\)/);
  assert.match(shown, /req-1/);
  assert.doesNotMatch(shown, /private diagnostic/);
  assert.match(t.reporter.summary, /^## Opsbay Release · Release not finished/);
});

test('invalid refusal details never become a link or shown text', async () => {
  for (const details of [{ projectId: '../x' }, { appId: 7 }]) {
    const t = setup({}, { start: () => refuse('web', 'RELEASE_DEPENDENCY_UNMET', { dependencies: [{ app: 'other', outcome: 'pending' }], ...details }) }, SEPARATE);
    assert.equal(await t.go(), 1);
    assert.equal(t.reporter.outputs().signal_url, '');
    assert.doesNotMatch(t.reporter.lines.join('\n'), /other \(/);
    assert.match(t.reporter.lines.join('\n'), /Needs api/);
  }
});

test('wait_for_dependencies_seconds polls until the dependency is healthy', async () => {
  let calls = 0;
  const t = setup({ wait_for_dependencies_seconds: '60' }, { start: () => [unmet('pending'), unmet('running')][calls++] }, SEPARATE);
  assert.equal(await t.go(), 0, t.reporter.lines.join('\n'));
  assert.equal(t.bodies('/start').length, 3);
  assert.deepEqual(t.clock.sleeps.slice(0, 2), [15_000, 15_000]);
  assert.deepEqual(outcomes(t), { web: 'healthy' });
});

test('waiting is bounded and stops at once for a result that needs a person', async () => {
  const bounded = setup({ wait_for_dependencies_seconds: '20' }, { start: () => unmet('running') }, SEPARATE);
  assert.equal(await bounded.go(), 1);
  assert.deepEqual(bounded.clock.sleeps, [15_000, 5_000]);
  assert.equal(bounded.bodies('/start').length, 3);

  const answers = [
    ...['failed', 'accepted', 'approval-required', 'promotion-required', 'unknown'].map((outcome) => () => unmet(outcome)),
    () => refuse('web', 'RELEASE_DEPENDENCY_UNMET', { dependencies: [{ app: 'api', outcome: 'running' }, { app: 'api', outcome: 'failed' }] }),
    () => refuse('web', 'RELEASE_DEPENDENCY_UNMET', { dependencies: [] }),
    () => refuse('web', 'RELEASE_IN_PROGRESS'),
    () => refuse('web', 'RELEASE_RETRY_REQUIRED'),
  ];
  for (const start of answers) {
    const t = setup({ wait_for_dependencies_seconds: '900' }, { start }, SEPARATE);
    assert.equal(await t.go(), 1);
    assert.equal(t.bodies('/start').length, 1);
    assert.deepEqual(t.clock.sleeps, []);
  }
  for (const value of ['901', '1m', '-1']) {
    const t = setup({ wait_for_dependencies_seconds: value });
    assert.equal(await t.go(), 1);
    assert.equal(t.requests.length, 0);
  }
});

test('an app that another job deploys is not reported as failed', async () => {
  const t = setup({ apps: 'api,web' }, { start: () => refuse('api', 'RELEASE_IN_PROGRESS', { retryAt: '2026-12-26T10:30:00.000Z' }) });
  assert.equal(await t.go(), 1);
  assert.deepEqual(outcomes(t), { api: 'blocked', web: 'blocked' });
  assert.equal(t.bodies('/finish').length, 0);
  assert.equal(t.reporter.outputs().signal_url, signalOf('api'));
  assert.match(t.reporter.lines.join('\n'), /after 2026-12-26 10:30:00 UTC/);

  const invalid = setup({ apps: 'api' }, { start: () => refuse('api', 'RELEASE_IN_PROGRESS', { retryAt: 'soon' }) });
  assert.equal(await invalid.go(), 1);
  assert.doesNotMatch(invalid.reporter.lines.join('\n'), /soon|Invalid/);
});

test('links keep release names and image tags that look like JSON as text', async () => {
  for (const [value, encoded] of [['1.10', '%221.10%22'], ['true', '%22true%22'], ['123', '%22123%22'], ['v1.10', 'v1.10'], ['0123', '0123']] as const) {
    const t = setup({ apps: 'api', release: value, image_tag: value });
    await t.go();
    const [api] = results(t);
    assert.ok(api!.signal_url!.includes(`?release=${encoded}&mapEnv=`), api!.signal_url);
    assert.ok(api!.logs_url!.endsWith(`&imageTag=${encoded}`), api!.logs_url);
  }
});

test('a skipped app is described as an earlier report, not a new check', async () => {
  const t = setup({ apps: 'api' }, { start: () => json(200, { success: true, data: { projectId: PROJECT, appId: id(2, 'api'), attemptId: id(3, 'api'), skip: true } }) });
  assert.equal(await t.go(), 0);
  assert.deepEqual(outcomes(t), { api: 'healthy' });
  assert.match(t.reporter.summary, /^## Opsbay Release · All apps reported healthy/);
  assert.match(t.reporter.summary, /\| api \| Reported healthy earlier \|/);
  assert.match(t.reporter.summary, /not deployed or checked again/);
});

for (const [status, code, hint] of [
  [409, 'CONNECTION_TARGET_SLEEPS', /disable sleep/i],
  [403, 'CONNECTION_PUBLICATION_UNCONFIRMED', /saved.*connections:write/i],
  [503, 'NETWORK_SYNC_FAILED', /network.*retry the release job/i],
] as const) {
  test(`CI explains ${code} without relaying private diagnostics or submitting the app`, async () => {
    const t = setup({ apps: 'web' }, { connections: () => json(status, { error: { code, message: 'private upstream detail' } }) });
    assert.equal(await t.go(), 1);
    assert.equal(t.bodies('/submit').length, 0);
    assert.equal(t.bodies('/finish')[0]!.outcome, 'failed');
    const printed = t.reporter.lines.join('\n') + t.reporter.summary;
    assert.match(printed, hint);
    assert.doesNotMatch(printed, /private upstream detail|check deployments before resubmitting/i);
  });
}

test('an unexpected connection answer stops the app before it is deployed', async () => {
  for (const variables of [{}, { API_URL: 'http://user:pass@api' }, { API_URL: 'http://api', NODE_OPTIONS: 'x' }, { OTHER_URL: 'http://api' }]) {
    const t = setup({ apps: 'web' }, { connections: () => json(200, { success: true, data: { variables } }) });
    assert.equal(await t.go(), 1);
    assert.equal(t.bodies('/submit').length, 0);
    assert.equal(t.bodies('/finish')[0]!.outcome, 'failed');
  }
});

test('finish is repeated after a temporary error, and an unrecorded result fails the app', async () => {
  let calls = 0;
  const temporary = setup({ apps: 'api' }, { finish: () => (++calls < 3 ? json(503, {}) : undefined) });
  assert.equal(await temporary.go(), 0);
  assert.equal(calls, 3);

  const replaced = setup({ apps: 'api,web' }, { finish: () => json(409, { error: { code: 'CONFLICT' } }) });
  assert.equal(await replaced.go(), 1);
  assert.equal(replaced.bodies('/finish').length, 1);
  assert.deepEqual(outcomes(replaced), { api: 'failed', web: 'blocked' });
});

test('healthy without a usable deployment ID is not reported as healthy', async () => {
  const t = setup({ apps: 'api,web' }, { submit: () => json(200, { data: { success: true, deploymentId: 'dep-1', newImageTag: 'v42' } }) });
  assert.equal(await t.go(), 1, 'web cannot be deployed, so the release is incomplete');
  assert.deepEqual(t.bodies('/finish'), [{ attemptId: id(3, 'api'), outcome: 'accepted' }]);
  assert.deepEqual(outcomes(t), { api: 'accepted', web: 'blocked' });
});

// Published example and guide

const published = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('the monorepo example selects only pushed changes, and a manual run selects every app', () => {
  const workflow = parseYamlDocument(published('examples/release-monorepo.yml'), 'release-monorepo.yml') as {
    jobs: { changes: { steps: Array<{ id?: string; run?: string }> } };
  };
  const script = workflow.jobs.changes.steps.find((step) => step.id === 'changes')?.run;
  assert.ok(script);
  const root = mkdtempSync(join(tmpdir(), 'release-example-'));
  try {
    const checkout = join(root, 'checkout');
    const output = join(root, 'output');
    // No inherited GIT_* variables or user configuration: only the synthetic repository is touched.
    const env = { PATH: process.env.PATH ?? '', HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: checkout, env, encoding: 'utf8' }).trim();
    const commit = (files: Record<string, string>) => {
      for (const [path, text] of Object.entries(files)) writeFileSync(join(checkout, path), text);
      git('add', '.');
      git('commit', '-q', '-m', 'change');
      return git('rev-parse', 'HEAD');
    };
    const select = (before: string, sha: string) => {
      writeFileSync(output, '');
      execFileSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], { cwd: checkout, env: { ...env, BEFORE: before, GITHUB_SHA: sha, GITHUB_OUTPUT: output } });
      return readFileSync(output, 'utf8').trim();
    };
    for (const app of ['api', 'web']) mkdirSync(join(checkout, 'apps', app), { recursive: true });
    git('init', '-q');
    const base = commit({ 'apps/api/app.txt': '1', 'apps/web/app.txt': '1' });
    const pushA = commit({ 'apps/api/app.txt': '2', 'apps/web/app.txt': '2' });
    const pushB = commit({ 'apps/api/app.txt': '3' });
    assert.equal(select(base, pushA), 'apps=["api","web"]');
    assert.equal(select(pushA, pushB), 'apps=["api"]', 'web from push A is not selected again');
    assert.equal(select('', pushB), 'apps=["api","web"]', 'a manual run recovers web');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the example and guide explain how to recover apps that an earlier run did not deploy', () => {
  const comment = published('examples/release-monorepo.yml').split('\n').filter((line) => line.trim().startsWith('#')).join('\n');
  assert.match(comment, /Run workflow[\s\S]*earlier run failed, was held or was replaced/);
  const guide = published('docs/release.md');
  assert.match(guide, /\| The code needs a change \|.*\*\*Run workflow\*\*.*every app/);
  assert.match(guide, /earlier run failed, was held or was replaced.*\*\*Run workflow\*\*/);
  assert.match(guide, /`wait_timeout_seconds`.*at most `1800`/);
});
