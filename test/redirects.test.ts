import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConfigError } from '../src/core/config.ts';
import { loadRedirects, parseRedirectsCsv, parseRedirectsYaml, type RedirectFs } from '../src/core/redirects.ts';

function error(fn: () => unknown): string {
  try { fn(); } catch (e) { if (e instanceof ConfigError) return e.message; throw e; }
  throw new Error('expected a ConfigError');
}

function fs(files: Record<string, string>): RedirectFs {
  return { exists: async (p) => p in files, read: async (p) => files[p]! };
}

test('YAML: a redirects list with optional status passes through; an empty list is allowed', () => {
  assert.deepEqual(parseRedirectsYaml('redirects:\n  - { from: /a, to: /b }\n  - { from: /c, to: /d, status: 302 }\n', 'r.yaml'),
    [{ from: '/a', to: '/b' }, { from: '/c', to: '/d', status: 302 }]);
  assert.deepEqual(parseRedirectsYaml('redirects: []\n', 'r.yaml'), []);
});

test('YAML: refusals name the structure problem', () => {
  assert.equal(error(() => parseRedirectsYaml('- /a\n', 'r.yaml')), 'Unexpected structure in r.yaml: expected a top-level redirects: list');
  assert.equal(error(() => parseRedirectsYaml('redirects: { from: /a }\n', 'r.yaml')), 'Unexpected structure in r.yaml: expected a top-level redirects: list');
  assert.equal(error(() => parseRedirectsYaml('redirects:\n  - { from: /a, to: /b }\n  - { from: /c }\n', 'r.yaml')), 'Unexpected structure in r.yaml: entry 2 needs from: and to:');
  assert.equal(error(() => parseRedirectsYaml('', 'r.yaml')), 'Unexpected structure in r.yaml: expected a top-level redirects: list');
});

test('CSV: comma, semicolon and tab separators, header case, default status', () => {
  const expected = [{ from: '/old', to: '/new', status: 301 }, { from: '/x', to: 'https://y', status: 302 }];
  assert.deepEqual(parseRedirectsCsv('From,To,Status\n/old,/new,\n/x,https://y,302\n'), expected);
  assert.deepEqual(parseRedirectsCsv('from;to;status\r\n/old;/new;\r\n/x;https://y;302\r\n'), expected);
  assert.deepEqual(parseRedirectsCsv('from\tto\tstatus\n/old\t/new\t\n/x\thttps://y\t302\n'), expected);
  assert.deepEqual(parseRedirectsCsv('to,from\n/new,/old\n'), [{ from: '/old', to: '/new', status: 301 }]);
});

test('CSV: quoted fields may contain the separator; a BOM and blank lines are ignored', () => {
  assert.deepEqual(parseRedirectsCsv('﻿from,to\n\n"/a,b",/c\n\n'), [{ from: '/a,b', to: '/c', status: 301 }]);
  assert.deepEqual(parseRedirectsCsv('from;to\n"/q;1";"/with ""quotes"""\n'), [{ from: '/q;1', to: '/with "quotes"', status: 301 }]);
});

test('CSV: ambiguous header separators are resolved by consistent column counts', () => {
  assert.deepEqual(parseRedirectsCsv('from;to;status\n/a,b;/c;\n/d;/e,f;301\n'), [{ from: '/a,b', to: '/c', status: 301 }, { from: '/d', to: '/e,f', status: 301 }]);
});

test('CSV: every refusal message', () => {
  assert.equal(error(() => parseRedirectsCsv('')), 'the file is empty — to clear CI-managed redirects, set `redirects: []` in the YAML redirects file');
  assert.equal(error(() => parseRedirectsCsv('   \n\n')), 'the file is empty — to clear CI-managed redirects, set `redirects: []` in the YAML redirects file');
  assert.equal(error(() => parseRedirectsCsv('from|to\n/a|/b\n')), 'cannot detect the column separator — use comma, semicolon or tab, with a header row: from,to,status');
  assert.equal(error(() => parseRedirectsCsv('source,target\n/a,/b\n')), "the header row needs 'from' and 'to' columns (found: source, target)");
  assert.equal(error(() => parseRedirectsCsv('from,to\n/a,\n')), 'line 2: every row needs both \'from\' and \'to\' (got from="/a", to="")');
  assert.equal(error(() => parseRedirectsCsv('from,to,status\n/a,/b,200\n')), 'line 2: status must be 301, 302, 307 or 308 (got "200")');
  assert.equal(error(() => parseRedirectsCsv('from,to\n')), 'no redirect rows — to clear CI-managed redirects, set `redirects: []` in the YAML redirects file');
  assert.equal(error(() => parseRedirectsCsv('from,to\n"/a,/b\n')), 'line 3: unterminated quoted field');
});

test('loadRedirects picks the configured file, then its .csv sibling, else null', async () => {
  const yaml = await loadRedirects('.opsbay/redirects.yaml', fs({ '.opsbay/redirects.yaml': 'redirects: []\n', '.opsbay/redirects.csv': 'from,to\n/a,/b\n' }));
  assert.deepEqual(yaml, { entries: [], source: '.opsbay/redirects.yaml' });
  const csv = await loadRedirects('.opsbay/redirects.yaml', fs({ '.opsbay/redirects.csv': 'from,to\n/a,/b\n' }));
  assert.deepEqual(csv, { entries: [{ from: '/a', to: '/b', status: 301 }], source: '.opsbay/redirects.csv' });
  assert.equal(await loadRedirects('.opsbay/redirects.yaml', fs({})), null);
  assert.equal(await loadRedirects('custom.csv', fs({})), null);
});
