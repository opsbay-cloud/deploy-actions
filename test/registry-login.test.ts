import { test } from 'node:test';
import assert from 'node:assert/strict';
import { run } from '../src/registry-login/main.ts';
import { captureReporter, fakeFetch, json } from './helpers.ts';

const env = {
  INPUT_API_URL: 'https://api.example.test',
  INPUT_TOKEN: 'example-token',
  INPUT_APP: 'web',
  INPUT_ENVIRONMENT: 'stage',
};

test('logs Docker in with the temporary password and outputs the resolved image path', async () => {
  const report = captureReporter();
  const registry = '000000000000.dkr.ecr.eu-north-1.amazonaws.com';
  const password = 'temporary-registry-password';
  const response = fakeFetch(() => json(200, { data: { registry, repository: 'team/web', username: 'AWS', password } }));
  const logins: string[][] = [];
  const exit = await run(env, {
    reporter: report.reporter, fetcher: response.fetch,
    login: async (...args) => { logins.push(args); },
  });
  assert.equal(exit, 0);
  assert.equal(response.requests[0]?.url, 'https://api.example.test/api/v1/registry/push-token');
  assert.deepEqual(response.requests[0]?.body, { app: 'web', environment: 'stage' });
  assert.equal(response.requests[0]?.headers.authorization, 'Bearer example-token');
  assert.deepEqual(logins, [[registry, 'AWS', password]]);
  assert.deepEqual(report.outputs(), { image_repository: '000000000000.dkr.ecr.eu-north-1.amazonaws.com/team/web' });
  assert.ok(!report.output.includes(password));
  assert.match(report.lines.join('\n'), /Opsbay Registry Login v/);
  assert.equal(report.lines.at(-1), '✓ Docker signed in · ready to push');
  assert.match(report.summary, /Opsbay Registry Login · Docker signed in/);
  assert.doesNotMatch(report.summary, /temporary-registry-password|amazonaws/);
});

test('looks up an existing environment by name without applying deploy naming rules', async () => {
  const report = captureReporter();
  const response = fakeFetch(() => json(404, { error: { code: 'NOT_FOUND' } }));
  const exit = await run({ ...env, INPUT_ENVIRONMENT: 'uat' }, {
    reporter: report.reporter, fetcher: response.fetch, login: async () => assert.fail('no credentials issued'),
  });
  assert.deepEqual(response.requests[0]?.body, { app: 'web', environment: 'uat' });
  assert.equal(exit, 1);
});

test('rejects non-ECR and unexpected login details before invoking Docker', async () => {
  for (const [registry, username] of [
    ['api.opsbay.cloud', 'AWS'],
    ['--bad', 'AWS'],
    ['000000000000.dkr.ecr.eu-north-1.amazonaws.com', 'unexpected'],
  ]) {
    const report = captureReporter();
    const response = fakeFetch(() => json(200, { data: { registry, repository: 'team/web', username, password: 'fake' } }));
    assert.equal(await run(env, {
      reporter: report.reporter, fetcher: response.fetch, login: async () => assert.fail('Docker ran with invalid credentials'),
    }), 1);
    assert.deepEqual(report.outputs(), {});
  }
});

test('explains registry setup, an invalid token and a missing target without printing upstream details', async () => {
  for (const [status, code, hint] of [
    [503, 'REGISTRY_NOT_CONFIGURED', /registry access is not ready/i],
    [401, 'UNAUTHORIZED', /Workspace settings.*API tokens/i],
    [404, 'NOT_FOUND', /app and environment.*workspace/i],
  ] as const) {
    const report = captureReporter();
    const response = fakeFetch(() => json(status, { error: { code, message: 'private infrastructure detail', requestId: 'req-example-1' } }));
    assert.equal(await run(env, { reporter: report.reporter, fetcher: response.fetch, login: async () => assert.fail('Docker ran on API error') }), 1);
    const lines = report.lines.join('\n');
    assert.match(lines, hint);
    assert.match(lines, /req-example-1/);
    assert.doesNotMatch(lines, /private infrastructure detail/);
    assert.match(report.summary, hint);
    assert.match(report.summary, /Support request ID\*\* req-example-1/);
    assert.doesNotMatch(report.summary, /private infrastructure detail/);
  }
});
