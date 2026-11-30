import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ActionFailure } from '../src/core/output.ts';
import { createApiClient, failWithApiError, heldForApproval, hintFor, readApiError, reportNote, token, withSource } from '../src/core/api.ts';
import { captureReporter, fakeFetch, json, text } from './helpers.ts';

const F = ['success'];
const origin = 'https://api.opsbay.cloud';

function client(handler: Parameters<typeof fakeFetch>[0], sleep?: (milliseconds: number, signal: AbortSignal) => Promise<void>) {
  const c = captureReporter();
  const f = fakeFetch(handler);
  const api = createApiClient({ origin, token: 'sample-token', action: 'deploy', reporter: c.reporter, fetcher: f.fetch, falseOutputs: F, ...(sleep ? { sleep } : {}) });
  return { c, f, api };
}

test('requests carry the bearer token, accept, action header and JSON body', async () => {
  const { f, api } = client(() => json(200, { data: { success: true } }));
  const response = await api.request('POST', '/api/v1/deploy/submit', { action: 'deploy' });
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, { data: { success: true } });
  const request = f.requests[0]!;
  assert.equal(request.url, `${origin}/api/v1/deploy/submit`);
  assert.equal(request.method, 'POST');
  assert.equal(request.headers.authorization, 'Bearer sample-token');
  assert.equal(request.headers.accept, 'application/json');
  assert.equal(request.headers['content-type'], 'application/json');
  assert.equal(request.headers['x-platform-action'], 'deploy/dev');
  assert.deepEqual(request.body, { action: 'deploy' });
});

const legacyBusy = { error: { code: 'LEGACY_KEY_VERIFICATION_BUSY', message: 'untrusted internal message' } };
const busy = (after = '1', id = 'first') => json(429, legacyBusy, { 'Retry-After': after, 'X-Request-Id': id });

test('retries exactly one definitive pre-mutation credential refusal on the known action routes', async () => {
  const paths = ['/api/v1/deploy/submit', '/api/v1/pr', '/api/v1/registry/push-token'];
  for (const path of paths) {
    const delays: number[] = [];
    const { c, f, api } = client((_request, call) => call === 0 ? busy() : json(202, { data: { success: true } }, { 'X-Request-Id': 'accepted' }),
      async (ms, signal) => { assert.equal(signal.aborted, false); delays.push(ms); });
    const response = await api.request('POST', path, { expected: 'same-body' });
    assert.deepEqual(delays, [1000]);
    assert.equal(f.requests.length, 2);
    assert.deepEqual(f.requests[0], f.requests[1]);
    assert.equal(response.status, 202);
    assert.equal(response.requestId, 'accepted');
    assert.match(c.lines.join('\n'), /Retrying in 1s/);
    assert.doesNotMatch(c.lines.join('\n'), /untrusted internal message/);
  }
});

test('returns the second credential refusal without another delay or dispatch', async () => {
  const delays: number[] = [];
  const { f, api } = client((_request, call) => busy('1', `busy-${call}`),
    async (ms) => { delays.push(ms); });
  const result = await api.request('POST', '/api/v1/deploy/submit');
  assert.equal(result.status, 429);
  assert.equal(result.requestId, 'busy-1');
  assert.deepEqual(delays, [1000]);
  assert.equal(f.requests.length, 2);
});

test('never retries another status, route, GET, or missing/malformed/over-budget Retry-After', async () => {
  const cases = [
    { method: 'POST', path: '/api/v1/deploy/submit', response: json(429, { error: 'Too Many Requests' }, { 'Retry-After': '1' }) },
    { method: 'POST', path: '/api/v1/deploy/submit', response: json(503, legacyBusy, { 'Retry-After': '1' }) },
    { method: 'POST', path: '/api/v1/deploy/submit', response: json(429, legacyBusy) },
    ...['0', '6', '2.5', '1, 2', '100000', 'Fri, 27 Nov 2026 14:55:00 GMT'].map((after) => ({ method: 'POST' as const, path: '/api/v1/deploy/submit', response: busy(after) })),
    { method: 'GET', path: '/api/v1/deploy/status?app=x', response: busy() },
    { method: 'POST', path: '/api/v1/other-mutation', response: busy() },
    { method: 'POST', path: '/api/v1/secrets', response: busy() },
  ] as const;
  for (const { method, path, response } of cases) {
    const { f, api } = client(() => response, async () => { assert.fail('unexpected delay'); });
    const result = await api.request(method, path);
    assert.equal(result.status, response.status);
    assert.equal(f.requests.length, 1, `${method} ${path}`);
  }
});

