import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApiClient } from '../src/core/api.ts';
import { waitForRollout, type WaitResult, type WaitTarget } from '../src/core/wait.ts';
import { captureReporter, fakeClock, fakeFetch, json, text } from './helpers.ts';

const DEPLOYMENT_ID = '10000000-0000-4000-8000-000000000042';
const PREVIOUS_DEPLOYMENT_ID = '10000000-0000-4000-8000-000000000041';

type Status = { health?: string; sync?: string; tag?: string; tags?: string[]; awaiting?: boolean | null; asleep?: boolean; asleepTag?: string | null; asleepDeploymentId?: string | null } | { http: number; body?: unknown } | 'html';

function status(s: Status): Response {
  if (s === 'html') return text(200, '<html>');
  if ('http' in s) return json(s.http, s.body ?? { error: { code: 'E', message: 'm' } });
  return json(200, { data: { healthStatus: s.health ?? 'Progressing', syncStatus: s.sync ?? 'Synced', imageTag: s.tag ?? 'v2', imageTags: s.tags ?? [s.tag ?? 'v2'], awaitingPromotion: s.awaiting ?? null,
    ...(s.asleep === undefined ? {} : { asleep: s.asleep, asleepImageTag: s.asleepTag ?? null, asleepDeploymentId: s.asleepDeploymentId }) } });
}

async function run(sequence: Status[], options: { target?: WaitTarget; timeout?: number; degradedGrace?: number; stagedUrl?: string; deploymentId?: string } = {}) {
  const c = captureReporter();
  const clock = fakeClock();
  const f = fakeFetch((_request, index) => status(sequence[Math.min(index, sequence.length - 1)]!));
  const api = createApiClient({ origin: 'https://api.opsbay.cloud', token: 't', action: 'deploy', reporter: c.reporter, fetcher: f.fetch, falseOutputs: ['healthy'] });
  const result = await waitForRollout({
    app: 'shop', environment: 'prod', imageTag: 'v2', timeoutSeconds: options.timeout ?? 900, degradedGraceSeconds: options.degradedGrace ?? 60,
    target: options.target ?? 'live', ...(options.stagedUrl ? { stagedUrl: options.stagedUrl } : {}),
    ...(options.deploymentId === undefined ? {} : { deploymentId: options.deploymentId }),
  }, { api, reporter: c.reporter, now: clock.now, sleep: clock.sleep });
  return { result, c, clock, requests: f.requests };
}

function expect(result: WaitResult, healthy: WaitResult['healthy'], healthStatus: string, exitCode: 0 | 1): void {
  assert.equal(result.healthy, healthy);
  assert.equal(result.healthStatus, healthStatus);
  assert.equal(result.exitCode, exitCode);
}

test('the status URL encodes app and environment and asks the API softly', async () => {
  const { requests } = await run([{ health: 'Healthy' }]);
  assert.equal(requests[0]!.url, 'https://api.opsbay.cloud/api/v1/deploy/status?app=shop&environment=prod');
});

test('Healthy and Synced on the requested tag succeeds; another tag first is only waited for', async () => {
  const { result, c, clock } = await run([{ health: 'Healthy', sync: 'OutOfSync', tag: 'v1', tags: ['v1'] }, { health: 'Progressing', tag: 'v1', tags: ['v1', 'v2'] }, { health: 'Healthy' }]);
  expect(result, 'true', 'Healthy', 0);
  assert.equal(result.syncStatus, 'Synced');
  assert.equal(clock.elapsedMs(), 20_000);
  assert.ok(c.lines.includes('  [0s] Waiting for deployment settings to sync · environment health Healthy'));
  assert.ok(c.lines.includes('  [10s] New image detected · rollout Progressing · settings sync Synced'));
  assert.ok(c.lines.some((l) => l.startsWith('  [20s] New image reported Healthy / Synced')));
  assert.doesNotMatch(c.lines.join('\n'), /::stop-commands::|::group::/);
});

test('Healthy but OutOfSync succeeds after the sync grace with a drift note', async () => {
  const { result, c, clock } = await run([{ health: 'Healthy', sync: 'OutOfSync' }]);
  expect(result, 'true', 'Healthy', 0);
  assert.equal(result.syncStatus, 'OutOfSync');
  assert.equal(clock.elapsedMs(), 30_000);
  assert.ok(c.lines.some((l) => l.includes('sync still OutOfSync. Check the environment')));
});

