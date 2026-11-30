import { test } from 'node:test';
import assert from 'node:assert/strict';
import { INPUTS, run } from '../src/promote/main.ts';
import { json, testPorts, workflowEnv, type RouteHandler } from './helpers.ts';

const BASE = { api_url: 'https://api.opsbay.cloud', token: 'sample-token' };
const CROSS = { ...BASE, mode: 'copy', source_environment: 'stage', target_environment: 'prod' };
const STAGED = { ...BASE, mode: 'confirm', target_environment: 'prod', staged_image_tag: 'v42' };

const promoted = (extra: Record<string, unknown> = {}) => json(200, {
  data: { success: true, namespace: 'acme-shop-prod', gitCommitSha: 'e'.repeat(40), previousImageTag: 'v41', newImageTag: 'v42', message: 'Promoted stage → prod', ...extra },
});
const status = (health: string, extra: Record<string, unknown> = {}) => () => json(200, { data: { healthStatus: health, syncStatus: 'Synced', imageTag: 'v42', imageTags: ['v42'], awaitingPromotion: null, ...extra } });

function routes(posts: Array<() => Response>, polls: Array<() => Response> = [status('Healthy')]): RouteHandler {
  let p = 0;
  let g = 0;
  return (request) => (request.method === 'POST' ? posts[Math.min(p++, posts.length - 1)]!() : polls[Math.min(g++, polls.length - 1)]!());
}

test('INPUTS lists every input the action reads', () => {
  assert.deepEqual([...INPUTS].sort(), ['api_url', 'app', 'degraded_grace_seconds', 'mode', 'source_environment', 'staged_image_tag', 'target_environment', 'token', 'wait_for_healthy', 'wait_timeout_seconds']);
});

test('cross-environment promote sends the promote body, waits in the target and succeeds', async () => {
  const env = workflowEnv({ inputs: CROSS });
  const t = testPorts(env, routes([promoted]));
  assert.equal(await run(env, t.ports), 0);
  assert.deepEqual(t.requests[0]!.body, {
    action: 'promote', app: 'shop', from_environment: 'stage', environment: 'prod', image_tag: 'ignored',
    repo_url: 'https://github.com/acme/shop', workflow_run_url: 'https://github.com/acme/shop/actions/runs/4242', source_ref: 'main', triggered_by: 'octocat',
  });
  assert.equal(t.requests[0]!.headers['x-platform-action'], 'promote/dev');
  assert.equal(t.requests[1]!.url, 'https://api.opsbay.cloud/api/v1/deploy/status?app=shop&environment=prod');
  const out = t.reporter.outputs();
  assert.equal(out.outcome, 'healthy');
  assert.equal(out.image_tag, 'v42');
  assert.equal(out.previous_image_tag, 'v41');
  assert.equal(out.namespace, undefined);
  assert.equal(out.git_commit_sha, undefined);
  assert.equal(out.health_status, 'Healthy');
  assert.equal(out.message, 'Promoted stage → prod');
  assert.match(t.reporter.lines.join('\n'), /Opsbay Promote v/);
  assert.match(t.reporter.lines.join('\n'), /Promoting +shop:v42/);
});

test('a copy always goes live: awaitingPromotion in the target never ends the wait as promotion-required', async () => {
  const env = workflowEnv({ inputs: CROSS });
  const t = testPorts(env, routes([promoted], [status('Progressing', { awaitingPromotion: true }), status('Healthy')]));
  assert.equal(await run(env, t.ports), 0);
  assert.equal(t.reporter.outputs().outcome, 'healthy');
  assert.equal(t.reporter.outputs().health_status, 'Healthy');
});