test('a post-send transport or response-body failure is not retried, including after a safe retry', async () => {
  for (const initialRefusal of [false, true]) {
    const { c, f, api } = client((_request, call) => {
      if (initialRefusal && call === 0) return busy('1', 'not-the-failing-request');
      return new Response(new ReadableStream({ start(stream) { stream.error(new Error('ambiguous body read')); } }), {
        // Even these headers cannot establish safety without the structured body.
        status: 429, headers: { 'Retry-After': '1', 'X-Request-Id': 'ambiguous-request' },
      });
    }, async () => {});
    await assert.rejects(api.request('POST', '/api/v1/deploy/submit'), ActionFailure);
    assert.equal(f.requests.length, initialRefusal ? 2 : 1);
    assert.match(c.lines.join('\n'), /Support request ID: ambiguous-request/);
    assert.doesNotMatch(c.lines.join('\n'), /not-the-failing-request/);
  }
  const direct = client(() => { throw new TypeError('ambiguous connection failure'); }, async () => { assert.fail('unexpected delay'); });
  await assert.rejects(direct.api.request('POST', '/api/v1/deploy/submit'), ActionFailure);
  assert.equal(direct.f.requests.length, 1);
});

test('the original request deadline includes Retry-After and suppresses the second dispatch', async () => {
  const { f, api } = client(() => busy());
  const response = await api.request('POST', '/api/v1/deploy/submit', undefined, { timeoutMs: 20 });
  assert.equal(response.status, 429);
  assert.equal(response.requestId, 'first');
  assert.equal(f.requests.length, 1);
});

test('a GET has no body or content type and an empty body parses as {}', async () => {
  const { f, api } = client(() => new Response('', { status: 200 }));
  const response = await api.request('GET', '/api/v1/deploy/status?app=x');
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, {});
  assert.equal(f.requests[0]!.rawBody, null);
  assert.equal(f.requests[0]!.headers['content-type'], undefined);
});

test('a non-JSON body fails the step without logging upstream content', async () => {
  const { c, api } = client(() => text(502, '<html>private diagnostic</html>'));
  await assert.rejects(api.request('GET', '/api/v1/deploy/status'), (e: unknown) => e instanceof ActionFailure && /non-JSON body/.test(e.title));
  assert.doesNotMatch(c.lines.join('\n'), /private diagnostic/);
  assert.deepEqual(c.outputs(), { success: 'false' });
});

test('soft mode returns status 0 on a transport error and body null on a non-JSON answer', async () => {
  const failing = client(() => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); });
  assert.deepEqual(await failing.api.request('GET', '/x', undefined, { soft: true }), { status: 0, body: null, raw: '' });
  const html = client(() => text(200, '<html>'));
  const response = await html.api.request('GET', '/x', undefined, { soft: true });
  assert.equal(response.status, 200);
  assert.equal(response.body, null);
  assert.equal(failing.c.lines.length + html.c.lines.length, 0);
});

test('transport errors are explained: refused, DNS, timeout', async () => {
  const refused = client(() => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED', message: 'connect ECONNREFUSED' } }); });
  await assert.rejects(refused.api.request('GET', '/x'), (e: unknown) => e instanceof ActionFailure && e.title === 'API request failed (ECONNREFUSED)');
  assert.ok(refused.c.lines.some((l) => l === `  Connection refused: ${origin} is unreachable.`));
  const dns = client(() => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }); });
  await assert.rejects(dns.api.request('GET', '/x'));
  assert.ok(dns.c.lines.some((l) => l === `  Could not resolve ${origin} (DNS).`));
  const timeout = client(() => { const e = new Error('The operation was aborted due to timeout'); e.name = 'TimeoutError'; throw e; });
  await assert.rejects(timeout.api.request('GET', '/x', undefined, { timeoutMs: 30_000 }));
  assert.ok(timeout.c.lines.some((l) => l.startsWith('  Timeout: no response within 30s')));
});

