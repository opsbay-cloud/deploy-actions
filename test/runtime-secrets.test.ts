import assert from 'node:assert/strict';
import { test } from 'node:test';
import { run } from '../src/runtime-secrets/main.ts';
import { json, testPorts, workflowEnv } from './helpers.ts';

const inputs = { token: 'example-token', names: 'PAYMENT_API_KEY', environment: 'stage' };
const secret = 'a multi-line\nvalue%123';
for (const [target, wireTarget] of [['stage', 'stage'], ['prod-staged', 'prod-staged'], ['all', 'all'], ['pr-42', 'pr-42'], ['feature-12-review', 'feature-12-review']] as const) {
  test(`save selected runtime secrets for ${target}`, async () => {
    const env = workflowEnv({ inputs: { ...inputs, environment: target } });
    env.OPSBAY_VALUE_PAYMENT_API_KEY = secret;
    env.OPSBAY_VALUE_UNUSED = 'not selected';
    const t = testPorts(env, () => json(200, { data: { synced: ['payment-api-key'], failed: [], total: 1 } }));
    assert.equal(await run(env, t.ports), 0);
    assert.equal(t.requests.length, 1);
    assert.equal(t.requests[0]?.url, 'https://api.opsbay.cloud/api/v1/secrets');
    assert.deepEqual(t.requests[0]?.body, { app: 'shop', environment: target, secrets: [{ name: 'payment-api-key', value: secret }] });
    assert.deepEqual(t.reporter.outputs(), { outcome: 'saved' });
    assert.ok(![t.reporter.summary, ...t.reporter.lines.filter(line => !line.startsWith('::add-mask::'))].join('\n').includes('value%123'));
  });
}
for (const [index, invalid] of [{ names: 'INPUT_TOKEN' }, { names: 'PAYMENT_API_KEY\nPAYMENT_API_KEY' }, { names: 'bad name' }, { environment: 'unassigned' }, { environment: 'pr-42-staged' }, { environment: 'preview' }].entries()) {
  test(`invalid ${Object.keys(invalid)[0]} prevents saving secrets (case ${index + 1})`, async () => {
    const env = workflowEnv({ inputs: { ...inputs, ...invalid } });
    env.OPSBAY_VALUE_PAYMENT_API_KEY = secret;
    const t = testPorts(env, () => assert.fail('unexpected request'));
    assert.equal(await run(env, t.ports), 1);
    assert.equal(t.requests.length, 0);
  });
}
for (const [status, outcome] of [[207, 'partial'], [403, 'failed'], [200, 'failed']] as const) {
  test(`unconfirmed secret update (${status}) fails without echoing diagnostics`, async () => {
    const env = workflowEnv({ inputs });
    env.OPSBAY_VALUE_PAYMENT_API_KEY = secret;
    const t = testPorts(env, () => json(status, { data: { synced: [], failed: [{ error: 'server-sensitive-text' }] } }, { 'X-Request-Id': 'req-test' }));
    assert.equal(await run(env, t.ports), 1);
    assert.deepEqual(t.reporter.outputs(), { outcome });
    assert.match(t.reporter.summary, /req-test/);
    assert.doesNotMatch(t.reporter.summary + t.reporter.lines.join('\n'), /server-sensitive-text/);
  });
}