test('cross-environment: no wait when disabled or when no tag was reported; the placeholder tag is dropped', async () => {
  const noWaitEnv = workflowEnv({ inputs: { ...CROSS, wait_for_healthy: 'false' } });
  const noWait = testPorts(noWaitEnv, routes([promoted]));
  assert.equal(await run(noWaitEnv, noWait.ports), 0);
  assert.equal(noWait.requests.length, 1);
  assert.equal(noWait.reporter.outputs().outcome, 'accepted');

  const noTagEnv = workflowEnv({ inputs: CROSS });
  const noTag = testPorts(noTagEnv, routes([() => promoted({ newImageTag: 'ignored' })]));
  assert.equal(await run(noTagEnv, noTag.ports), 0);
  assert.equal(noTag.requests.length, 1);
  assert.equal(noTag.reporter.outputs().outcome, 'accepted');
  assert.equal(noTag.reporter.outputs().image_tag, '');
  assert.ok(noTag.reporter.lines.includes('::notice::Opsbay did not return the promoted image tag. Follow the rollout in Deployments for shop/prod.'));
});

test('a cross-environment wait that degrades fails the step', async () => {
  const env = workflowEnv({ inputs: { ...CROSS, degraded_grace_seconds: '0' } });
  const t = testPorts(env, routes([promoted], [status('Degraded')]));
  assert.equal(await run(env, t.ports), 1);
  assert.equal(t.reporter.outputs().outcome, 'failed');
});

test('confirm requires staged_image_tag and target_environment before anything is sent', async () => {
  const noTagEnv = workflowEnv({ inputs: { ...BASE, mode: 'confirm', target_environment: 'prod' } });
  const noTag = testPorts(noTagEnv, routes([promoted]));
  assert.equal(await run(noTagEnv, noTag.ports), 1);
  assert.equal(noTag.requests.length, 0);
  assert.ok(noTag.reporter.lines.includes("::error::staged_image_tag is required to promote the Staged version"));
  const noEnvEnv = workflowEnv({ inputs: { ...BASE, mode: 'confirm', staged_image_tag: 'v42' } });
  const noEnv = testPorts(noEnvEnv, routes([promoted]));
  assert.equal(await run(noEnvEnv, noEnv.ports), 1);
  assert.ok(noEnv.reporter.lines.includes('::error::Missing required input: target_environment'));
});

test('promotion rejects an invalid mode or a mixed input combination before contacting Opsbay', async () => {
  for (const [inputs, message] of [
    [{ ...CROSS, mode: '' }, 'Missing required input: mode'],
    [{ ...CROSS, mode: 'other' }, 'mode must be copy or confirm'],
    [{ ...CROSS, source_environment: '' }, 'Missing required input: source_environment'],
    [{ ...CROSS, staged_image_tag: 'v42' }, 'staged_image_tag is only used with mode: confirm'],
    [{ ...STAGED, source_environment: 'stage' }, 'source_environment is only used with mode: copy'],
  ] as const) {
    const env = workflowEnv({ inputs });
    const t = testPorts(env, routes([promoted]));
    assert.equal(await run(env, t.ports), 1);
    assert.deepEqual(t.requests, []);
    assert.equal(t.reporter.outputs().outcome, 'failed');
    assert.ok(t.reporter.lines.includes(`::error::${message}`));
  }
});

test('staged promotion refuses a reserved tag without submitting a promotion', async () => {
  const env = workflowEnv({ inputs: { ...STAGED, staged_image_tag: 'ignored' } });
  const t = testPorts(env, routes([promoted]));
  assert.equal(await run(env, t.ports), 1);
  assert.equal(t.requests.length, 0);
  assert.equal(t.reporter.outputs().outcome, 'failed');
});

test('staged promotion sends promote-staged with the required image tag and waits until that tag is live', async () => {
  const env = workflowEnv({ inputs: STAGED });
  const done = () => json(200, { data: { success: true, namespace: 'acme-shop-prod', gitCommitSha: 'e'.repeat(40), previousImageTag: 'v41', newImageTag: 'v42', message: 'Promoted', note: 'WARNING: analysis skipped' } });
  const t = testPorts(env, routes([done], [status('Healthy', { imageTag: 'v41', imageTags: ['v41'] }), status('Progressing'), status('Healthy')]));
  assert.equal(await run(env, t.ports), 0);
  assert.deepEqual(t.requests[0]!.body, {
    action: 'promote-staged', app: 'shop', environment: 'prod', image_tag: 'v42',
    repo_url: 'https://github.com/acme/shop', workflow_run_url: 'https://github.com/acme/shop/actions/runs/4242', source_ref: 'main', triggered_by: 'octocat',
  });
  assert.equal(t.requests.length, 4);
  const out = t.reporter.outputs();
  assert.equal(out.outcome, 'healthy');
  assert.ok(!Object.keys(out).some((name) => name.includes('overrides')));
  assert.equal(out.image_tag, 'v42');
  assert.equal(out.health_status, 'Healthy');
  assert.match(t.reporter.summary, /Staged version promoted and reported healthy/);
  assert.ok(t.reporter.lines.includes('::warning::Promotion shop/prod · image v42: Opsbay reported a warning. Check the deployment in the portal.'));
  assert.ok(t.reporter.lines.includes('  [20s] New image reported Healthy / Synced'));
});