test('Degraded on the tag past the grace fails with that status; a recovery resets the streak', async () => {
  const failed = await run([{ health: 'Degraded', sync: 'OutOfSync' }], { degradedGrace: 25 });
  expect(failed.result, 'false', 'Degraded', 1);
  assert.equal(failed.result.syncStatus, 'OutOfSync');
  assert.ok(failed.c.lines.some((l) => l.startsWith('::error::Application health Degraded on requested image tag v2 for 25s')));
  const recovered = await run([{ health: 'Degraded' }, { health: 'Degraded' }, { health: 'Healthy' }], { degradedGrace: 60 });
  expect(recovered.result, 'true', 'Healthy', 0);
  assert.ok(recovered.c.lines.some((l) => l.includes('Allowing 60s for the environment to recover.')));
});

test('Missing is treated like Degraded', async () => {
  const { result } = await run([{ health: 'Missing' }], { degradedGrace: 0 });
  expect(result, 'false', 'Missing', 1);
});

test('a tag that was reported and then disappears under Degraded is Aborted', async () => {
  const { result, c } = await run([{ health: 'Progressing' }, { health: 'Degraded', tag: 'v1', tags: ['v1'] }]);
  expect(result, 'false', 'Aborted', 1);
  assert.ok(c.lines.some((l) => l.startsWith('::error::The previously observed image tag v2 is no longer reported and application health is Degraded (now: v1)')));
});

test('staged target: the waiting tag is promotion-ready once Opsbay reports awaitingPromotion and the commit synced', async () => {
  const ready = await run([
    { health: 'Healthy', tag: 'v1', tags: ['v1'], awaiting: false },
    { health: 'Healthy', tag: 'v1', tags: ['v1', 'v2'], awaiting: false },
    { health: 'Healthy', tag: 'v1', tags: ['v1', 'v2'], awaiting: true },
  ], { target: 'staged', stagedUrl: 'https://staged-shop-prod.example' });
  expect(ready.result, 'staged', 'Staged', 0);
  assert.equal(ready.clock.elapsedMs(), 20_000);
  assert.ok(ready.c.lines.some((l) => l.includes('Setting up the staged version')));
  assert.ok(ready.c.lines.some((l) => l.includes('Staged version detected · starting beside live')));
  assert.ok(ready.c.lines.some((l) => l.startsWith('Staged version ready for review — v2 waits for promotion. Live still serves the current release.')));
  assert.ok(ready.c.lines.includes('Staged address  https://staged-shop-prod.example/'));
  const unsynced = await run([{ health: 'Healthy', sync: 'OutOfSync', tag: 'v1', tags: ['v1', 'v2'], awaiting: true }], { target: 'staged' });
  expect(unsynced.result, 'staged', 'Staged', 0);
  assert.equal(unsynced.clock.elapsedMs(), 30_000);
});

test('staged target: the live version healthy with the waiting tag listed is never reported as a live success', async () => {
  const { result, c } = await run([{ health: 'Healthy', tag: 'v1', tags: ['v1', 'v2'], awaiting: false }], { target: 'staged', timeout: 25 });
  expect(result, 'false', 'Timeout', 1);
  assert.match(result.failure!.hint!, /did not become ready to promote in time\. Live is unchanged/);
  assert.ok(!c.lines.some((l) => l.includes('image reported Healthy / Synced')));
});

test('staged target: a waiting tag that disappears was replaced or aborted', async () => {
  const { result, c } = await run([{ health: 'Healthy', tag: 'v1', tags: ['v1', 'v2'], awaiting: false }, { health: 'Healthy', tag: 'v1', tags: ['v1', 'v3'], awaiting: false }], { target: 'staged' });
  expect(result, 'false', 'Aborted', 1);
  assert.ok(c.lines.some((l) => l.startsWith('::error::The staged version v2 is no longer reported for shop/prod')));
});

test('live target: awaitingPromotion does not end the wait; Suspended live health is waited through', async () => {
  const { result } = await run([{ health: 'Suspended', awaiting: true }, { health: 'Progressing', awaiting: true }, { health: 'Healthy', awaiting: false }]);
  expect(result, 'true', 'Healthy', 0);
});

test('live target: another tag in a non-Healthy state is waited for', async () => {
  const { result, c } = await run([{ health: 'Suspended', tag: 'v1', tags: ['v1'] }, { health: 'Healthy' }]);
  expect(result, 'true', 'Healthy', 0);
  assert.ok(c.lines.some((l) => l.includes('Settings synced · waiting for the new image')));
});