test('readApiError understands the envelope, the 429 shape, data.message and message', () => {
  assert.deepEqual(readApiError({ error: { code: 'X', message: 'm', details: [{ message: 'a' }, { field: 'f' }, { message: 'b' }], requestId: 'r1' } }),
    { code: 'X', message: 'm', details: 'a; b', requestId: 'r1' });
  assert.deepEqual(readApiError({ error: 'Too Many Requests', message: 'slow down' }), { code: '', message: 'Too Many Requests', details: '', requestId: '' });
  assert.equal(readApiError({ data: { message: 'd' } }).message, 'd');
  assert.equal(readApiError({ message: 'plain' }).message, 'plain');
  assert.equal(readApiError('oops').message, '');
  assert.equal(readApiError(null).code, '');
});

test('hintFor prefers the error code, then the HTTP status', () => {
  const none = { code: '', message: '', details: '', requestId: '' };
  assert.match(hintFor({ ...none, code: 'STAGED_VERSION_MISMATCH' }, 409, { imageTag: 'v2' }), /The requested tag \(v2\)/);
  assert.match(hintFor({ ...none, code: 'TIER_NOT_SUPPORTED' }, 409, {}), /require a Dedicated workspace/);
  assert.match(hintFor({ ...none, code: 'NO_STAGED_VERSION' }, 409, {}), /No version waits on the Staged address/);
  assert.match(hintFor({ ...none, code: 'REDIRECT_CHUNK_LIMIT' }, 400, { redirectCount: 200000, redirectSource: '.opsbay/redirects.csv' }), /200000 entries in \.opsbay\/redirects\.csv/);
  assert.match(hintFor({ ...none, message: "Image tag 'v9' does not exist in the registry" }, 400, { imageTag: 'v9' }), /'v9' is not in the Opsbay registry/);
  assert.match(hintFor(none, 400, { configFile: '.opsbay/config.yaml' }), /check the action inputs and \.opsbay\/config\.yaml/);
  assert.match(hintFor(none, 401, {}), /secret passed as token/);
  assert.match(hintFor(none, 403, { app: 'shop' }), /token has deploy:write and belongs to the workspace that owns shop/);
  assert.match(hintFor(none, 404, {}), /Not found/);
  assert.match(hintFor(none, 408, {}), /may still complete/);
  assert.match(hintFor(none, 409, {}), /active rollout/);
  assert.match(hintFor(none, 429, {}), /Rate limited/);
  assert.match(hintFor({ ...none, code: 'APPROVAL_IMAGE_DIGEST_UNAVAILABLE' }, 503, {}), /image digest for approval.*image was pushed/);
  assert.match(hintFor({ ...none, code: 'DEPLOY_IN_PROGRESS' }, 409, {}), /already in progress.*Wait for it to finish/);
  assert.match(hintFor(none, 503, {}), /contact Opsbay support with the request ID/);
  assert.equal(hintFor(none, 200, {}), '');
  for (const hint of [hintFor(none, 401, {}), hintFor(none, 503, {})]) assert.doesNotMatch(hint, /platform|legacy|workspace key/i);
});

test('API failures log actionable guidance without exposing upstream diagnostic text', () => {
  const c = captureReporter();
  const response = { status: 403, raw: '', body: { error: { code: 'FORBIDDEN', message: 'nope', details: [{ message: 'd1' }], requestId: 'r7' } } };
  assert.throws(() => failWithApiError(c.reporter, 'Deploy failed', response, { app: 'shop' }, ['App: shop  Env: prod  Tag: v1'], F),
    (e: unknown) => e instanceof ActionFailure && e.title === 'Deploy failed (HTTP 403)');
  const boxed = c.lines.filter((l) => l.startsWith('  '));
  assert.deepEqual(boxed, [
    "  Check that the token has deploy:write and belongs to the workspace that owns shop. Verify the app input; it defaults to the repository name.",
    '  App: shop  Env: prod  Tag: v1',
    '  Support request ID: r7',
  ]);
});

