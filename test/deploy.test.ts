import { test } from 'node:test';
import assert from 'node:assert/strict';
import { INPUTS, run } from '../src/deploy/main.ts';
import { json, testPorts, workflowEnv, type RouteHandler } from './helpers.ts';

const BASE = { api_url: 'https://api.opsbay.cloud', token: 'sample-token', environment: 'stage', image_tag: 'v42' };
const DIGEST_NEW = `sha256:${'b'.repeat(64)}`;
const DIGEST_OLD = `sha256:${'a'.repeat(64)}`;

const accepted = (extra: Record<string, unknown> = {}) => json(200, {
  data: { success: true, namespace: 'acme-shop-stage', gitCommitSha: 'f'.repeat(40), previousImageTag: 'v41', newImageTag: 'v42', deploymentId: 'dep-1',
    newImageDigest: DIGEST_NEW, previousImageDigest: DIGEST_OLD, message: 'Deployment recorded', ...extra },
});
const healthy = () => json(200, { data: { healthStatus: 'Healthy', syncStatus: 'Synced', imageTag: 'v42', imageTags: ['v42'], awaitingPromotion: null } });

/** POST answers come from `post`, every GET /deploy/status from `status` (in order, last one repeats). */
function routes(post: () => Response, status: Array<() => Response> = [healthy]): RouteHandler {
  let polls = 0;
  return (request) => {
    if (request.method === 'POST') return post();
    if (new URL(request.url).pathname === '/api/v1/apps') return json(200, { data: [{ name: 'shop', environments: [{ name: 'stage', networkAccess: 'public' }] }] });
    return status[Math.min(polls++, status.length - 1)]!();
  };
}

const CONFIG = `
environments:
  global:
    env: [{ name: LOG_LEVEL, value: info }]
  stage:
    replicas: 2
    network_access: private
    env: [{ name: FEATURE, value: "on" }]
  stage-staged:
    env: [{ name: STAGED, value: "1" }]
`;

test('INPUTS lists every input the action reads', () => {
  assert.deepEqual([...INPUTS].sort(), ['api_url', 'app', 'config_file', 'degraded_grace_seconds', 'environment', 'image', 'image_digest', 'image_tag', 'redirects_file', 'strategy', 'token', 'wait_for_healthy', 'wait_timeout_seconds']);
});

test('happy path: config and redirects are sent, outputs written, wait succeeds', async () => {
  const env = workflowEnv({ inputs: { ...BASE, image: 'shop-web', image_digest: DIGEST_NEW, strategy: 'direct' } });
  const t = testPorts(env, routes(accepted), {
    '.opsbay/config.yaml': CONFIG,
    '.opsbay/redirects.yaml': 'redirects:\n  - { from: /old, to: /new }\n',
  });
  const code = await run(env, t.ports);
  assert.equal(code, 0);
  const post = t.requests.find((request) => request.method === 'POST')!;
  assert.equal(post.url, 'https://api.opsbay.cloud/api/v1/deploy/submit');
  assert.equal(post.headers['x-platform-action'], 'deploy/dev');
  assert.deepEqual(post.body, {
    action: 'deploy', app: 'shop', environment: 'stage', image_tag: 'v42', commit_sha: 'a'.repeat(40),
    repo_url: 'https://github.com/acme/shop', workflow_run_url: 'https://github.com/acme/shop/actions/runs/4242', source_ref: 'main', triggered_by: 'octocat',
    image: 'shop-web', image_digest: DIGEST_NEW,
    config: { replicas: 2, env: [{ name: 'FEATURE', value: 'on' }, { name: 'LOG_LEVEL', value: 'info' }] },
    global_env: [{ name: 'LOG_LEVEL', value: 'info' }],
    staged_config: { env: [{ name: 'STAGED', value: '1' }] },
    strategy: 'direct', network_access: 'private',
    redirects: [{ from: '/old', to: '/new' }],
  });
  assert.equal(t.requests.find((request) => request.url.includes('/deploy/status?'))!.url, 'https://api.opsbay.cloud/api/v1/deploy/status?app=shop&environment=stage');
  const out = t.reporter.outputs();
  assert.equal(out.outcome, 'healthy');
  assert.equal(out.namespace, undefined);
  assert.equal(out.git_commit_sha, undefined);
  assert.equal(out.previous_image_tag, 'v41');
  assert.equal(out.image_tag, 'v42');
  assert.equal(out.image_digest, DIGEST_NEW);
  assert.equal(out.image_changed, 'true');
  assert.equal(out.deployment_id, 'dep-1');
  assert.equal(out.health_status, 'Healthy');
  assert.equal(out.sync_status, 'Synced');
  assert.match(out.message!, /^Requested image tag observed; application health Healthy/);
  assert.equal(t.reporter.lines[0], '::add-mask::sample-token');
  assert.ok(t.reporter.lines.includes('Found 1 redirects in .opsbay/redirects.yaml'));
  assert.match(t.reporter.lines.join('\n'), /Opsbay Deploy v/);
  assert.match(t.reporter.lines.join('\n'), /Deploying +shop-web:v42 · sha256:/);
  assert.match(t.reporter.lines.join('\n'), /Deployment +dep-1/);
  assert.doesNotMatch(t.reporter.lines.join('\n'), /Deployment recorded/);
});

test('without config files the body carries only the request fields and source metadata', async () => {
  const env = workflowEnv({ inputs: BASE });
  const t = testPorts(env, routes(accepted));
  await run(env, t.ports);
  assert.deepEqual(Object.keys(t.requests.find((request) => request.method === 'POST')!.body as object).sort(), ['action', 'app', 'commit_sha', 'environment', 'image_tag', 'repo_url', 'source_ref', 'triggered_by', 'workflow_run_url']);
});

test('held for approval ends with outcome=approval-required and exit 0 without polling', async () => {
  const env = workflowEnv({ inputs: BASE });
  const t = testPorts(env, routes(() => json(202, { approvalRequired: true, approvalId: 'appr-7', message: 'prod needs a second pair of eyes' })));
  assert.equal(await run(env, t.ports), 0);
  assert.equal(t.requests.length, 2);
  assert.ok(t.requests.every((request) => !request.url.includes('/deploy/status?')));
  const out = t.reporter.outputs();
  assert.equal(out.outcome, 'approval-required');
  assert.equal(out.approval_id, 'appr-7');
  assert.equal(out.message, 'Deployment held for approval — nothing rolls out until it is approved in the portal');
  assert.ok(t.reporter.lines.includes('::notice::Deployment held for approval (approval appr-7): a deployment rule requires approval in the portal'));
});

test('an API refusal fails with the hint and marks the deploy as not submitted', async () => {
  const env = workflowEnv({ inputs: BASE });
  const t = testPorts(env, routes(() => json(403, { error: { code: 'FORBIDDEN', message: 'app not accessible', requestId: 'r-1' } })));
  assert.equal(await run(env, t.ports), 1);
  const out = t.reporter.outputs();
  assert.equal(out.outcome, 'failed');
  assert.match(out.message!, /HTTP 403.*deploy:write/);
  assert.match(t.reporter.summary, /Reason.*HTTP 403/);
  assert.match(t.reporter.summary, /Support request ID.*r-1/);
  assert.ok(t.reporter.lines.includes('::error::Deploy failed (HTTP 403)'));
  assert.ok(t.reporter.lines.includes("  Check that the token has deploy:write and belongs to the workspace that owns shop. Verify the app input; it defaults to the repository name."));
  assert.ok(t.reporter.lines.includes('  App: shop  Env: stage  Tag: v42'));
});

