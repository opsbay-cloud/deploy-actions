import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';

test('Dependabot covers the source npm lock and workflow Actions without a PR flood', () => {
  const config = parse(readFileSync(new URL('../.github/dependabot.yml', import.meta.url), 'utf8'));
  assert.equal(config.version, 2);
  assert.deepEqual(config.updates.map((row: Record<string, unknown>) => row['package-ecosystem']).sort(),
    ['github-actions', 'npm']);
  for (const row of config.updates) {
    assert.equal(row.directory, '/');
    assert.equal(row['open-pull-requests-limit'], row['package-ecosystem'] === 'npm' ? 3 : 1);
    assert.deepEqual(row.cooldown, {'default-days': 7});
    assert.equal(row.schedule.interval, 'weekly');
    assert.equal(row['target-branch'], undefined);
    assert.deepEqual(row.allow, [{'dependency-name': '*', 'update-types':
      ['version-update:semver-minor', 'version-update:semver-patch']}]);
    assert.ok(Object.keys(row.groups).length > 0);
  }
  const npm = config.updates.find((row: Record<string, unknown>) => row['package-ecosystem'] === 'npm');
  assert.equal(Object.keys(npm.groups)[0], 'node-types-patch');
  assert.deepEqual(npm.groups['node-types-patch'], {'dependency-type': 'development', patterns: ['@types/node'], 'update-types': ['patch']});
  assert.deepEqual(config.updates.find((row: Record<string, unknown>) => row['package-ecosystem'] === 'github-actions').ignore,
    [{'dependency-name': 'opsbay-cloud/*'}]);
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
  assert.deepEqual(lock.packages[''].dependencies, pkg.dependencies);
  assert.deepEqual(lock.packages[''].devDependencies, pkg.devDependencies);
});