test('withSource adds the CI metadata that is available', () => {
  const env = { GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: 'acme/shop', GITHUB_RUN_ID: '42', GITHUB_REF_NAME: 'main', GITHUB_ACTOR: 'octocat' };
  assert.deepEqual(withSource({ a: 1 }, env), {
    a: 1, repo_url: 'https://github.com/acme/shop', workflow_run_url: 'https://github.com/acme/shop/actions/runs/42', source_ref: 'main', triggered_by: 'octocat',
  });
  assert.deepEqual(withSource({}, { GITHUB_REPOSITORY: 'acme/shop' }), { repo_url: 'https://github.com/acme/shop' });
  assert.deepEqual(withSource({}, {}), {});
});

test('heldForApproval, token and reportNote', () => {
  assert.deepEqual(heldForApproval({ status: 202, raw: '', body: { approvalRequired: true, approvalId: 'ab-1', message: 'needs approval' } }), { approvalId: 'ab-1', message: 'needs approval' });
  assert.equal(heldForApproval({ status: 200, raw: '', body: { approvalRequired: true } }), null);
  assert.equal(heldForApproval({ status: 202, raw: '', body: { data: {} } }), null);
  assert.equal(token('sha256:abc DEF\n::error::'), 'sha256:abcDEF::error::');
  const c = captureReporter();
  reportNote(c.reporter, 'WARNING: staged version not aborted', 'Deploy v1 → prod');
  reportNote(c.reporter, '', 'x');
  assert.deepEqual(c.lines, ['::warning::Deploy v1 → prod: Opsbay reported a warning. Check the deployment in the portal.']);
});

test('successful submissions print the server support ID, and subsequent reads keep their own IDs', async () => {
  let count = 0;
  const { c, api } = client(() => Response.json({ data: {} }, { headers: { 'X-Request-Id': `request-${++count}` } }));
  assert.equal((await api.request('POST', '/api/v1/deploy/submit')).requestId, 'request-1');
  assert.equal((await api.request('GET', '/api/v1/deploy/status')).requestId, 'request-2');
  assert.deepEqual(c.lines, ['Support request ID: request-1']);
});

test('API errors prefer the response header and preserve it even without a JSON error envelope', async () => {
  const { c, api } = client(() => Response.json({ error: { requestId: 'body-request-id' } }, {
    status: 401, headers: { 'X-Request-Id': 'server-401' },
  }));
  const response = await api.request('POST', '/api/v1/pr');
  assert.throws(() => failWithApiError(c.reporter, 'PR environment failed', response, {}, [], F), ActionFailure);
  assert.ok(c.lines.includes('  Support request ID: server-401'));
  assert.doesNotMatch(c.lines.join('\n'), /body-request-id/);

  const upstream = client(() => new Response('<html>internal detail</html>', {
    status: 502, headers: { 'X-Request-Id': 'server-502' },
  }));
  await assert.rejects(upstream.api.request('POST', '/api/v1/deploy/submit'), ActionFailure);
  assert.ok(upstream.c.lines.includes('  Support request ID: server-502'));
  assert.doesNotMatch(upstream.c.lines.join('\n'), /internal detail/);
});

test('settings errors tell the customer which field or plan rule to check', () => {
  const scaling = readApiError({ error: { code: 'TIER_NOT_SUPPORTED', details: { feature: 'scaling-trigger' } } });
  assert.match(hintFor(scaling, 409, {}), /CPU or cron trigger/);
  const grace = readApiError({ error: { code: 'VALIDATION_ERROR', details: [{ field: 'config.startupGracePeriod', message: 'raw provider detail' }] } });
  assert.match(hintFor(grace, 400, {}), /startup_grace_seconds.*10 to 900.*300 for the default/);
  assert.doesNotMatch(hintFor(grace, 400, {}), /provider detail/);
});

test('reports multiple mapped validation fields and filters private paths', () => {
  const error = readApiError({ error: { code: 'VALIDATION_ERROR', details: [
    { field: 'config.autoscaling.triggers.0.schedule', message: 'private value' },
    { field: 'config.healthCheckPath', message: 'private address' },
    { field: 'private provider field', message: 'private path' },
  ] } });
  assert.match(hintFor(error, 400, {}), /autoscaling, health_check_path/);
  assert.doesNotMatch(hintFor(error, 400, {}), /private/);
});