test('status answers that cannot succeed end the wait: 401, 403, 404, 400', async () => {
  expect((await run([{ http: 401 }])).result, 'false', 'Unauthorized', 1);
  expect((await run([{ http: 403 }])).result, 'false', 'Unauthorized', 1);
  const notFound = await run([{ http: 404, body: { error: { message: 'no such app' } } }]);
  expect(notFound.result, 'false', 'NotFound', 1);
  assert.ok(notFound.c.lines.some((l) => l.includes('Opsbay could not find shop/prod (HTTP 404)')));
  expect((await run([{ http: 400 }])).result, 'false', 'Invalid', 1);
});

test('429 retries after a double interval, 5xx and non-JSON retry after one interval', async () => {
  const { result, c, clock } = await run([{ http: 429 }, { http: 503 }, 'html', { health: 'Healthy' }]);
  expect(result, 'true', 'Healthy', 0);
  assert.deepEqual(clock.sleeps, [20_000, 10_000, 10_000]);
  assert.ok(c.lines.includes('  [0s] Opsbay is rate limiting status checks (HTTP 429) · retry in 20s'));
  assert.ok(c.lines.includes('  [20s] Rollout status unavailable (HTTP 503) · retry in 10s'));
  assert.ok(c.lines.includes('  [30s] Rollout status unavailable (HTTP 200) · retry in 10s'));
});

test('timeout reports what was last seen and explains an unobserved tag', async () => {
  const { result, c } = await run([{ health: 'Progressing', tag: 'v1', tags: ['v1'] }], { timeout: 25 });
  expect(result, 'false', 'Timeout', 1);
  assert.ok(c.lines.some((l) => l === '::error::Rollout check timed out after 25s for shop/prod · expected v2 · last reported v1 · Progressing / Synced'));
  assert.match(result.failure!.hint!, /did not report the requested image/);
  assert.ok(c.lines.some((l) => l.startsWith('::warning::wait_timeout_seconds=25s is below the combined grace periods (120s)')));
  const silent = await run([{ http: 500 }], { timeout: 15 });
  assert.match(silent.result.failure!.hint!, /The last status check could not be read/);
});

test('matches the requested image when status reports a single tag', async () => {
  const c = captureReporter();
  const clock = fakeClock();
  const f = fakeFetch(() => json(200, { data: { healthStatus: 'Healthy', syncStatus: 'Synced', imageTag: 'v2' } }));
  const api = createApiClient({ origin: 'https://api.opsbay.cloud', token: 't', action: 'deploy', reporter: c.reporter, fetcher: f.fetch, falseOutputs: [] });
  const result = await waitForRollout({ app: 'shop', environment: 'prod', imageTag: 'v2', timeoutSeconds: 900, degradedGraceSeconds: 60, target: 'live' }, { api, reporter: c.reporter, now: clock.now, sleep: clock.sleep });
  expect(result, 'true', 'Healthy', 0);
});

test('unchanged rollout status is reported at 30-second intervals', async () => {
  const { c } = await run([{ health: 'Progressing' }], { timeout: 65 });
  const progress = c.lines.filter((line) => line.includes('New image detected'));
  assert.deepEqual(progress.map((line) => line.trim().split(' ')[0]), ['[0s]', '[30s]', '[60s]']);
});

const STAGED_ID = '22222222-2222-4222-8222-222222222222';
const STAGED_APP = '11111111-1111-4111-8111-111111111111';
type Evidence = { phase: string; reason?: string } | { http: number } | 'absent';