test('an explicit missing config_file stops Deploy, including when it names the default path', async () => {
  for (const path of ['apps/web/config.yaml', '.opsbay/config.yaml']) {
    const env = workflowEnv({ inputs: { ...BASE, config_file: path } });
    const t = testPorts(env, routes(accepted));
    assert.equal(await run(env, t.ports), 1);
    assert.equal(t.requests.length, 0);
    assert.equal(t.reporter.outputs().outcome, 'failed');
    assert.ok(t.reporter.lines.includes(`::error::Config file not found: ${path}`));
    assert.ok(t.reporter.outputs().message?.includes(path));
    assert.ok(t.reporter.summary.includes(`Config file not found: ${path}`));
    assert.match(t.reporter.summary, /Check out the app repository/);
  }
});

test('an unparsable config stops before any request', async () => {
  const env = workflowEnv({ inputs: BASE });
  const t = testPorts(env, routes(accepted), { '.opsbay/config.yaml': 'environments: [\n' });
  assert.equal(await run(env, t.ports), 1);
  assert.equal(t.requests.length, 0);
  assert.ok(t.reporter.lines.includes('::error::Could not parse .opsbay/config.yaml'));
  assert.match(t.reporter.summary, /Invalid YAML at line [0-9]+, column [0-9]+/);
  assert.ok(t.reporter.lines.includes('  No deployment request was sent to Opsbay.'));
  assert.equal(t.reporter.outputs().outcome, 'failed');
});

test('a config with the wrong shape names the problem and the expected shape', async () => {
  const env = workflowEnv({ inputs: BASE });
  const t = testPorts(env, routes(accepted), { '.opsbay/config.yaml': 'environments:\n  stage: [1]\n' });
  assert.equal(await run(env, t.ports), 1);
  assert.equal(t.requests.length, 0);
  assert.ok(t.reporter.lines.includes('::error::Unexpected structure in .opsbay/config.yaml'));
  assert.ok(t.reporter.lines.includes('  environments.stage must be a mapping, not a array'));
  assert.ok(t.reporter.lines.some((l) => l.startsWith('  Expected: environments: <name>:')));
});

test('CSV redirects are sent with their status; an empty YAML list clears with a warning; a bad CSV stops the deploy', async () => {
  const csvEnv = workflowEnv({ inputs: BASE });
  const csv = testPorts(csvEnv, routes(accepted), { '.opsbay/redirects.csv': 'from;to;status\n/a;/b;302\n' });
  assert.equal(await run(csvEnv, csv.ports), 0);
  assert.deepEqual((csv.requests.find((request) => request.method === 'POST')!.body as Record<string, unknown>).redirects, [{ from: '/a', to: '/b', status: 302 }]);
  assert.ok(csv.reporter.lines.includes('Found 1 redirects in .opsbay/redirects.csv'));

  const clearEnv = workflowEnv({ inputs: BASE });
  const clear = testPorts(clearEnv, routes(accepted), { '.opsbay/redirects.yaml': 'redirects: []\n' });
  assert.equal(await run(clearEnv, clear.ports), 0);
  assert.deepEqual((clear.requests.find((request) => request.method === 'POST')!.body as Record<string, unknown>).redirects, []);
  assert.ok(clear.reporter.lines.includes("::warning::.opsbay/redirects.yaml contains 'redirects: []'. This deploy requests removal of all CI-managed redirects for shop/stage. Portal-managed redirects stay in effect."));

  const badEnv = workflowEnv({ inputs: BASE });
  const bad = testPorts(badEnv, routes(accepted), { '.opsbay/redirects.csv': 'from,to\n/a,\n' });
  assert.equal(await run(badEnv, bad.ports), 1);
  assert.equal(bad.requests.length, 0);
  assert.ok(bad.reporter.lines.includes('::error::Could not read .opsbay/redirects.csv: line 2: every row needs both \'from\' and \'to\' (got from="/a", to="")'));
  assert.ok(bad.reporter.lines.includes('  Deploy stopped before any redirect changes were submitted.'));
});

test('a staged deploy ends with promotion-required and exit 0 when the waiting version is ready, carrying the Staged URL', async () => {
  const env = workflowEnv({ inputs: { ...BASE, strategy: 'staged' } });
  const settingUp = () => json(200, { data: { healthStatus: 'Healthy', syncStatus: 'Synced', imageTag: 'v41', imageTags: ['v41', 'v42'], awaitingPromotion: false } });
  const waiting = () => json(200, { data: { healthStatus: 'Healthy', syncStatus: 'Synced', imageTag: 'v41', imageTags: ['v41', 'v42'], awaitingPromotion: true } });
  const t = testPorts(env, routes(() => accepted({ staged: true, stagedUrl: 'https://staged.example.test' }), [settingUp, waiting]));
  assert.equal(await run(env, t.ports), 0);
  const out = t.reporter.outputs();
  assert.equal(out.outcome, 'promotion-required');
  assert.equal(out.health_status, 'Staged');
  assert.equal(out.staged_url, 'https://staged.example.test/');
  assert.ok(!Object.keys(out).some((name) => name.includes('overrides')));
  assert.match(t.reporter.summary, /Staged version ready for review/);
  assert.match(t.reporter.summary, /Open the Staged address/);
  assert.ok(t.reporter.summary.includes('https://staged.example.test/'));
  assert.equal(out.message, 'Staged and waiting for promotion — live has NOT changed to the new version');
  assert.equal((t.requests.find((request) => request.method === 'POST')!.body as Record<string, unknown>).strategy, 'staged');
});

test('a deploy Opsbay did not stage waits for the live version even when a waiting tag is listed', async () => {
  const env = workflowEnv({ inputs: BASE });
  const t = testPorts(env, routes(() => accepted(), [() => json(200, { data: { healthStatus: 'Healthy', syncStatus: 'Synced', imageTag: 'v42', imageTags: ['v42', 'v40'], awaitingPromotion: true } })]));
  assert.equal(await run(env, t.ports), 0);
  assert.equal(t.reporter.outputs().outcome, 'healthy');
  assert.equal((t.requests.find((request) => request.method === 'POST')!.body as Record<string, unknown>).strategy, undefined);
});

test('a Staged address containing a query stays out of outputs and feedback', async () => {
  const env = workflowEnv({ inputs: { ...BASE, strategy: 'staged' } });
  const waiting = () => json(200, { data: { healthStatus: 'Healthy', syncStatus: 'Synced', imageTag: 'v41', imageTags: ['v41', 'v42'], awaitingPromotion: true } });
  const t = testPorts(env, routes(() => accepted({ staged: true, stagedUrl: 'https://staged.example.test/?ticket=fixture' }), [waiting]));
  assert.equal(await run(env, t.ports), 0);
  assert.equal(t.reporter.outputs().outcome, 'promotion-required');
  assert.equal(t.reporter.outputs().staged_url, '');
  assert.doesNotMatch(t.reporter.summary + t.reporter.lines.join(''), /ticket=fixture/);
});