test('staged promotion without waiting ends as accepted after one request', async () => {
  const env = workflowEnv({ inputs: { ...STAGED, wait_for_healthy: 'false' } });
  const t = testPorts(env, routes([promoted]));
  assert.equal(await run(env, t.ports), 0);
  assert.equal(t.requests.length, 1);
  assert.equal((t.requests[0]!.body as Record<string, unknown>).image_tag, 'v42');
  assert.equal(t.reporter.outputs().outcome, 'accepted');
});

for (const [code, hint] of [
  ['STAGED_VERSION_MISMATCH', '  The requested tag (v42)'],
  ['NO_STAGED_VERSION', '  No version waits on the Staged address.'],
  ['STAGED_IMAGE_UNAVAILABLE', '  The waiting version’s image is no longer in the registry'],
] as const) test(`staged refusal ${code} is explained once and never retried`, async () => {
  const env = workflowEnv({ inputs: STAGED });
  const t = testPorts(env, routes([() => json(409, { error: { code, message: 'refused' } })]));
  assert.equal(await run(env, t.ports), 1);
  assert.equal(t.requests.length, 1);
  assert.ok(t.reporter.lines.includes('::error::Promotion failed (HTTP 409)'));
  assert.ok(t.reporter.lines.some((l) => l.startsWith(hint)), code);
  assert.equal(t.reporter.outputs().outcome, 'failed');
});

test('a staged promotion whose wait does not finish reports that the accepted rollout needs attention', async () => {
  const env = workflowEnv({ inputs: { ...STAGED, wait_timeout_seconds: '20' } });
  const t = testPorts(env, routes([() => json(200, { data: { success: true, newImageTag: null, message: 'started' } })], [status('Progressing')]));
  assert.equal(await run(env, t.ports), 1);
  assert.equal(t.reporter.outputs().image_tag, 'v42');
  assert.ok(t.reporter.lines.includes('::error::Rollout check timed out after 20s for shop/prod · expected v42 · last reported v42 · Progressing / Synced'));
  assert.match(t.reporter.summary, /Reason.*Rollout check timed out/);
  assert.match(t.reporter.outputs().message!, /accepted the request.*before retrying/);
});

test('held for approval ends with outcome=approval-required', async () => {
  const env = workflowEnv({ inputs: CROSS });
  const t = testPorts(env, routes([() => json(202, { approvalRequired: true, approvalId: 'appr-3', message: 'prod is gated' })]));
  assert.equal(await run(env, t.ports), 0);
  const out = t.reporter.outputs();
  assert.equal(out.outcome, 'approval-required');
  assert.equal(out.approval_id, 'appr-3');
  assert.equal(out.message, 'prod is gated');
});

const appIdWithAddresses = '00000000-0000-4000-8000-000000000123';
const targetAddresses = `/api/v1/apps/${appIdWithAddresses}/environments/prod/routes?redirectLimit=0`;
const stable = { path: '/', access: 'public', target: { type: 'app', service: 'stable' }, served: 'committed' };
const addresses = () => json(200, { data: { routes: [
  { ...stable, host: 'shop.opsbay.app', addressKind: 'platform', certificate: { state: 'not_tracked' } },
  { ...stable, host: 'shop.example.com', addressKind: 'domain', certificate: { state: 'active' } },
  { ...stable, host: 'dns.example.com', addressKind: 'domain', served: 'not_committed', certificate: { state: 'awaiting_dns' } },
  { ...stable, host: 'cert.example.com', addressKind: 'domain', served: 'not_committed', certificate: { state: 'pending' } },
] } });

