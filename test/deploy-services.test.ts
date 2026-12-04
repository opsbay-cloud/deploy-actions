import { test } from 'node:test';
import assert from 'node:assert/strict';
import { run } from '../src/deploy/main.ts';
import { ConfigError } from '../src/core/config.ts';
import { changeLine, changesOf, servicesOf, summaryProse, takeRelationships } from '../src/core/services.ts';
import { json, testPorts, workflowEnv, type RecordedRequest, type RouteHandler } from './helpers.ts';

// `services:` and `relationships:` in .opsbay/config.yaml (#573): checked before anything is sent, sent to
// POST /api/v1/deploy/services before the deploy request, never sent without a services: key, and the answer goes to
// the log and the job summary. A refusal is a warning; a failed request stops the job before the deploy.

const BASE = { api_url: 'https://api.opsbay.cloud', token: 'sample-token', environment: 'stage', image_tag: 'v42', wait_for_healthy: 'false' };

const CONFIG = `
services:
  db: { type: postgresql, database: shop }
  cache: { type: redis }
  media: { type: object-storage }
environments:
  stage:
    replicas: 1
    relationships: { DATABASE: db, S3: media }
  prod:
    inherits: stage
    relationships: { REDIS: cache }
`;

const applied = (changes: unknown[], extra: Record<string, unknown> = {}) => () => json(200, { data: { app: 'shop', environment: 'stage', applied: true, changes, ...extra } });
const deployed = () => json(200, { data: { success: true, newImageTag: 'v42', deploymentId: 'dep-1', message: 'Deployment recorded' } });

function routes(services: () => Response): RouteHandler {
  return (request) => {
    const path = new URL(request.url).pathname;
    if (request.method === 'POST' && path === '/api/v1/deploy/services') return services();
    if (request.method === 'POST') return deployed();
    if (path === '/api/v1/apps') return json(200, { data: [] });
    return json(200, { data: [] });
  };
}

const posts = (requests: RecordedRequest[]) => requests.filter((r) => r.method === 'POST').map((r) => new URL(r.url).pathname);

test('services and the environment’s relationships are sent before the deploy, and relationships stay out of the deploy request', async () => {
  const env = workflowEnv({ inputs: BASE });
  const t = testPorts(env, routes(applied([
    { name: 'db', kind: 'service', type: 'postgresql', outcome: 'unchanged', message: 'The database shop exists with its own user.' },
    { name: 'DATABASE', kind: 'relationship', type: 'postgresql', outcome: 'connected', message: 'DATABASE_URL comes from shop from this deploy on.' },
  ])), { '.opsbay/config.yaml': CONFIG });
  assert.equal(await run(env, t.ports), 0);
  assert.deepEqual(posts(t.requests), ['/api/v1/deploy/services', '/api/v1/deploy/submit']);
  const servicesRequest = t.requests.find((r) => r.url.endsWith('/api/v1/deploy/services'))!;
  assert.deepEqual(servicesRequest.body, {
    app: 'shop', environment: 'stage',
    services: { db: { type: 'postgresql', database: 'shop' }, cache: { type: 'redis' }, media: { type: 'object-storage' } },
    relationships: { DATABASE: 'db', S3: 'media' },
    source: { path: '.opsbay/config.yaml', repository: 'acme/shop', commit_sha: 'a'.repeat(40) },
  });
  const deploy = t.requests.find((r) => r.url.endsWith('/api/v1/deploy/submit'))!;
  assert.deepEqual((deploy.body as { config: unknown }).config, { replicas: 1 });
  assert.match(t.reporter.summary, /\*\*Service\*\* DATABASE \(DATABASE_URL\): Connected\. DATABASE_URL comes from shop from this deploy on\./);
  assert.ok(t.reporter.lines.some((line) => line.includes('DATABASE (DATABASE_URL): Connected.')));
});

test('an inherited environment merges its parent’s relationships under its own', async () => {
  const env = workflowEnv({ inputs: { ...BASE, environment: 'prod' } });
  const t = testPorts(env, routes(applied([])), { '.opsbay/config.yaml': CONFIG });
  assert.equal(await run(env, t.ports), 0);
  const servicesRequest = t.requests.find((r) => r.url.endsWith('/api/v1/deploy/services'))!;
  assert.deepEqual((servicesRequest.body as { relationships: unknown }).relationships, { DATABASE: 'db', S3: 'media', REDIS: 'cache' });
});

test('nothing is sent to the services endpoint without a services: key', async () => {
  const env = workflowEnv({ inputs: BASE });
  const t = testPorts(env, routes(() => { throw new Error('must not be called'); }), { '.opsbay/config.yaml': 'environments:\n  stage:\n    replicas: 1\n' });
  assert.equal(await run(env, t.ports), 0);
  assert.deepEqual(posts(t.requests), ['/api/v1/deploy/submit']);
});

test('an empty services: still asks Opsbay, so a connection the file made can be detached', async () => {
  const env = workflowEnv({ inputs: BASE });
  const t = testPorts(env, routes(applied([
    { name: 'DATABASE', kind: 'relationship', type: 'postgresql', outcome: 'detached', message: 'DATABASE_URL from shop is no longer declared, so it was detached from stage. Nothing in the database was deleted.' },
  ])), { '.opsbay/config.yaml': 'services: {}\nenvironments:\n  stage:\n    replicas: 1\n' });
  assert.equal(await run(env, t.ports), 0);
  const servicesRequest = t.requests.find((r) => r.url.endsWith('/api/v1/deploy/services'))!;
  assert.deepEqual((servicesRequest.body as { services: unknown; relationships: unknown }).services, {});
  assert.match(t.reporter.summary, /Detached/);
});