test('a Degraded rollout fails the step after the grace period', async () => {
  const env = workflowEnv({ inputs: { ...BASE, degraded_grace_seconds: '20' } });
  const degraded = () => json(200, { data: { healthStatus: 'Degraded', syncStatus: 'Synced', imageTag: 'v42', imageTags: ['v42'] } });
  const t = testPorts(env, routes(accepted, [degraded]));
  assert.equal(await run(env, t.ports), 1);
  const out = t.reporter.outputs();
  assert.equal(out.outcome, 'failed');
  assert.equal(out.health_status, 'Degraded');
  assert.match(out.message!, /Application health Degraded.*Health view/);
  assert.match(t.reporter.summary, /Reason.*Application health Degraded/);
  assert.equal(t.clock.elapsedMs(), 20_000);
});

test('wait_for_healthy=false returns right after the submission with the API message', async () => {
  const env = workflowEnv({ inputs: { ...BASE, wait_for_healthy: 'false' } });
  const t = testPorts(env, routes(accepted));
  assert.equal(await run(env, t.ports), 0);
  assert.equal(t.requests.length, 2);
  assert.ok(t.requests.every((request) => !request.url.includes('/deploy/status?')));
  const out = t.reporter.outputs();
  assert.equal(out.outcome, 'accepted');
  assert.equal(out.message, 'Deployment recorded');
  assert.equal(out.health_status, undefined);
});

test('an unchanged digest is reported without a warning, a re-pushed tag is a notice, missing digests are unknown', async () => {
  const sameEnv = workflowEnv({ inputs: BASE });
  const same = testPorts(sameEnv, routes(() => accepted({ newImageDigest: DIGEST_OLD })), {
    '.opsbay/config.yaml': 'environments: {stage: {replicas: 2}}',
  });
  assert.equal(await run(sameEnv, same.ports), 0);
  const submission = same.requests.find(request => request.method === 'POST')!.body as Record<string, unknown>;
  assert.deepEqual(submission.config, { replicas: 2 });
  assert.equal(same.reporter.outputs().image_changed, 'false');
  assert.match(same.reporter.lines.join('\n'), /Reusing the previous image digest/);
  assert.doesNotMatch(same.reporter.lines.join('\n'), /::warning::|New image/);
  assert.match(same.reporter.summary, /Same digest as the previous deployment[.] Settings can still change/);

  const repushEnv = workflowEnv({ inputs: BASE });
  const repush = testPorts(repushEnv, routes(() => accepted({ previousImageTag: 'v42' })));
  await run(repushEnv, repush.ports);
  assert.equal(repush.reporter.outputs().image_changed, 'true');
  assert.ok(repush.reporter.lines.some((l) => l.startsWith('::notice::v42 now points to a different image')));

  const unknownEnv = workflowEnv({ inputs: BASE });
  const unknown = testPorts(unknownEnv, routes(() => accepted({ newImageDigest: undefined, previousImageDigest: undefined })));
  await run(unknownEnv, unknown.ports);
  assert.equal(unknown.reporter.outputs().image_changed, 'unknown');
  assert.ok(unknown.reporter.lines.some((line) => line.trimStart().startsWith('Deployment ') && !line.includes('digest')));
});

test('a recorded tag different from the requested one is reported and used for the wait', async () => {
  const env = workflowEnv({ inputs: BASE });
  const t = testPorts(env, routes(() => accepted({ newImageTag: 'v42-recorded' }), [() => json(200, { data: { healthStatus: 'Healthy', syncStatus: 'Synced', imageTag: 'v42-recorded', imageTags: ['v42-recorded'] } })]));
  assert.equal(await run(env, t.ports), 0);
  assert.equal(t.reporter.outputs().image_tag, 'v42-recorded');
  assert.ok(t.reporter.lines.includes('::warning::Requested v42 but Opsbay recorded v42-recorded'));
});

test('invalid inputs fail before any request: wait_timeout_seconds, image_digest, environment, strategy, missing token, API URL', async () => {
  for (const [inputs, title] of [
    [{ ...BASE, wait_timeout_seconds: '5m' }, "::error::wait_timeout_seconds must be a whole number of seconds (at least 1) — got '5m'"],
    [{ ...BASE, image_digest: 'sha256:short' }, "::error::image_digest must be sha256:<64 lowercase hex characters> — got 'sha256:short'"],
    [{ ...BASE, environment: 'staging' }, "::error::Invalid environment name: 'staging'"],
    [{ ...BASE, strategy: 'yes' }, "::error::strategy must be 'direct' or 'staged'"],
    [{ ...BASE, token: '' }, '::error::Missing required input: token'],
    [{ ...BASE, api_url: 'https://api.opsbay.cloud/api/v1' }, '::error::api_url must be the Opsbay API origin over HTTPS'],
    [{ ...BASE, api_url: 'http://api.opsbay.cloud' }, '::error::api_url must be the Opsbay API origin over HTTPS'],
  ] as const) {
    const env = workflowEnv({ inputs });
    const t = testPorts(env, routes(accepted));
    assert.equal(await run(env, t.ports), 1, title);
    assert.equal(t.requests.length, 0, title);
    assert.ok(t.reporter.lines.includes(title), `${title}\n${t.reporter.lines.join('\n')}`);
    assert.equal(t.reporter.outputs().outcome, 'failed');
    assert.equal(t.reporter.outputs().message, title.replace('::error::', ''));
    assert.match(t.reporter.summary, /\*\*Reason\*\*/);
  }
});

test('a 200 without data.success=true is refused', async () => {
  const env = workflowEnv({ inputs: BASE });
  const t = testPorts(env, routes(() => json(200, { data: { success: false, message: 'nothing happened' } })));
  assert.equal(await run(env, t.ports), 1);
  assert.ok(t.reporter.lines.includes('::error::Opsbay did not confirm the deployment request'));
  assert.doesNotMatch(t.reporter.lines.join('\n'), /nothing happened/);
});

const addressAppId = '00000000-0000-4000-8000-000000000123';
const addressPath = `/api/v1/apps/${addressAppId}/environments/stage/routes?redirectLimit=0`;
const domainRoute = (host: string, extras: Record<string, unknown> = {}) => ({
  host, addressKind: 'domain', path: '/', access: 'public', served: 'committed',
  certificate: { state: 'active' }, target: { type: 'app', service: 'stable' }, ...extras,
});