/** A staged wait with a deployment id: evidence reads (deploymentId set) and legacy reads answer separately. */
async function runStaged(evidence: Evidence[], legacy: Status[] = [{ health: 'Healthy', tag: 'v1', tags: ['v1'], awaiting: false }], timeout = 900) {
  const c = captureReporter();
  const clock = fakeClock();
  let evidenceReads = 0;
  let legacyReads = 0;
  const f = fakeFetch((request) => {
    const url = new URL(request.url);
    if (url.pathname === '/api/v1/deploy/diagnostics') return json(200, { data: { observation: 'observed', reasons: ['CRASH_LOOP'] } });
    if (!url.searchParams.has('deploymentId')) return status(legacy[Math.min(legacyReads++, legacy.length - 1)]!);
    const e = evidence[Math.min(evidenceReads++, evidence.length - 1)]!;
    if (e === 'absent') return json(200, { data: { healthStatus: 'Healthy', syncStatus: 'Synced', imageTag: 'v1', imageTags: ['v1'], awaitingPromotion: null } });
    if ('http' in e) return json(e.http, { error: { code: 'E', message: 'm' } });
    return json(200, { data: { healthStatus: 'Healthy', syncStatus: 'Synced', imageTag: 'v1', imageTags: ['v1'], awaitingPromotion: null,
      runtimeEvidence: { version: 1, deploymentId: STAGED_ID, appId: STAGED_APP, environment: 'prod', phase: e.phase, reasonCode: e.reason ?? 'WORKLOAD_PENDING',
        expected: { imageDigest: null, gitopsSha: null, sourceSha: null }, observedAt: '2026-11-22T00:00:00.000Z', observed: null } } }, { 'X-Request-Id': 'evidence-read' });
  });
  const api = createApiClient({ origin: 'https://api.opsbay.cloud', token: 't', action: 'deploy', reporter: c.reporter, fetcher: f.fetch, falseOutputs: [] });
  const result = await waitForRollout({
    app: 'shop', appId: STAGED_APP, deploymentId: STAGED_ID, environment: 'prod', imageTag: 'v2', timeoutSeconds: timeout, degradedGraceSeconds: 60, target: 'staged',
  }, { api, reporter: c.reporter, now: clock.now, sleep: clock.sleep });
  return { result, c, clock, requests: f.requests };
}

test('staged evidence: needs-promotion ends the wait with the staged result, asking for the exact deployment', async () => {
  const { result, c, clock, requests } = await runStaged([{ phase: 'pending' }, { phase: 'needs-promotion', reason: 'PROMOTION_REQUIRED' }]);
  expect(result, 'staged', 'Staged', 0);
  assert.equal(clock.elapsedMs(), 10_000);
  assert.equal(requests[0]!.url, `https://api.opsbay.cloud/api/v1/deploy/status?app=shop&environment=prod&deploymentId=${STAGED_ID}`);
  assert.ok(requests.every((request) => new URL(request.url).searchParams.has('deploymentId')));
  assert.ok(c.lines.includes('  [0s] Staged version starting beside live · WORKLOAD_PENDING · settings sync Synced'));
  assert.ok(c.lines.some((l) => l.startsWith('Staged version ready for review — v2 waits for promotion.')));
});

test('staged evidence: a failed staged version fails promptly with the reason and diagnostics', async () => {
  const { result, c, clock } = await runStaged([{ phase: 'pending' }, { phase: 'failed', reason: 'RUNTIME_FAILED' }]);
  expect(result, 'false', 'Degraded', 1);
  assert.equal(clock.elapsedMs(), 10_000);
  assert.ok(c.lines.includes('::error::The staged version v2 failed for shop/prod (RUNTIME_FAILED)'));
  assert.match(result.failure!.hint!, /Live is unchanged.*keeps restarting/);
  assert.equal(result.failure!.requestId, 'evidence-read');
});

test('staged evidence: a superseded version ends with what happened to it', async () => {
  const promoted = await runStaged([{ phase: 'superseded', reason: 'STAGED_PROMOTED' }]);
  expect(promoted.result, 'false', 'Aborted', 1);
  assert.ok(promoted.c.lines.includes('::error::The staged version v2 was already promoted for shop/prod (STAGED_PROMOTED)'));
  assert.match(promoted.result.failure!.hint!, /nothing left to promote/);
  const replaced = await runStaged([{ phase: 'superseded', reason: 'DEPLOYMENT_SUPERSEDED' }]);
  expect(replaced.result, 'false', 'Aborted', 1);
  assert.ok(replaced.c.lines.includes('::error::The staged version v2 was replaced for shop/prod (DEPLOYMENT_SUPERSEDED)'));
  assert.equal(promoted.clock.elapsedMs() + replaced.clock.elapsedMs(), 0);
});