test('a refusal is a warning and the deploy goes ahead', async () => {
  const env = workflowEnv({ inputs: BASE });
  const t = testPorts(env, routes(applied([
    { name: 'db', kind: 'service', type: 'postgresql', outcome: 'refused', message: 'PostgreSQL is not set up for this workspace, and the config file does not set it up.' },
  ])), { '.opsbay/config.yaml': CONFIG });
  assert.equal(await run(env, t.ports), 0);
  assert.ok(t.reporter.lines.some((line) => line.startsWith('::warning::') && line.includes('db (postgresql): Refused.')));
  assert.deepEqual(posts(t.requests), ['/api/v1/deploy/services', '/api/v1/deploy/submit']);
});

test('an environment Opsbay does not have yet is said, and the deploy goes ahead', async () => {
  const env = workflowEnv({ inputs: BASE });
  const t = testPorts(env, routes(applied([], { applied: false })), { '.opsbay/config.yaml': CONFIG });
  assert.equal(await run(env, t.ports), 0);
  assert.match(t.reporter.summary, /Applied on the next deploy/);
});

test('a failed services request stops the job before the deploy request', async () => {
  const env = workflowEnv({ inputs: BASE });
  const t = testPorts(env, routes(() => json(503, { error: { code: 'SERVICE_UNAVAILABLE', message: 'The workspace’s PostgreSQL could not be read. Nothing was changed.' } })), { '.opsbay/config.yaml': CONFIG });
  assert.equal(await run(env, t.ports), 1);
  assert.deepEqual(posts(t.requests), ['/api/v1/deploy/services']);
  assert.equal(t.reporter.outputs().outcome, 'failed');
  assert.match(t.reporter.summary, /No deployment request was sent to Opsbay|Services from the config file were not applied/);
});

test('a relationship to an undeclared service stops the job before anything is sent', async () => {
  const env = workflowEnv({ inputs: BASE });
  const t = testPorts(env, routes(applied([])), { '.opsbay/config.yaml': 'services: {}\nenvironments:\n  stage:\n    relationships: { DATABASE: db }\n' });
  assert.equal(await run(env, t.ports), 1);
  assert.deepEqual(posts(t.requests), []);
  assert.ok(t.reporter.lines.some((line) => line.includes('relationships.DATABASE names db')));
});

test('servicesOf checks names, types, unknown keys and database names', () => {
  assert.deepEqual(servicesOf({ environments: {} }), { declared: false, services: {} });
  assert.deepEqual(servicesOf({ services: null }), { declared: true, services: {} });
  for (const bad of [
    { services: [] },
    { services: { DB: { type: 'redis' } } },
    { services: { db: { type: 'mysql' } } },
    { services: { db: 'postgresql' } },
    { services: { db: { type: 'postgresql' } } },
    { services: { db: { type: 'postgresql', database: 'Shop' } } },
    { services: { db: { type: 'postgresql', database: 'shop', size: 'l' } } },
    { services: { cache: { type: 'redis', database: 'x' } } },
    { services: Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`s${i}`, { type: 'redis' }])) },
  ]) assert.throws(() => servicesOf(bad), ConfigError, JSON.stringify(bad));
});

test('takeRelationships checks keys, names and types, and removes relationships from the settings', () => {
  const services = { db: { type: 'postgresql' as const, database: 'shop' }, cache: { type: 'redis' as const } };
  assert.deepEqual(takeRelationships({ replicas: 1, relationships: { DATABASE: 'db' } }, 'stage', services), { relationships: { DATABASE: 'db' }, rest: { replicas: 1 } });
  assert.deepEqual(takeRelationships({ replicas: 1 }, 'stage', services), { relationships: {}, rest: { replicas: 1 } });
  assert.throws(() => takeRelationships({ relationships: { MONGO: 'db' } }, 'stage', services), /Unknown relationship/);
  assert.throws(() => takeRelationships({ relationships: { DATABASE: 'cache' } }, 'stage', services), /needs a postgresql service/);
  assert.throws(() => takeRelationships({ relationships: { REDIS: 'missing' } }, 'stage', services), /not under services/);
  assert.throws(() => takeRelationships({ relationships: ['db'] }, 'stage', services), /must be a mapping/);
});

test('changesOf drops entries of an unexpected shape; the summary line keeps prose and drops Markdown', () => {
  const changes = changesOf({ changes: [
    { name: 'S3', kind: 'relationship', type: 'object-storage', outcome: 'waiting', message: 'The app has no bucket yet.' },
    { name: 'x', kind: 'service', type: 'redis', outcome: 'exploded', message: 'no' },
    'junk',
  ] });
  assert.equal(changes.length, 1);
  assert.equal(changeLine(changes[0]!), 'S3 (S3_BUCKET and S3_REGION): Waiting. The app has no bucket yet.');
  assert.equal(summaryProse('Use [this](https://evil) <b>now</b>, it’s fine (really).'), 'Use this (https://evil) b now /b , it’s fine (really).');
  assert.equal(summaryProse('DATABASE_URL and _emphasis_ and **bold**'), 'DATABASE_URL and emphasis and bold');
});