test('Deploy returns the default address and your domains with actual HTTPS and pending states', async () => {
  const env = workflowEnv({ inputs: BASE });
  const t = testPorts(env, (request) => {
    if (request.method === 'POST') {
      const response = accepted({ appId: addressAppId });
      response.headers.set('X-Request-Id', 'deploy-request-1');
      return response;
    }
    if (request.url.endsWith(addressPath)) return json(200, { data: { routes: [
      domainRoute('store.opsbay.app', { addressKind: 'platform' }),
      domainRoute('shop.example.com', { kind: 'domain', addressKind: 'domain' }),
      domainRoute('cutover.example.com', { kind: 'domain', addressKind: 'domain', certificate: { state: 'awaiting_dns', readyAt: '2026-01-01T12:00:00Z' } }),
      domainRoute('dns.example.com', { certificate: { state: 'awaiting_dns' }, served: 'not_committed' }),
      domainRoute('cert.example.com', { certificate: { state: 'pending' }, served: 'not_committed' }),
      domainRoute('unconfirmed.example.com', { certificate: { state: 'not_tracked' } }),
      domainRoute('private.example.com', { access: 'vpn_only' }),
      domainRoute('redirect.example.com', { addressKind: 'redirect' }),
      domainRoute('attacker.example.com@office.example.com'),
      domainRoute('staged.example.com', { target: { type: 'app', service: 'staged' } }),
    ] } });
    return healthy();
  });
  const checked: string[] = [];
  assert.equal(await run(env, t.ports, async (host) => {
    checked.push(host);
    return host === 'store.opsbay.app' ? { status: 'live', httpStatus: 200 } : { status: 'https_redirect', httpStatus: 302 };
  }), 0);
  assert.deepEqual(checked, ['store.opsbay.app', 'shop.example.com']);
  const out = t.reporter.outputs();
  assert.equal(out.default_url, 'https://store.opsbay.app/');
  assert.equal(out.default_url_status, 'live');
  assert.deepEqual(JSON.parse(out.domains!), [
    { url: 'https://shop.example.com/', status: 'https_redirect', http_status: 302 },
    { url: 'https://cutover.example.com/', status: 'ready_for_cutover' },
    { url: 'https://dns.example.com/', status: 'waiting_for_dns' },
    { url: 'https://cert.example.com/', status: 'waiting_for_certificate' },
    { url: 'https://unconfirmed.example.com/', status: 'route_pending' },
    { url: 'https://staged.example.com/', status: 'staged' },
  ]);
  assert.equal(t.reporter.lines.filter((line) => line.includes('https://store.opsbay.app/')).length, 1);
  assert.match(t.reporter.summary, /\[https:\/\/dns\.example\.com\/\]\(<https:\/\/dns\.example\.com\/>\) · Waiting for DNS/);
  assert.equal(t.reporter.lines.at(-1), '✓ Live at https://store.opsbay.app/ · HTTPS 200');
  assert.equal(t.reporter.lines.filter((line) => line === 'Support request ID: deploy-request-1').length, 1);
  assert.match(t.reporter.summary, /Deployment live/);
  assert.match(t.reporter.summary, /Default address.*https:\/\/store\.opsbay\.app\//);
  assert.match(t.reporter.summary, /\*\*Support request ID\*\* deploy-request-1/);
  assert.match(t.reporter.summary, /Waiting for certificate/);
  assert.doesNotMatch(t.reporter.summary, /private\.example|attacker\.example|redirect\.example/);
});

test('a submitted deployment and a staged version publish addresses without calling them live', async () => {
  for (const staged of [false, true]) {
    const env = workflowEnv({ inputs: { ...BASE, ...(staged ? { strategy: 'staged' } : { wait_for_healthy: 'false' }) } });
    const t = testPorts(env, (request) => {
      if (request.method === 'POST') return accepted({ appId: addressAppId, staged, stagedUrl: 'https://staged.example.com/' });
      if (request.url.endsWith(addressPath)) return json(200, { data: { routes: [domainRoute('store.opsbay.app', { addressKind: 'platform' })] } });
      return json(200, { data: { healthStatus: 'Healthy', syncStatus: 'Synced', imageTag: 'v41', imageTags: ['v41', 'v42'], awaitingPromotion: true } });
    });
    assert.equal(await run(env, t.ports, async () => assert.fail('HTTPS was checked before the rollout finished')), 0);
    assert.equal(t.reporter.outputs().default_url_status, 'not_checked');
    assert.equal(t.reporter.outputs().outcome, staged ? 'promotion-required' : 'accepted');
    assert.doesNotMatch(t.reporter.lines.join('\n'), /✓ Live at/);
  }
});

test('Deploy keeps the previous tag in the header while progress focuses on the rollout', async () => {
  const env = workflowEnv({ inputs: BASE });
  const t = testPorts(env, routes(accepted, [
    () => json(200, { data: { imageTag: 'unknown', imageTags: [], healthStatus: 'Healthy', syncStatus: 'OutOfSync' } }),
    () => json(200, { data: { imageTag: 'unknown', imageTags: [], healthStatus: 'Progressing', syncStatus: 'Synced' } }),
    healthy,
  ]));
  assert.equal(await run(env, t.ports), 0);
  assert.match(t.reporter.lines.join('\n'), /Previous +v41 · running image not verified/);
  assert.deepEqual(t.reporter.lines.filter((line) => line.includes('environment health')), [
    '  [0s] Waiting for deployment settings to sync · environment health Healthy',
    '  [10s] Settings synced · waiting for the new image · environment health Progressing',
  ]);
  assert.ok(t.reporter.lines.includes('  [20s] New image reported Healthy / Synced'));
});

test('an unavailable routes endpoint does not turn a healthy deployment into a failure', async () => {
  const env = workflowEnv({ inputs: BASE });
  const t = testPorts(env, (request) => {
    if (request.method === 'POST') return accepted({ appId: addressAppId });
    return request.url.endsWith(addressPath) ? json(503, { error: { message: 'internal error' } }) : healthy();
  });
  assert.equal(await run(env, t.ports, async () => assert.fail('An unlisted host was checked')), 0);
  assert.equal(t.reporter.outputs().default_url, '');
  assert.equal(t.reporter.outputs().domains, '[]');
  assert.match(t.reporter.lines.join('\n'), /Could not load environment addresses/);
});

test('a healthy deployment does not say live when the public address returns an HTTPS error', async () => {
  const env = workflowEnv({ inputs: BASE });
  const t = testPorts(env, (request) => {
    if (request.method === 'POST') return accepted({ appId: addressAppId });
    if (request.url.endsWith(addressPath)) return json(200, {
      data: { routes: [domainRoute('store.opsbay.app', { addressKind: 'platform' })] },
    });
    return healthy();
  });
  assert.equal(await run(env, t.ports, async () => ({ status: 'https_error', httpStatus: 503 })), 0);
  assert.equal(t.reporter.outputs().default_url_status, 'https_error');
  assert.match(t.reporter.lines.join('\n'), /Default address.*HTTPS returned an error/);
  assert.match(t.reporter.lines.at(-1)!, /Deployment healthy.*no public address verified/);
  assert.doesNotMatch(t.reporter.lines.join('\n'), /✓ Live at/);
});

const oldDeployment = '00000000-0000-4000-8000-000000000321';
const newDeployment = '00000000-0000-4000-8000-000000000322';

function runtime(deploymentId: string, digest: string, phase = 'running') {
  return json(200, { data: { runtimeEvidence: {
    version: 1, appId: addressAppId, environment: 'stage', deploymentId, phase,
    expected: { imageDigest: digest }, observed: { imageDigest: digest, readyPods: 1 },
  } } });
}

test('Deploy verifies the old and new running digests even when both use the same tag', async () => {
  const env = workflowEnv({ inputs: { ...BASE, image: 'shop-web', image_digest: DIGEST_NEW } });
  let polls = 0;
  const t = testPorts(env, (request) => {
    const url = new URL(request.url);
    if (url.pathname === '/api/v1/apps') return json(200, { data: [{
      id: addressAppId, name: 'shop', imageRepository: 'workspace/default-web', environments: [{
        name: 'stage', currentDeploymentId: oldDeployment, currentImageTag: 'v42', imageRepository: 'tenants/shop/store-web',
      }],
    }] });
    if (request.method === 'POST') return accepted({ appId: addressAppId, deploymentId: newDeployment });
    if (request.url.endsWith(addressPath)) return json(200, { data: {
      routes: [domainRoute('store.opsbay.app', { addressKind: 'platform' })],
    } });
    if (url.searchParams.get('deploymentId') === oldDeployment) return runtime(oldDeployment, DIGEST_OLD);
    if (url.searchParams.get('deploymentId') === newDeployment) {
      return ++polls === 1 ? runtime(newDeployment, DIGEST_NEW, 'pending') : runtime(newDeployment, DIGEST_NEW);
    }
    return healthy();
  });
  assert.equal(await run(env, t.ports, async () => ({ status: 'live', httpStatus: 200 })), 0);
  assert.equal(t.requests[1]!.method, 'GET');
  assert.match(t.requests[1]!.url, new RegExp(oldDeployment));
  assert.equal(t.requests[2]!.method, 'POST');
  assert.equal(polls, 2);
  assert.match(t.reporter.lines.join('\n'), /Running +store-web:v42/);
  assert.match(t.reporter.lines.join('\n'), /Deploying +shop-web:v42/);
  assert.match(t.reporter.lines.join('\n'), /waiting to verify the running digest/);
  assert.match(t.reporter.lines.join('\n'), /New image running · digest verified · Healthy \/ Synced/);
  assert.equal(t.reporter.outputs().default_url_status, 'live');
});

test('Deploy rejects a verified different digest and does not call its address live', async () => {
  const env = workflowEnv({ inputs: { ...BASE, image_digest: DIGEST_NEW } });
  const t = testPorts(env, (request) => {
    if (request.method === 'POST') return accepted({ appId: addressAppId, deploymentId: newDeployment });
    if (request.url.endsWith(addressPath)) return json(200, { data: {
      routes: [domainRoute('store.opsbay.app', { addressKind: 'platform' })],
    } });
    if (new URL(request.url).searchParams.has('deploymentId')) return runtime(newDeployment, DIGEST_OLD);
    return healthy();
  });
  assert.equal(await run(env, t.ports, async () => assert.fail('Probed without verifying the expected digest')), 1);
  assert.equal(t.reporter.outputs().outcome, 'failed');
  assert.equal(t.reporter.outputs().health_status, 'ImageNotVerified');
  assert.doesNotMatch(t.reporter.lines.join('\n'), /✓ Live at/);
});

test('Deploy omits URLs and probes for a private environment even when the submission carries a Staged URL', async () => {
  const env = workflowEnv({ inputs: BASE });
  const t = testPorts(env, (request) => {
    if (new URL(request.url).pathname === '/api/v1/apps') return json(200, { data: [{
      id: addressAppId, name: 'shop', environments: [{ name: 'stage', networkAccess: 'private' }],
    }] });
    if (request.method === 'POST') return accepted({ appId: addressAppId, stagedUrl: 'https://private.example.com/' });
    if (request.url.endsWith(addressPath)) assert.fail('Looked up public addresses for a private environment');
    return healthy();
  });
  assert.equal(await run(env, t.ports, async () => assert.fail('Probed a private environment')), 0);
  const out = t.reporter.outputs();
  assert.equal(out.default_url, '');
  assert.equal(out.domains, '[]');
  assert.equal(out.staged_url, '');
  assert.match(t.reporter.summary, /Private access.*Resources → Service endpoint/);
  assert.doesNotMatch(t.reporter.lines.join('\n') + t.reporter.summary, /private\.example\.com|✓ Live at/);
});

test('Deploy sends the environment’s validated HTTP settings', async () => {
  const env = workflowEnv({ inputs: BASE });
  const t = testPorts(env, routes(accepted), { '.opsbay/config.yaml': `
environments:
  stage:
    http:
      max_request_body_size: 8m
      buffer_requests: false
      buffer_responses: true
      server_tokens: false
      proxy_buffer_size: 8k
      proxy_buffers: { count: 8, size: 16k }
      busy_buffer_size: 32k
      response_headers: { X-Content-Type-Options: nosniff }
` });
  assert.equal(await run(env, t.ports), 0);
  const post = t.requests.find(request => request.method === 'POST')!.body as Record<string, unknown>;
  assert.equal(post.config, undefined);
  assert.deepEqual(post.http, {
    max_request_body_size: '8m', buffer_requests: false, buffer_responses: true, server_tokens: false,
    proxy_buffer_size: '8k', proxy_buffers: { count: 8, size: '16k' }, busy_buffer_size: '32k',
    response_headers: { 'X-Content-Type-Options': 'nosniff' },
  });
});

test('invalid HTTP settings stop deploy before any request', async () => {
  for (const http of ['{ max_request_body_size: large }', '{ misspelled: true }', '{ buffer_requests: 1 }', '{ response_headers: { X-Test: "$host" } }']) {
    const env = workflowEnv({ inputs: BASE });
    const t = testPorts(env, routes(accepted), { '.opsbay/config.yaml': `environments:\n  stage:\n    http: ${http}` });
    assert.equal(await run(env, t.ports), 1);
    assert.equal(t.requests.length, 0);
  }
});

test('misplaced settings fail locally and never send or print their values', async () => {
  for (const entries of ['stage: { secrets: { PAYMENT_KEY: sensitive-sample } }', 'stage-staged: { replicas: 2 }', 'stage: { is_private: "false" }', 'stage: { is_private: true, vpn_only: true }',
    'stage: { network_access: false }', 'stage: { network_access: internet }', 'stage: { network_access: null }',
    'stage: { envVars: { PAYMENT_KEY: sensitive-sample } }', 'global: { envVars: { X: sample } }',
    'stage: { autoscaling: { minReplicas: 1 } }', 'stage: { autoscaling: { triggers: [{type: http, requestsPerSecond: 10}] } }']) {
    const env = workflowEnv({ inputs: BASE });
    const t = testPorts(env, routes(accepted), { '.opsbay/config.yaml': `environments:\n  ${entries}` });
    assert.equal(await run(env, t.ports), 1);
    assert.equal(t.requests.length, 0);
    assert.doesNotMatch(t.reporter.lines.join('\n'), /sensitive-sample/);
  }
});

test('switches access modes after inheritance and sends no access change when omitted', async () => {
  for (const [parent, child, expected] of [
    ['private', 'vpn', { network_access: 'vpn' }],
    ['vpn', 'private', { network_access: 'private' }],
    ['vpn', 'public', { network_access: 'public' }],
    ['private', undefined, { network_access: 'private' }],
    [undefined, undefined, {}],
  ] as const) {
    const env = workflowEnv({ inputs: BASE });
    const file = JSON.stringify({ environments: {
      base: { network_access: parent },
      stage: { inherits: 'base', network_access: child },
    } });
    const t = testPorts(env, routes(accepted), { '.opsbay/config.yaml': file });
    assert.equal(await run(env, t.ports), 0);
    const body = t.requests.find(request => request.method === 'POST')!.body as Record<string, unknown>;
    const flags = Object.fromEntries(Object.entries(body).filter(([key]) => key === 'network_access'));
    assert.deepEqual(flags, expected);
    assert.equal(body.config, undefined);
  }
});

test('deploy sends the selected scaling profile and preserves an omitted profile', async () => {
  for (const profile of [undefined, 'balanced', 'burst', 'paced', 'custom_policy']) {
    const env = workflowEnv({ inputs: BASE });
    const file = JSON.stringify({ environments: { stage: { autoscaling: { min_replicas: 1, behavior_preset: profile } } } });
    const t = testPorts(env, routes(accepted), { '.opsbay/config.yaml': file });
    assert.equal(await run(env, t.ports), 0);
    const body = t.requests.find(request => request.method === 'POST')!.body as { config: { autoscaling: unknown } };
    assert.deepEqual(body.config.autoscaling, profile ? { minReplicas: 1, behaviorPreset: profile } : { minReplicas: 1 });
  }
});

test('unsupported inherited scaling profiles explain the correction before deployment', async () => {
  for (const profile of ['default', 'gradual', 'cautious', 'custom', 'sensitive-sample', 123, null]) {
    const env = workflowEnv({ inputs: BASE });
    const file = JSON.stringify({ environments: { base: { autoscaling: { behavior_preset: profile } }, stage: { inherits: 'base' } } });
    const t = testPorts(env, routes(accepted), { '.opsbay/config.yaml': file });
    assert.equal(await run(env, t.ports), 1);
    assert.deepEqual(t.requests, []);
    for (const output of [t.reporter.lines.join('\n'), t.reporter.summary, t.reporter.outputs().message!]) {
      assert.match(output, /environments.stage.autoscaling.behavior_preset/);
      assert.match(output, /balanced, burst, paced, custom_policy/);
      assert.match(output, /omit behavior_preset in this environment and in any configuration it inherits/);
      assert.doesNotMatch(output, /sensitive-sample/);
    }
  }
});

test('translates environment settings and nested scaling rules after merging inherited values', async () => {
  const env = workflowEnv({ inputs: BASE });
  const file = JSON.stringify({ environments: {
    base: { container_port: 8080, autoscaling: { enabled: true, min_replicas: 1, max_replicas: 3 } },
    stage: {
      inherits: 'base', health_check_path: '/ready', startup_grace_seconds: 20,
      autoscaling: {
        max_replicas: 4, scale_to_zero: false, polling_interval_seconds: 20, cooldown_seconds: 180,
        behavior_preset: 'custom_policy',
        behavior: {
          min_ready_seconds: 10, termination_grace_period_seconds: 45,
          scale_up: { max_pods: 2, period_seconds: 30, stabilization_window_seconds: 40 },
          scale_down: { period_seconds: 90 },
        },
        triggers: [
          { type: 'cpu', utilization_percentage: 60 }, { type: 'memory', utilization_percentage: 75 },
          { type: 'http', requests_per_second: 100 },
          { type: 'cron', schedule: '0 9 * * *', end_schedule: '0 18 * * *', desired_replicas: 2, timezone: 'UTC' },
        ],
      },
    },
  } });
  const t = testPorts(env, routes(accepted), { '.opsbay/config.yaml': file });
  assert.equal(await run(env, t.ports), 0);
  const body = t.requests.find(request => request.method === 'POST')!.body as Record<string, unknown>;
  assert.deepEqual(body.config, {
    containerPort: 8080, healthCheckPath: '/ready', startupGracePeriod: 20,
    autoscaling: {
      enabled: true, minReplicas: 1, maxReplicas: 4, scaleToZero: false, pollingInterval: 20, cooldownPeriod: 180,
      behaviorPreset: 'custom_policy',
      behavior: {
        minReadySeconds: 10, terminationGracePeriodSeconds: 45,
        scaleUp: { maxPods: 2, periodSeconds: 30, stabilizationWindowSeconds: 40 }, scaleDown: { periodSeconds: 90 },
      },
      triggers: [
        { type: 'cpu', utilizationPercentage: 60 }, { type: 'memory', utilizationPercentage: 75 },
        { type: 'http', requestsPerSecond: 100 },
        { type: 'cron', schedule: '0 9 * * *', endSchedule: '0 18 * * *', desiredReplicas: 2, timezone: 'UTC' },
      ],
    },
  });
});

test('withholds the Staged address when access cannot be established', async () => {
  for (const lookup of [() => json(503, {}), () => json(200, { data: [{ name: 'shop', environments: [{ name: 'stage' }] }] })]) {
    const env = workflowEnv({ inputs: { ...BASE, strategy: 'staged' } });
    const t = testPorts(env, request => {
      if (new URL(request.url).pathname === '/api/v1/apps') return lookup();
      if (request.method === 'POST') return accepted({ staged: true, stagedUrl: 'https://restricted.example.test' });
      return json(200, { data: { healthStatus: 'Healthy', syncStatus: 'Synced', imageTag: 'v41', imageTags: ['v41', 'v42'], awaitingPromotion: true } });
    });
    assert.equal(await run(env, t.ports), 0);
    assert.equal(t.reporter.outputs().staged_url, '');
    assert.doesNotMatch(t.reporter.summary + t.reporter.lines.join('\n'), /restricted\.example/);
  }
});

test('rejects missing or chained parents and conflicting global variables before submission', async () => {
  for (const environments of [
    { stage: { inherits: 'missing' } },
    { stage: { inherits: 'base' }, base: { inherits: 'original' }, original: { network_access: 'private' } },
    { global: { env: [{ name: 'MODE', value: 'ordinary' }] }, stage: { env: [{ name: 'MODE', value: 'override' }] } },
  ]) {
    const env = workflowEnv({ inputs: BASE });
    const t = testPorts(env, routes(accepted), { '.opsbay/config.yaml': JSON.stringify({ environments }) });
    assert.equal(await run(env, t.ports), 1);
    assert.equal(t.requests.length, 0);
  }
});

test('a workspace quota denial explains the limit in both the log and summary', async () => {
  const env = workflowEnv({ inputs: BASE });
  const t = testPorts(env, routes(() => json(403, {
    error: { code: 'QUOTA_EXCEEDED', message: 'internal quota detail', requestId: 'quota-request-test',
      details: { resource: 'apps', limit: 4, used: 4, requestUrl: '/internal/partner-id' } },
  })));
  assert.equal(await run(env, t.ports), 1);
  const log = t.reporter.lines.join('\n');
  assert.match(log, /::error::Workspace quota reached \(HTTP 403\)/);
  assert.match(t.reporter.summary, /Reason.*Workspace quota reached/);
  for (const output of [log, t.reporter.summary, t.reporter.outputs().message!]) {
    assert.match(output, /App quota reached \(4 of 4 used\).*Quotas/);
    assert.match(output, /quota-request-test/);
    assert.doesNotMatch(output, /Check that the token|internal quota detail|internal\/partner-id/);
  }
  assert.equal(t.reporter.outputs().outcome, 'failed');
});

test('an interrupted submission keeps the server request ID and does not encourage a duplicate deploy', async () => {
  const env = workflowEnv({ inputs: BASE });
  const t = testPorts(env, routes(() => new Response('<html>private upstream hostname</html>', {
    status: 502, headers: { 'X-Request-Id': 'response-lost' },
  })));
  assert.equal(await run(env, t.ports), 1);
  assert.match(t.reporter.outputs().message!, /did not confirm the request.*before resubmitting/);
  assert.match(t.reporter.summary, /Deployment result unconfirmed/);
  assert.match(t.reporter.summary, /Support request ID.*response-lost/);
  assert.doesNotMatch(t.reporter.summary + t.reporter.lines.join(' '), /private upstream hostname|failed to submit/i);
});
test('an accepted rollout identifies autoscaling and workload findings without printing private details', async () => {
  const env = workflowEnv({ inputs: { ...BASE, degraded_grace_seconds: '0' } });
  const diagnosticPath = `/api/v1/deploy/diagnostics?app=shop&environment=stage&deploymentId=${newDeployment}`;
  const t = testPorts(env, request => {
    if (request.method === 'POST') return json(200, { data: { success: true, appId: addressAppId, newImageTag: 'v42', deploymentId: newDeployment } });
    if (request.url.endsWith(diagnosticPath)) return json(200, { data: {
      observation: 'observed', reasons: ['AUTOSCALER_NOT_READY', 'OUT_OF_MEMORY', 'private provider text'],
      providerMessage: 'private upstream hostname', subjects: ['private-pod-name'],
    } }, { 'X-Request-Id': 'diagnostic-check' });
    if (request.url.endsWith(addressPath)) return json(200, { data: { routes: [] } });
    return Response.json({ data: { healthStatus: 'Degraded', syncStatus: 'Synced', imageTag: 'v42' } },
      { headers: { 'X-Request-Id': 'status-check' } });
  });
  assert.equal(await run(env, t.ports), 1);
  const outputs = t.reporter.outputs();
  assert.equal(outputs.deployment_id, newDeployment);
  assert.equal(outputs.outcome, 'failed');
  assert.match(t.reporter.summary, /Status check request ID.*status-check/);
  assert.match(t.reporter.summary, /Diagnostic request ID.*diagnostic-check/);
  assert.match(outputs.message!, /Diagnostic request ID.*diagnostic-check/);
  for (const text of [t.reporter.summary, outputs.message!, t.reporter.lines.join(' ')]) {
    assert.match(text, /Environment Health also reports.*autoscaler has not become ready.*ran out of memory/);
    assert.doesNotMatch(text, /private-pod-name|private provider text|private upstream hostname/);
  }
  assert.equal(t.requests.filter(request => request.url.endsWith(diagnosticPath)).length, 1);
});
test('a newer deployment is identified separately from a digest mismatch', async () => {
  const env = workflowEnv({ inputs: { ...BASE, image_digest: DIGEST_NEW } });
  const t = testPorts(env, request => {
    if (request.method === 'POST') return accepted({ appId: addressAppId, deploymentId: newDeployment });
    if (request.url.endsWith(addressPath)) return json(200, { data: { routes: [] } });
    if (new URL(request.url).searchParams.has('deploymentId')) return runtime(newDeployment, DIGEST_NEW, 'superseded');
    return healthy();
  });
  assert.equal(await run(env, t.ports), 1);
  assert.equal(t.reporter.outputs().health_status, 'Aborted');
  assert.match(t.reporter.summary, /A newer deployment replaced this rollout/);
  assert.doesNotMatch(t.reporter.outputs().message!, /does not match.*digest/i);
});

test('invalid startup grace from the API names the YAML setting in the annotation and summary', async () => {
  const env = workflowEnv({ inputs: BASE });
  const t = testPorts(env, routes(() => json(400, { error: {
    code: 'VALIDATION_ERROR', requestId: 'invalid-setting',
    details: [{ field: 'config.startupGracePeriod', message: 'provider-only value' }],
  } })));
  assert.equal(await run(env, t.ports), 1);
  const log = t.reporter.lines.join('\n');
  assert.match(log, /::error::Invalid startup_grace_seconds \(HTTP 400\)/);
  assert.match(t.reporter.summary, /whole number from 10 to 900/);
  assert.doesNotMatch(log + t.reporter.summary, /provider-only value/);
});

for (const previous of [
  { healthStatus: 'Healthy', imageTag: 'v42' },
  { healthStatus: 'Healthy', imageTag: 'v41', wait: '25' },
  { healthStatus: 'Healthy', imageTag: 'v41', imageTags: ['v41', 'v42'], awaitingPromotion: true, staged: true },
]) test(`a rejected configuration stays visible after ${previous.healthStatus}/${previous.imageTag}${previous.staged ? ' (staged)' : ''}`, async () => {
  const env = workflowEnv({ inputs: { ...BASE, ...(previous.wait ? { wait_timeout_seconds: previous.wait } : {}) } });
  const t = testPorts(env, request => {
    if (request.method === 'POST') return accepted({ appId: addressAppId, deploymentId: newDeployment, ...(previous.staged ? { staged: true } : {}) });
    if (request.url.includes('/deploy/diagnostics?')) return json(200, { data: {
      observation: 'observed', reasons: ['AUTOSCALER_CONFIGURATION_REJECTED'],
    } });
    if (request.url.endsWith(addressPath)) return json(200, { data: { routes: [] } });
    return json(200, { data: { ...previous, syncStatus: 'OutOfSync' } });
  });
  assert.equal(await run(env, t.ports), 1);
  assert.match(t.reporter.outputs().message!, /autoscaling configuration could not be applied/);
  assert.match(t.reporter.summary, /The release configuration was rejected|Rollout check timed out/);
  assert.equal(t.requests.filter(request => request.url.includes('/deploy/diagnostics?')).length, 1);
});

test('a diagnostic request ID is still recorded when no safe cause was available', async () => {
  const env = workflowEnv({ inputs: { ...BASE, degraded_grace_seconds: '0' } });
  const t = testPorts(env, request => {
    if (request.method === 'POST') return accepted();
    if (request.url.includes('/deploy/diagnostics?')) return json(200, { data: {
      observation: 'unavailable', reasons: [],
    } }, { 'X-Request-Id': 'diagnostic-unavailable' });
    return json(200, { data: { healthStatus: 'Degraded', syncStatus: 'Synced', imageTag: 'v42' } });
  });
  assert.equal(await run(env, t.ports), 1);
  assert.match(t.reporter.summary, /Diagnostic request ID.*diagnostic-unavailable/);
  assert.match(t.reporter.outputs().message!, /diagnostic-unavailable/);
});

test('scaling errors appear in the deploy summary and message with a safe next step', async () => {
  for (const [code, status, reason, next] of [
    ['SCALING_DEPLOY_IN_PROGRESS', 409, 'Another deployment is applying autoscaling settings', 'Wait for it to finish, then retry'],
    ['SCALING_CONFIG_CHANGED', 409, 'changed during deployment', 'Compare the latest settings'],
    ['SCALING_ROLLOUT_UNAVAILABLE', 409, 'apply autoscaling to this workload', 'Health'],
    ['SCALING_CONFIG_UNAVAILABLE', 503, 'confirm the saved autoscaling settings', 'Check Deployments'],
    ['SCALING_WRITE_FAILED', 502, 'confirm the autoscaling update', 'Check Deployments'],
  ] as const) {
    const env = workflowEnv({ inputs: BASE });
    const t = testPorts(env, routes(() => json(status, { error: { code, message: 'private upstream text', details: { trace: 'private diagnostics' } } },
      { 'X-Request-Id': 'scaling-req' })));
    assert.equal(await run(env, t.ports), 1);
    assert.equal(t.reporter.outputs().outcome, 'failed');
    for (const feedback of [t.reporter.lines.join('\n'), t.reporter.summary, t.reporter.outputs().message!]) {
      assert.ok(feedback.includes(reason));
      assert.ok(feedback.includes(next));
      assert.match(feedback, /scaling-req/);
      assert.doesNotMatch(feedback, /private upstream|private diagnostics/);
      if (status >= 500) assert.doesNotMatch(feedback, /nothing (?:was )?(?:changed|deployed)|safe to retry/i);
    }
    assert.equal(t.reporter.summary.includes('Deployment result unconfirmed'), status >= 500);
    assert.equal(t.requests.filter(request => request.method === 'POST').length, 1);
  }
});

test('a staged deploy over the plan quota says what to change for the instance beside live', async () => {
  const env = workflowEnv({ inputs: { ...BASE, strategy: 'staged' } });
  const t = testPorts(env, routes(() => json(400, { error: { code: 'PLAN_LIMIT_EXCEEDED', message: 'internal quota numbers', requestId: 'plan-limit' } })));
  assert.equal(await run(env, t.ports), 1);
  const message = t.reporter.outputs().message!;
  assert.match(message, /one more instance of live’s size beside live’s running instances.*deploy with strategy: direct/);
  assert.doesNotMatch(message + t.reporter.summary, /internal quota numbers/);
});

test('a staged deploy waits on the evidence for its own deployment and fails promptly when it fails', async () => {
  const stagedId = '44444444-4444-4444-8444-444444444444';
  const env = workflowEnv({ inputs: { ...BASE, strategy: 'staged' } });
  const t = testPorts(env, (request) => {
    const url = new URL(request.url);
    if (request.method === 'POST') return accepted({ appId: addressAppId, deploymentId: stagedId, staged: true });
    if (url.pathname === '/api/v1/apps') return json(200, { data: [] });
    if (url.pathname === '/api/v1/deploy/diagnostics') return json(200, { data: { observation: 'observed', reasons: [] } });
    if (url.searchParams.get('deploymentId') === stagedId) return json(200, { data: { healthStatus: 'Healthy', syncStatus: 'Synced', runtimeEvidence: {
      version: 1, appId: addressAppId, environment: 'stage', deploymentId: stagedId, phase: 'failed', reasonCode: 'RUNTIME_FAILED',
      expected: { imageDigest: DIGEST_NEW }, observed: null,
    } } });
    if (url.pathname.endsWith('/routes')) return json(200, { data: { routes: [] } });
    return json(200, { data: { healthStatus: 'Healthy', syncStatus: 'Synced', imageTag: 'v41', imageTags: ['v41', 'v42'], awaitingPromotion: false } });
  });
  assert.equal(await run(env, t.ports), 1);
  assert.equal(t.clock.elapsedMs(), 0);
  assert.equal(t.reporter.outputs().outcome, 'failed');
  assert.match(t.reporter.outputs().message!, /The staged version v42 failed for shop\/stage \(RUNTIME_FAILED\)/);
  assert.match(t.reporter.summary, /Live is unchanged/);
});

test('plan refusals name each verified quota in the annotation, log and job summary', async () => {
  const env = workflowEnv({ inputs: { ...BASE, strategy: 'staged' } });
  const cpu = { field: 'limits.cpu', requested: '2250m', limit: '2' };
  const t = testPorts(env, routes(() => json(400, { error: {
    code: 'PLAN_LIMIT_EXCEEDED', message: 'private diagnostic', requestId: 'quota-support',
    details: { ...cpu, pods: 5, fits: { cpuLimit: '350m', cpuRequest: '175m', memoryLimit: '755Mi', memoryRequest: '410Mi' }, violations: [cpu, { field: 'requests.memory', requested: '2304Mi', limit: '2Gi' },
      { field: 'private-field', requested: 3, limit: 1 }, { field: 'pods', requested: '9\n::warning::private', limit: 3 }] },
  } })));
  assert.equal(await run(env, t.ports), 1);
  const log = t.reporter.lines.join('\n');
  assert.match(log, /::error::Total CPU limit exceeded/);
  for (const out of [log, t.reporter.summary, t.reporter.outputs().message!]) {
    assert.match(out, /Total CPU limit exceeded. Required 2250 mCPU, allowed 2000 mCPU \(250 mCPU over\)/);
    assert.match(out, /Total memory request exceeded. Required 2304 MiB, allowed 2 GiB \(256 MiB over\)/);
    assert.match(out, /5 concurrent instances.*CPU limit 350 mCPU and memory request 410 MiB/);
    assert.match(out, /quota-support/);
    assert.doesNotMatch(out, /memory limit 755|CPU request 175|private-field|private diagnostic|::warning::private|Concurrent instances/);
  }
});

test('a deploy to a sleeping environment ends applied: outcome accepted, health Asleep, no address check and no healthy claim', async () => {
  const env = workflowEnv({ inputs: { ...BASE, strategy: 'direct' } });
  const deploymentId = '10000000-0000-4000-8000-000000000042';
  const asleep = () => json(200, { data: { healthStatus: 'Healthy', syncStatus: 'Synced', imageTag: 'unknown', imageTags: [], awaitingPromotion: false, asleep: true, asleepImageTag: 'v42', asleepDeploymentId: deploymentId } });
  const t = testPorts(env, (request) => {
    if (request.method === 'POST') return accepted({ appId: addressAppId, deploymentId });
    if (request.url.endsWith(addressPath)) return json(200, { data: { routes: [
      domainRoute('store.opsbay.app', { addressKind: 'platform' }),
    ] } });
    return asleep();
  });
  const probes: string[] = [];
  assert.equal(await run(env, t.ports, async (host) => {
    probes.push(host);
    return { status: 'live', httpStatus: 200 };
  }), 0);
  assert.deepEqual(probes, []);
  const out = t.reporter.outputs();
  assert.equal(out.outcome, 'accepted');
  assert.equal(out.health_status, 'Asleep');
  assert.equal(out.default_url, 'https://store.opsbay.app/');
  assert.equal(out.default_url_status, 'not_checked');
  assert.match(out.message!, /asleep.*starts v42 on the next request/);
  assert.doesNotMatch(t.reporter.lines.join('\n'), /Deployment healthy|Live at /);
  assert.match(t.reporter.summary, /Deployment applied · environment asleep/);
});