test('staged evidence: absent or unusable evidence falls back to the waiting tag and awaitingPromotion', async () => {
  for (const evidence of ['absent', { http: 404 }, { phase: 'unknown', reason: 'PROVENANCE_UNAVAILABLE' }] as Evidence[]) {
    const { result, requests } = await runStaged([evidence], [
      { health: 'Healthy', tag: 'v1', tags: ['v1', 'v2'], awaiting: false },
      { health: 'Healthy', tag: 'v1', tags: ['v1', 'v2'], awaiting: true },
    ]);
    expect(result, 'staged', 'Staged', 0);
    // The evidence is asked once; the rest of the wait uses the legacy status read.
    assert.equal(requests.filter((request) => new URL(request.url).searchParams.has('deploymentId')).length, 1);
  }
  // A transient evidence failure is retried on the next poll while the legacy read decides this one.
  const transient = await runStaged([{ http: 503 }, { phase: 'needs-promotion', reason: 'PROMOTION_REQUIRED' }]);
  expect(transient.result, 'staged', 'Staged', 0);
  assert.equal(transient.clock.elapsedMs(), 10_000);
});

test('a sleeping environment with the exact requested deployment ends the wait without a health claim', async () => {
  const { result, c, clock } = await run([{ health: 'Healthy', sync: 'OutOfSync', tag: 'unknown', tags: [] }, { health: 'Healthy', tag: 'unknown', tags: [], asleep: true, asleepTag: 'v2', asleepDeploymentId: DEPLOYMENT_ID }], { deploymentId: DEPLOYMENT_ID });
  expect(result, 'asleep', 'Asleep', 0);
  assert.equal(result.syncStatus, 'Synced');
  assert.equal(clock.elapsedMs(), 10_000);
  assert.ok(c.lines.some((l) => l.includes('is asleep and starts v2 on the next request')));
});

test('asleep on another tag, without a named tag or before the settings synced keeps waiting', async () => {
  for (const sleeping of [{ asleep: true, asleepTag: 'v1' }, { asleep: true, asleepTag: null }, { asleep: true, asleepTag: 'v2', sync: 'OutOfSync' }, { asleep: false, asleepTag: 'v2' }]) {
    const { result } = await run([{ health: 'Healthy', tag: 'unknown', tags: [], asleepDeploymentId: DEPLOYMENT_ID, ...sleeping }], { timeout: 120, deploymentId: DEPLOYMENT_ID });
    expect(result, 'false', 'Timeout', 1);
  }
});

const sleepingSameTag = { health: 'Healthy', tag: 'unknown', tags: [], asleep: true, asleepTag: 'v2' };

test('a reused tag, missing or null server ID, or invalid or absent request ID cannot end a sleeping wait', async () => {
  for (const { requested, observed } of [
    { requested: DEPLOYMENT_ID, observed: PREVIOUS_DEPLOYMENT_ID },
    { requested: DEPLOYMENT_ID },
    { requested: DEPLOYMENT_ID, observed: null },
    { requested: 'not-a-deployment-id', observed: 'not-a-deployment-id' },
    { requested: undefined, observed: DEPLOYMENT_ID },
    { requested: undefined, observed: undefined },
  ]) {
    const { result } = await run([{ ...sleepingSameTag, ...(observed === undefined ? {} : { asleepDeploymentId: observed }) }],
      { timeout: 120, ...(requested === undefined ? {} : { deploymentId: requested }) });
    expect(result, 'false', 'Timeout', 1);
  }
});

test('an older sleeping response without proof still lets a later normal live rollout succeed', async () => {
  const { result, clock } = await run([sleepingSameTag, { health: 'Healthy' }], { deploymentId: DEPLOYMENT_ID });
  expect(result, 'true', 'Healthy', 0);
  assert.equal(clock.elapsedMs(), 10_000);
});

test('contradictory asleep and running signals never report healthy or asleep on that poll', async () => {
  const contradiction = { ...sleepingSameTag, tag: 'v2', tags: ['v2'], asleepDeploymentId: DEPLOYMENT_ID };
  const unresolved = await run([contradiction], { timeout: 120, deploymentId: DEPLOYMENT_ID });
  expect(unresolved.result, 'false', 'Timeout', 1);
  const settled = await run([contradiction, { ...sleepingSameTag, asleepDeploymentId: DEPLOYMENT_ID }], { deploymentId: DEPLOYMENT_ID });
  expect(settled.result, 'asleep', 'Asleep', 0);
  assert.equal(settled.clock.elapsedMs(), 10_000);
});

test('a staged deploy is never ended by a sleeping live version even with matching proof', async () => {
  const { result } = await run([{ ...sleepingSameTag, asleepDeploymentId: DEPLOYMENT_ID }], { target: 'staged', timeout: 120, deploymentId: DEPLOYMENT_ID });
  expect(result, 'false', 'Timeout', 1);
});
