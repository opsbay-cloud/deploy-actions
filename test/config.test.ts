import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConfigError, globalEnv, loadAppConfig, parseYamlDocument, resolveEnvironmentConfig, stagedConfig, typeName } from '../src/core/config.ts';

const CONFIG = `
environments:
  global:
    env:
      - { name: LOG_LEVEL, value: info }
      - { name: REGION, value: example-region }
  base:
    replicas: 1
    resources: { limits: { cpu: 500m, memory: 512Mi }, requests: { cpu: 250m } }
    env:
      - { name: LOG_LEVEL, value: warn }
      - { name: FEATURE, value: "off" }
  prod:
    inherits: base
    replicas: 3
    resources: { limits: { memory: 1Gi } }
    network_access: private
    env:
      - { name: FEATURE, value: "on" }
      - { name: API_URL, value: https://x }
  prod-staged:
    env:
      - { name: STAGED, value: "1" }
`;

function error(fn: () => unknown): string {
  try { fn(); } catch (e) { if (e instanceof ConfigError) return e.message; throw e; }
  throw new Error('expected a ConfigError');
}

test('parseYamlDocument: single document, empty file, parse error, multiple documents', () => {
  assert.deepEqual(parseYamlDocument('a: 1\n', 'f.yaml'), { a: 1 });
  assert.equal(parseYamlDocument('', 'f.yaml'), null);
  assert.equal(parseYamlDocument('# only a comment\n', 'f.yaml'), null);
  assert.match(error(() => parseYamlDocument('a: [1, 2\n', 'f.yaml')), /^Could not parse f\.yaml$/);
  assert.equal(error(() => parseYamlDocument('a: 1\n---\nb: 2\n', 'f.yaml')), 'f.yaml has 2 YAML documents: multiple YAML documents (---) are not supported — merge them into one');
  assert.match(error(() => parseYamlDocument('a: 1\na: 2\n', 'f.yaml')), /Could not parse/);
});

test('resolveEnvironmentConfig merges parent and environment, env lists by name, drops inherits', () => {
  const doc = parseYamlDocument(CONFIG, 'c');
  assert.deepEqual(resolveEnvironmentConfig(doc, 'prod'), {
    replicas: 3,
    resources: { limits: { cpu: '500m', memory: '1Gi' }, requests: { cpu: '250m' } },
    network_access: 'private',
    env: [
      { name: 'API_URL', value: 'https://x' },
      { name: 'FEATURE', value: 'on' },
      { name: 'LOG_LEVEL', value: 'warn' },
      { name: 'REGION', value: 'example-region' },
    ],
  });
});

test('an environment without its own entry resolves to the global env only; a missing env list is omitted', () => {
  const doc = parseYamlDocument(CONFIG, 'c');
  assert.deepEqual(resolveEnvironmentConfig(doc, 'stage'), { env: [{ name: 'LOG_LEVEL', value: 'info' }, { name: 'REGION', value: 'example-region' }] });
  assert.deepEqual(resolveEnvironmentConfig({ environments: { dev: { replicas: 2 } } }, 'dev'), { replicas: 2 });
  assert.deepEqual(resolveEnvironmentConfig(null, 'dev'), {});
});

test('shape errors name the offending key and type', () => {
  assert.equal(error(() => resolveEnvironmentConfig([1], 'dev')), 'the file must be a mapping with an environments: key, not a array');
  assert.equal(error(() => resolveEnvironmentConfig({ environments: 'x' }, 'dev')), 'environments: must be a mapping of environment names, not a string');
  assert.equal(error(() => resolveEnvironmentConfig({ environments: { dev: [1] } }, 'dev')), 'environments.dev must be a mapping, not a array');
  assert.equal(error(() => resolveEnvironmentConfig({ environments: { dev: { inherits: 'shared' }, shared: 5 } }, 'dev')), 'environments.shared (inherited by dev) must be a mapping');
  assert.match(error(() => resolveEnvironmentConfig({ environments: { dev: { env: { A: 1 } } } }, 'dev')), /^every env: must be a list of \{name, value\} entries/);
  assert.match(error(() => resolveEnvironmentConfig({ environments: { global: { env: ['x'] } } }, 'dev')), /^every env: must be a list/);
  assert.equal(error(() => resolveEnvironmentConfig({ environments: { dev: { inherits: 3 } } }, 'dev')), 'environments.dev.inherits must be the name of another environment');
});

test('globalEnv and stagedConfig', () => {
  const doc = parseYamlDocument(CONFIG, 'c');
  assert.deepEqual(globalEnv(doc), [{ name: 'LOG_LEVEL', value: 'info' }, { name: 'REGION', value: 'example-region' }]);
  assert.deepEqual(globalEnv({}), []);
  assert.deepEqual(stagedConfig(doc, 'prod'), { env: [{ name: 'STAGED', value: '1' }] });
  assert.deepEqual(stagedConfig(doc, 'stage'), {});
  assert.equal(error(() => stagedConfig({ environments: { 'stage-staged': 'x' } }, 'stage')), 'environments.stage-staged must be a mapping');
});

test('typeName uses YAML names', () => {
  assert.deepEqual([null, undefined, true, 1, 's', [], {}].map(typeName), ['null', 'null', 'boolean', 'number', 'string', 'array', 'object']);
});

test('a YAML error reports the location without echoing the invalid config text', () => {
  assert.throws(() => parseYamlDocument('environments: [\n  private-value\n', 'f.yaml'), (issue: unknown) => {
    assert.ok(issue instanceof ConfigError);
    assert.equal(issue.message, 'Could not parse f.yaml');
    assert.match(issue.hintLines.join(' '), /line [0-9]+, column [0-9]+/);
    assert.doesNotMatch(issue.hintLines.join(' '), /private-value/);
    return true;
  });
});

test('an unreadable default config stops before parsing and keeps OS diagnostics private', async () => {
  const read = async () => { throw Object.assign(new Error('private filesystem details'), { code: 'EACCES' }); };
  await assert.rejects(loadAppConfig('', read), (issue: unknown) => {
    assert.ok(issue instanceof ConfigError);
    assert.equal(issue.message, 'Could not read .opsbay/config.yaml');
    assert.match(issue.hintLines.join(' '), /readable by the runner/);
    return true;
  });
});

test('an explicit config_file reads only that path and keeps its settings', async () => {
  const read = async (path: string) => {
    assert.equal(path, 'apps/web/.opsbay/config.yaml');
    return 'environments: { stage: { replicas: 3 } }';
  };
  assert.deepEqual(await loadAppConfig('apps/web/.opsbay/config.yaml', read), { environments: { stage: { replicas: 3 } } });
});
