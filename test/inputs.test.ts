import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ActionFailure } from '../src/core/output.ts';
import {
  apiOrigin, appName, booleanInput, environmentName, imageDigest, isEnvironmentName, readInputs, requireInput, tokenValue, wholeSeconds,
} from '../src/core/inputs.ts';
import { captureReporter } from './helpers.ts';

const F = ['success'];

function fails(fn: () => unknown, title: RegExp): void {
  assert.throws(fn, (error: unknown) => error instanceof ActionFailure && title.test(error.title));
}

test('readInputs maps INPUT_<UPPER> and defaults to empty strings', () => {
  const inputs = readInputs({ INPUT_API_URL: 'https://api.opsbay.cloud', INPUT_WAIT_TIMEOUT_SECONDS: '30' }, ['api_url', 'token', 'wait_timeout_seconds'] as const);
  assert.deepEqual(inputs, { api_url: 'https://api.opsbay.cloud', token: '', wait_timeout_seconds: '30' });
});

test('requireInput fails on an empty value and writes false outputs', () => {
  const c = captureReporter();
  fails(() => requireInput(c.reporter, '', 'token', F), /Missing required input: token/);
  assert.deepEqual(c.outputs(), { success: 'false' });
  assert.equal(requireInput(c.reporter, 'x', 'token', F), 'x');
});

test('wholeSeconds accepts digits and refuses units, fractions, zero below min and ten digits', () => {
  const c = captureReporter();
  assert.equal(wholeSeconds(c.reporter, '900', 'wait_timeout_seconds', 1, F), 900);
  assert.equal(wholeSeconds(c.reporter, '0', 'degraded_grace_seconds', 0, F), 0);
  for (const bad of ['5m', '1.5', '', '0', '1234567890', '-1']) {
    fails(() => wholeSeconds(c.reporter, bad, 'wait_timeout_seconds', 1, F), /wait_timeout_seconds must be a whole number of seconds \(at least 1\)/);
  }
});

test('booleanInput', () => {
  const c = captureReporter();
  assert.equal(booleanInput(c.reporter, '', 'wait_for_healthy', F), undefined);
  assert.equal(booleanInput(c.reporter, 'true', 'wait_for_healthy', F), true);
  assert.equal(booleanInput(c.reporter, 'false', 'wait_for_healthy', F), false);
  fails(() => booleanInput(c.reporter, 'yes', 'wait_for_healthy', F), /wait_for_healthy must be 'true' or 'false'/);
});

test('environment names follow the API rule', () => {
  for (const ok of ['dev', 'test', 'stage', 'prod', 'pr-1', 'pr-42-feature', 'preview-7', 'feature-1x', 'branch-9', `pr-${'1'.repeat(47)}`]) assert.ok(isEnvironmentName(ok), ok);
  for (const bad of ['staging', 'production', 'pr-x', 'pr-', 'Prod', `pr-${'1'.repeat(48)}`, 'pr-1-', 'pr-2/name', 'pr-3.X', 'pr-4_stuff', 'branch-1É', 'prod-staged', 'feature-1-staged', 'dev\n', 'pr-1\r', 'pr-1\u2028']) assert.ok(!isEnvironmentName(bad), bad);
  const c = captureReporter();
  fails(() => environmentName(c.reporter, 'staging', 'environment', F), /Invalid environment name: 'staging'/);
  assert.ok(c.lines.some((l) => l.includes('pr-, preview-, feature- or branch-')));
});

test('apiOrigin accepts HTTPS origins and rejects insecure or malformed URLs', () => {
  const c = captureReporter();
  assert.equal(apiOrigin(c.reporter, 'https://api.opsbay.cloud/', F), 'https://api.opsbay.cloud');
  assert.equal(apiOrigin(c.reporter, ' https://api.opsbay.cloud ', F), 'https://api.opsbay.cloud');
  assert.equal(apiOrigin(c.reporter, '', F), 'https://api.opsbay.cloud');
  for (const bad of ['http://localhost:4000', 'http://api.opsbay.cloud', 'https://api.opsbay.cloud/api/v1', 'api.opsbay.cloud', 'ftp://x', 'https://user:pw@api.opsbay.cloud', 'https://api.opsbay.cloud?x=1', '  ']) {
    fails(() => apiOrigin(c.reporter, bad, F), /api_url must be the Opsbay API origin/);
  }
});

test('tokenValue trims and refuses line breaks', () => {
  const c = captureReporter();
  assert.equal(tokenValue(c.reporter, '  sample-token \n', F), 'sample-token');
  fails(() => tokenValue(c.reporter, 'sample-\ntoken', F), /line break/);
});

test('imageDigest is optional and strict', () => {
  const c = captureReporter();
  assert.equal(imageDigest(c.reporter, '', F), undefined);
  const digest = `sha256:${'a'.repeat(64)}`;
  assert.equal(imageDigest(c.reporter, digest, F), digest);
  fails(() => imageDigest(c.reporter, `sha256:${'A'.repeat(64)}`, F), /image_digest must be sha256/);
  fails(() => imageDigest(c.reporter, 'abc', F), /image_digest must be sha256/);
});

test('appName defaults to the repository name', () => {
  assert.equal(appName({ GITHUB_REPOSITORY: 'acme/shop' }, ''), 'shop');
  assert.equal(appName({ GITHUB_REPOSITORY: 'acme/shop' }, 'api'), 'api');
  assert.equal(appName({}, ''), '');
});