test('Staged promotion and cross-environment Promote report HTTPS for the target addresses', async () => {
  for (const inputs of [STAGED, CROSS]) {
    const env = workflowEnv({ inputs });
    const t = testPorts(env, (request) => {
      if (request.method === 'POST') return promoted({ appId: appIdWithAddresses });
      return request.url.endsWith(targetAddresses) ? addresses() : status('Healthy')();
    });
    const seen: string[] = [];
    assert.equal(await run(env, t.ports, async (host) => {
      seen.push(host);
      return { status: 'live', httpStatus: 200 };
    }), 0);
    assert.deepEqual(seen, ['shop.opsbay.app', 'shop.example.com']);
    assert.equal(t.reporter.outputs().default_url, 'https://shop.opsbay.app/');
    assert.equal(t.reporter.outputs().default_url_status, 'live');
    assert.deepEqual(JSON.parse(t.reporter.outputs().domains!), [
      { url: 'https://shop.example.com/', status: 'live', http_status: 200 },
      { url: 'https://dns.example.com/', status: 'waiting_for_dns' },
      { url: 'https://cert.example.com/', status: 'waiting_for_certificate' },
    ]);
    assert.equal(t.reporter.lines.filter((line) => line.includes('https://shop.opsbay.app/')).length, 1);
    assert.equal(t.reporter.lines.at(-1), '✓ Live at https://shop.opsbay.app/ · HTTPS 200');
    assert.match(t.reporter.summary, /Your domains\*\*\n  - \[https:\/\/shop\.example\.com\//);
    assert.match(t.reporter.summary, /Waiting for certificate/);
  }
});

test('Promote returns addresses without a Live verdict for an unchecked or unfinished rollout', async () => {
  for (const waitForHealthy of ['false', 'true']) {
    const env = workflowEnv({ inputs: { ...CROSS, wait_for_healthy: waitForHealthy, wait_timeout_seconds: '20' } });
    const t = testPorts(env, (request) => {
      if (request.method === 'POST') return promoted({ appId: appIdWithAddresses });
      return request.url.endsWith(targetAddresses) ? addresses() : status('Progressing', { awaitingPromotion: true })();
    });
    assert.equal(await run(env, t.ports, async () => assert.fail('HTTPS was checked on an unconfirmed rollout')), waitForHealthy === 'true' ? 1 : 0);
    assert.equal(t.reporter.outputs().default_url_status, 'not_checked');
    assert.equal(t.reporter.outputs().outcome, waitForHealthy === 'true' ? 'failed' : 'accepted');
  }
});

const PROMOTION_ID = '33333333-3333-4333-8333-333333333333';
const PROMOTED_DIGEST = `sha256:${'c'.repeat(64)}`;
const LIVE_DIGEST = `sha256:${'d'.repeat(64)}`;
const evidence = (phase: string, digest: string | null, expected = PROMOTED_DIGEST) => json(200, { data: { runtimeEvidence: {
  version: 1, appId: appIdWithAddresses, environment: 'prod', deploymentId: PROMOTION_ID, phase,
  reasonCode: phase === 'running' ? 'RUNTIME_VERIFIED' : 'WORKLOAD_PENDING',
  expected: { imageDigest: expected }, observed: digest ? { imageDigest: digest, readyPods: 1 } : null,
} } }, { 'X-Request-Id': 'runtime-read' });

/** A confirm promotion whose plain status already lists the promoted tag (it ran beside live) as Healthy. */
function confirmRoutes(runtime: Array<() => Response>): RouteHandler {
  let reads = 0;
  return (request) => {
    if (request.method === 'POST') return promoted({ appId: appIdWithAddresses, deploymentId: PROMOTION_ID, newImageDigest: PROMOTED_DIGEST });
    if (request.url.endsWith(targetAddresses)) return addresses();
    if (new URL(request.url).searchParams.has('deploymentId')) return runtime[Math.min(reads++, runtime.length - 1)]!();
    return status('Healthy', { imageTag: 'v41', imageTags: ['v41', 'v42'] })();
  };
}

test('confirm promotion is healthy only once live runs the promoted digest', async () => {
  const env = workflowEnv({ inputs: STAGED });
  const t = testPorts(env, confirmRoutes([() => evidence('pending', null), () => evidence('running', PROMOTED_DIGEST)]));
  const seen: string[] = [];
  assert.equal(await run(env, t.ports, async (host) => { seen.push(host); return { status: 'live', httpStatus: 200 }; }), 0);
  assert.equal(t.clock.elapsedMs(), 10_000);
  assert.equal(t.reporter.outputs().outcome, 'healthy');
  assert.deepEqual(seen, ['shop.opsbay.app', 'shop.example.com']);
  assert.ok(t.requests.some((request) => request.url.endsWith(`deploy/status?app=shop&environment=prod&deploymentId=${PROMOTION_ID}`)));
  assert.match(t.reporter.summary, /Staged version promoted and running live/);
  assert.match(t.reporter.summary, /Runtime image\*\* Digest verified/);
  assert.match(t.reporter.summary, new RegExp(`Image digest\\*\\* ${PROMOTED_DIGEST}`));
  assert.ok(t.reporter.lines.includes('  [0s] New image reported healthy · waiting to verify the running digest'));
});

test('confirm promotion fails when live runs another digest or the promotion was replaced', async () => {
  for (const [answer, message] of [
    [() => evidence('running', LIVE_DIGEST, LIVE_DIGEST), /does not match the requested digest/],
    [() => evidence('superseded', null), /A newer deployment replaced this rollout/],
  ] as const) {
    const env = workflowEnv({ inputs: STAGED });
    const t = testPorts(env, confirmRoutes([answer]));
    assert.equal(await run(env, t.ports, async () => assert.fail('HTTPS was checked on an unverified promotion')), 1);
    assert.equal(t.reporter.outputs().outcome, 'failed');
    assert.match(t.reporter.outputs().message!, message);
  }
});

test('confirm promotion without runtime evidence keeps the reported health and skips the HTTPS verdict', async () => {
  const env = workflowEnv({ inputs: STAGED });
  const t = testPorts(env, confirmRoutes([() => json(200, { data: { healthStatus: 'Healthy', syncStatus: 'Synced' } })]));
  assert.equal(await run(env, t.ports, async () => assert.fail('HTTPS was checked on an unverified promotion')), 0);
  assert.equal(t.reporter.outputs().outcome, 'healthy');
  assert.match(t.reporter.summary, /Promoted digest not verified/);
  assert.ok(t.reporter.lines.includes('Rollout reported healthy. Opsbay could not verify the promoted image digest in the running instance.'));
});

test('a copy is not digest-verified even when Opsbay returns a digest', async () => {
  const env = workflowEnv({ inputs: CROSS });
  const t = testPorts(env, routes([() => promoted({ appId: appIdWithAddresses, deploymentId: PROMOTION_ID, newImageDigest: PROMOTED_DIGEST })]));
  assert.equal(await run(env, t.ports), 0);
  assert.ok(t.requests.every((request) => !request.url.includes('deploymentId=')));
});

test('copy and confirm promotion into a sleeping environment end applied without probing', async () => {
  for (const inputs of [CROSS, STAGED]) {
    const env = workflowEnv({ inputs });
    const t = testPorts(env, (request) => {
      if (request.method === 'POST') return promoted({ appId: appIdWithAddresses, deploymentId: PROMOTION_ID, newImageDigest: PROMOTED_DIGEST });
      if (request.url.endsWith(targetAddresses)) return addresses();
      // Only this scope read contains sleep evidence; an exact-ID runtime read would not.
      assert.equal(request.url, 'https://api.opsbay.cloud/api/v1/deploy/status?app=shop&environment=prod');
      return status('Healthy', { imageTag: 'unknown', imageTags: [], asleep: true, asleepImageTag: 'v42', asleepDeploymentId: PROMOTION_ID })();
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
    assert.equal(out.default_url, 'https://shop.opsbay.app/');
    assert.equal(out.default_url_status, 'not_checked');
    assert.match(out.message!, /asleep.*starts v42 on the next request/);
    assert.doesNotMatch(t.reporter.lines.join('\n'), /reported healthy|Live at /);
  }
});