test('HTTP sleep conflicts name replica settings and scaling triggers', () => {
  const hint = hintFor({ code: 'SCALE_TO_ZERO_CONFLICT', message: '', details: '', requestId: '' }, 409, {});
  assert.match(hint, /omit fixed replicas and disable trigger-based autoscaling/);
  assert.doesNotMatch(hint, /staged|strategy: direct/i);
});

test('hintFor explains Staged, volume, private-service, route and sizing refusals', () => {
  const none = { code: '', message: '', details: '', requestId: '' };
  assert.match(hintFor({ ...none, code: 'STAGED_RECORD_FAILED' }, 502, {}), /Live is unchanged\. It is safe to retry the deploy/);
  assert.match(hintFor({ ...none, code: 'HTTPROUTE_FILTER_LIMIT' }, 400, { redirectCount: 40, redirectSource: '.opsbay/redirects.yaml' }),
    /\(40 redirects in \.opsbay\/redirects\.yaml\).*affected route.*Deploy-time redirects apply to live addresses/);
  const volume = hintFor({ ...none, code: 'VOLUME_CONFLICT' }, 409, {});
  assert.match(volume, /cannot be used with the Staged strategy: deploy with strategy: direct or remove the volume/);
  assert.doesNotMatch(volume, /active rollout|waits on the Staged address/);
  assert.match(hintFor({ ...none, code: 'PRIVATE_SERVICE_CONFLICT' }, 409, {}), /private service.*Switch autoscaling off/);
  assert.match(hintFor({ ...none, code: 'STAGED_NAME_TOO_LONG' }, 400, {}), /shorter app or environment name, or deploy with strategy: direct/);
  assert.match(hintFor({ ...none, code: 'SIZING_UNKNOWN' }, 409, { environment: 'stage' }), /size of stage.*Nothing was changed/);
  for (const hint of [
    hintFor({ ...none, code: 'PLAN_LIMIT_EXCEEDED' }, 400, { environment: 'stage', staged: true }),
    hintFor({ ...none, code: 'PLAN_LIMIT_EXCEEDED', message: 'stage would run 3 pods with a staged version beside the live one' }, 400, { environment: 'stage' }),
  ]) assert.match(hint, /one more instance of live’s size beside live’s running instances.*quota for stage.*Lower live’s instances or its CPU and memory, deploy with strategy: direct/);
  assert.match(hintFor({ ...none, code: 'PLAN_LIMIT_EXCEEDED' }, 400, { environment: 'stage' }), /exceed the limits for this environment/);
});

test('a staged record failure is a confirmed refusal: it names the code and is not reported as unconfirmed', () => {
  const c = captureReporter();
  const response = { status: 502, raw: '', body: { error: { code: 'STAGED_RECORD_FAILED', message: 'private detail', requestId: 'r9' } } };
  assert.throws(() => failWithApiError(c.reporter, 'Deploy failed', response, {}, [], F),
    (e: unknown) => e instanceof ActionFailure && e.report.unconfirmed === false);
  assert.ok(c.lines.includes('  Code: STAGED_RECORD_FAILED'));
  assert.doesNotMatch(c.lines.join('\n'), /private detail/);
});

test('scaling failures report only their safe reason, next step and request ID', () => {
  for (const [code, status, reason] of [
    ['SCALING_DEPLOY_IN_PROGRESS', 409, 'Another deployment is applying autoscaling settings'],
    ['SCALING_CONFIG_CHANGED', 409, 'changed during deployment'],
    ['SCALING_CONFIG_UNAVAILABLE', 503, 'confirm the saved autoscaling settings'],
    ['SCALING_ROLLOUT_UNAVAILABLE', 409, 'apply autoscaling to this workload'],
    ['SCALING_WRITE_FAILED', 502, 'confirm the autoscaling update'],
  ] as const) {
    const c = captureReporter();
    const response = { status, raw: '', body: { error: { code, requestId: 'scaling-req', message: 'private upstream text', details: { reason: 'private diagnostics' } } } };
    assert.throws(() => failWithApiError(c.reporter, 'Deploy failed', response, {}, [], F),
      (e: unknown) => e instanceof ActionFailure && e.report.unconfirmed === (status >= 500));
    const log = c.lines.join('\n');
    assert.ok(log.includes(reason));
    assert.ok(log.includes('Code: ' + code));
    assert.match(log, code === 'SCALING_DEPLOY_IN_PROGRESS' ? /Wait for it to finish, then retry/ : /Settings → Scaling/);
    assert.match(log, /Support request ID: scaling-req/);
    assert.doesNotMatch(log, /private upstream|private diagnostics|nothing (?:was )?(?:changed|deployed)/i);
  }
});

