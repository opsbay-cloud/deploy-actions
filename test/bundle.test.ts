import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const NAMES = ['deploy', 'pr', 'promote', 'release', 'registry-login', 'runtime-secrets'];
const BUILTINS = new Set(['fs', 'path', 'url', 'crypto', 'os', 'util', 'events', 'stream', 'http', 'https', 'net', 'tls', 'zlib', 'buffer', 'child_process', 'assert', 'readline', 'process', 'querystring', 'string_decoder', 'timers', 'dns', 'module', 'worker_threads', 'perf_hooks', 'async_hooks', 'diagnostics_channel', 'http2', 'tty', 'v8', 'vm']);

function isBuiltin(spec: string): boolean {
  return spec.startsWith('node:') || BUILTINS.has(spec) || BUILTINS.has(spec.split('/')[0] as string);
}

test('committed bundles are up to date', () => {
  execFileSync(process.execPath, ['build.mjs', '--check'], { cwd: root, stdio: 'pipe' });
});

for (const name of NAMES) {
  test(`${name} bundle starts and rejects an HTTP API address`, () => {
    const result = spawnSync(process.execPath, [`actions/${name}/dist/index.js`], {
      cwd: root,
      env: { INPUT_API_URL: 'http://example.test', INPUT_TOKEN: 'synthetic-test-token' },
      encoding: 'utf8',
      timeout: 5000,
    });
    assert.ifError(result.error);
    assert.equal(result.stderr, '');
    assert.equal(result.status, 1);
    assert.match(result.stdout, /::error::api_url must be the Opsbay API origin over HTTPS/);
  });

  test(`${name} starts through a symlinked directory and stays idle when imported`, (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'action-entry-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const checkout = join(dir, 'linked checkout');
    symlinkSync(root, checkout, 'dir');
    const script = join(checkout, 'actions', name, 'dist', 'index.js');
    const opts = { env: { INPUT_API_URL: 'http://example.test', INPUT_TOKEN: 'example-token' }, encoding: 'utf8' as const, timeout: 5000 };
    const started = spawnSync(process.execPath, [script], opts);
    assert.ifError(started.error);
    assert.equal(started.status, 1);
    assert.match(started.stdout, /::error::api_url must be the Opsbay API origin over HTTPS/);
    const imported = spawnSync(process.execPath, ['--input-type=module', '-e', "await import('./actions/" + name + "/dist/index.js')"], { ...opts, cwd: checkout });
    assert.ifError(imported.error);
    assert.equal(imported.status, 0);
    assert.equal(imported.stdout, '');
  });

  test(`${name} bundle is self-contained`, () => {
    const file = `${root}actions/${name}/dist/index.js`;
    assert.ok(existsSync(file), `${file} exists`);
    const text = readFileSync(file, 'utf8');
    assert.ok(text.split('\n')[0]?.startsWith('// Opsbay Deploy Actions '), 'banner on first line');
    const specs = [...text.matchAll(/require\(["']([^"']+)["']\)/g), ...text.matchAll(/from ["']([^"']+)["']/g)].map((m) => m[1] as string);
    const external = specs.filter((s) => !isBuiltin(s));
    assert.deepEqual(external, [], `non-builtin imports: ${external.join(', ')}`);
  });
}

test('action.yml files match the code', () => {
  execFileSync(process.execPath, ['scripts/check-actions.mjs'], { cwd: root, stdio: 'pipe' });
});