test('managed resources and PR refusals explain the relevant setting without echoing server details', () => {
  const hint = (code: string, message: string, details: unknown) =>
    hintFor(readApiError({ error: { code, message, details } }), 403, {});
  assert.match(hint('AISCALE_MANAGED', '', {}), /choose Fixed/);
  assert.match(hint('TIER_NOT_SUPPORTED', '', { feature: 'pr-ephemeral' }), /Direct PR environments require Dedicated/);
  assert.match(hint('FORBIDDEN', 'Access denied', { reason: 'PR_REPOSITORY_UNVERIFIED' }), /owning account/);
  assert.doesNotMatch(hint('FORBIDDEN', 'Access denied', { reason: 'OTHER' }), /owning account/);
  const ownership = hint('FORBIDDEN', 'The pull request private-name does not belong to this workspace', {});
  assert.match(ownership, /this repository on its owning account/);
  assert.doesNotMatch(ownership, /private-name/);
});

test('a CPU request refusal recommends the matching request maximum only', () => {
  const error = readApiError({ error: { code: 'PLAN_LIMIT_EXCEEDED', details: {
    field: 'requests.cpu', requested: '1200m', limit: '1', pods: 4,
    fits: { cpuRequest: '200m', cpuLimit: '450m', memoryLimit: '448Mi' },
  } } });
  assert.match(error.fit!, /CPU request 200 mCPU/);
  assert.doesNotMatch(error.fit!, /CPU limit|memory/);
});

test('a per-instance maximum on a staged deploy is not explained as staged capacity', () => {
  const body = { error: { code: 'PLAN_LIMIT_EXCEEDED', details: { field: 'cpuRequest', requested: '600m', limit: '450m' } } };
  const hint = hintFor(readApiError(body), 400, { staged: true });
  assert.doesNotMatch(hint, /one Staged instance/);
  assert.match(hint, /Review Scaling and Quotas/);
  const total = { error: { code: 'PLAN_LIMIT_EXCEEDED', details: { field: 'requests.cpu', requested: '1200m', limit: '1' } } };
  assert.match(hintFor(readApiError(total), 400, { staged: true }), /one Staged instance/);
});

test('decimal and lower-case k memory quantities keep the explanation', () => {
  const read = (requested: string, limit: string) => readApiError({ error: { code: 'PLAN_LIMIT_EXCEEDED', details: { field: 'memoryLimit', requested, limit } } }).planLimits;
  assert.deepEqual(read('2.2Gi', '2Gi'), ['Memory limit per instance exceeded. Required 2252.8 MiB, allowed 2 GiB (204.8 MiB over).']);
  assert.deepEqual(read('600000k', '512Mi'), ['Memory limit per instance exceeded. Required 572.2 MiB, allowed 512 MiB (60.2 MiB over).']);
});

test('a repository check that could not reach GitHub is a confirmed refusal with a retry', () => {
  const c = captureReporter();
  const response = { status: 502, requestId: 'req-1', body: { error: { code: 'GITHUB_API_ERROR', message: 'private upstream text', details: { reason: 'PR_REPOSITORY_CHECK_UNAVAILABLE' } } } };
  assert.throws(() => failWithApiError(c.reporter, 'Failed to create the PR environment', response as never, {}, [], F),
    (e: unknown) => e instanceof ActionFailure && e.report.unconfirmed === false);
  const out = c.lines.join('\n');
  assert.match(out, /could not reach GitHub to verify this repository\. Nothing was changed\. Re-run the job in a few minutes/);
  assert.doesNotMatch(out, /private upstream text/);
  // The same code without the reason keeps the cautious default.
  const other = { status: 502, body: { error: { code: 'GITHUB_API_ERROR', message: '' } } };
  assert.throws(() => failWithApiError(captureReporter().reporter, 'Deploy failed', other as never, {}, [], F),
    (e: unknown) => e instanceof ActionFailure && e.report.unconfirmed === true);
});
