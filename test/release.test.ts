import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/release.mjs', import.meta.url));

type PublicationFault = 'failed-create' | 'mutable-release' | 'changed-before-create' | 'changed-during-create';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'deploy-actions-release-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const repo = join(root, 'repo');
  const bin = join(root, 'bin');
  const releases = join(root, 'releases');
  mkdirSync(repo);
  mkdirSync(bin);
  mkdirSync(releases);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Release test');
  git('config', 'user.email', 'test@example.test');
  const key = join(root, 'test-signing-key');
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key]);
  const signers = join(root, 'allowed-signers');
  writeFileSync(signers, 'test@example.test ' + readFileSync(key + '.pub', 'utf8'));
  git('config', 'gpg.format', 'ssh');
  git('config', 'gpg.ssh.allowedSignersFile', signers);
  git('config', 'user.signingKey', key);
  git('config', 'commit.gpgSign', 'true');
  git('config', 'tag.gpgSign', 'false');
  git('init', '-q', '--bare', join(root, 'remote.git'));
  git('remote', 'add', 'origin', join(root, 'remote.git'));
  writeFileSync(join(bin, 'gh'), `#!/usr/bin/env node
const { execFileSync } = require('node:child_process');
const { existsSync, readFileSync, readdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const [, , group, command, tag, ...args] = process.argv;
if (group === 'api' && command.includes('/releases/tags/')) {
  const endpointTag = command.split('/').pop();
  const release = JSON.parse(readFileSync(join(process.env.RELEASES, endpointTag), 'utf8'));
  console.log(JSON.stringify({ tag_name: release.tagName, draft: release.isDraft, prerelease: release.isPrerelease, immutable: release.immutable }));
  process.exit(0);
}
if (group === 'api' && command.includes('/git/')) {
  const sha = command.split('/').pop();
  const kind = command.includes('/tags/') ? 'tag' : 'commit';
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
  if (git('cat-file', '-t', sha) !== kind) process.exit(1);
  let verified = true;
  try { git('verify-' + kind, sha); } catch { verified = false; }
  const result = { sha, verification: { verified, reason: verified ? 'valid' : 'unsigned' } };
  if (kind === 'tag') {
    const headers = git('cat-file', '-p', sha).split('\\n');
    result.tag = headers.find(line => line.startsWith('tag ')).slice(4);
    result.object = { type: headers[1].slice(5), sha: headers[0].slice(7) };
  }
  console.log(JSON.stringify(result));
  process.exit(0);
}
if (group === 'api') {
  for (const name of readdirSync(process.env.RELEASES)) {
    const release = JSON.parse(readFileSync(join(process.env.RELEASES, name), 'utf8'));
    if (!release.isDraft && !release.isPrerelease) console.log(release.tagName);
  }
  process.exit(0);
}
const release = join(process.env.RELEASES, tag);
if (group !== 'release') process.exit(2);
if (command === 'view') {
  if (process.env.PUBLICATION_FAULT === 'changed-before-create') {
    execFileSync('git', ['push', '-q', '--force', 'origin', 'HEAD:refs/tags/' + tag]);
  }
  if (!existsSync(release)) process.exit(1);
  process.stdout.write(readFileSync(release));
} else if (command === 'create') {
  if (process.env.PUBLICATION_FAULT === 'failed-create') process.exit(1);
  if (!args.includes('--verify-tag') || existsSync(release)) process.exit(2);
  execFileSync('git', ['ls-remote', '--exit-code', 'origin', 'refs/tags/' + tag]);
  if (process.env.PUBLICATION_FAULT === 'changed-during-create') {
    execFileSync('git', ['push', '-q', '--force', 'origin', 'HEAD:refs/tags/' + tag]);
  }
  writeFileSync(release, JSON.stringify({ tagName: tag, isDraft: false, isPrerelease: false, immutable: process.env.PUBLICATION_FAULT !== 'mutable-release' }));
} else process.exit(2);
`, { mode: 0o755 });
  return {
    git,
    publish(version: string, fault?: PublicationFault) {
      return spawnSync(process.execPath, [script, version], {
        cwd: repo, encoding: 'utf8',
        env: { ...process.env, PATH: bin + delimiter + process.env.PATH, RELEASES: releases, PUBLICATION_FAULT: fault ?? '' },
      });
    },
    commit(version: string, prepare = true) {
      writeFileSync(join(repo, 'package.json'), JSON.stringify({ version }));
      writeFileSync(join(repo, 'CHANGELOG.md'), `## [${version}]\n\nRelease notes.\n`);
      git('add', 'package.json', 'CHANGELOG.md');
      git('commit', '-q', '-m', version);
      if (prepare) {
        const name = `v${version}`;
        const major = 'v' + version.split('.')[0];
        git('tag', '-s', name, '-m', version);
        git('tag', '-fs', major, '-m', version);
        git('push', '-q', '--atomic', 'origin', `refs/tags/${name}`,
          `refs/tags/${major}:refs/tags/release-candidates/${name}-major`);
      }
      return git('rev-parse', 'HEAD');
    },
    tag(name: string) {
      return git('ls-remote', 'origin', `refs/tags/${name}^{}`).split(/\s/)[0];
    },
    draft(tag: string) {
      writeFileSync(join(releases, tag), JSON.stringify({ tagName: tag, isDraft: true, isPrerelease: false }));
    },
    hasRelease(tag: string) {
      return existsSync(join(releases, tag));
    },
    blockFloatingPush(block: boolean) {
      const hook = join(root, 'remote.git', 'hooks', 'update');
      if (block) writeFileSync(hook, '#!/bin/sh\n[ "$1" != refs/tags/v1 ]\n', { mode: 0o755 });
      else rmSync(hook);
    },
  };
}

test('release failure preserves the floating tag, and retry finishes with the same version tag', (t) => {
  const f = fixture(t);
  const previous = f.commit('1.0.0');
  let result = f.publish('1.0.0');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(f.tag('v1'), previous);

  const current = f.commit('1.1.0');
  assert.notEqual(f.publish('1.1.0', 'failed-create').status, 0);
  assert.equal(f.tag('v1'), previous);
  assert.equal(f.tag('v1.1.0'), current);

  result = f.publish('1.1.0');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(f.tag('v1'), current);
  const refs = f.git('ls-remote', '--refs', 'origin');
  assert.doesNotMatch(refs, /release-candidates/);
  result = f.publish('1.1.0');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(f.git('ls-remote', '--refs', 'origin'), refs);

  f.git('checkout', '-q', '--detach', previous);
  result = f.publish('1.0.0');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(f.git('ls-remote', '--refs', 'origin'), refs);
});

test('release refuses conflicting version tags and draft releases', (t) => {
  const f = fixture(t);
  const original = f.commit('1.0.0');
  f.draft('v1.0.0');
  let result = f.publish('1.0.0');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /published release/);
  assert.equal(f.tag('v1'), '');

  f.git('commit', '--allow-empty', '-q', '-m', 'Different source');
  result = f.publish('1.0.0');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /different commit/);
  assert.equal(f.tag('v1.0.0'), original);
  assert.equal(f.tag('v1'), '');
});

test('a mutable release cannot advance the major, including on retry', (t) => {
  const f = fixture(t);
  f.commit('1.0.0');
  for (const fault of ['mutable-release', undefined] as const) {
    const result = f.publish('1.0.0', fault);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /immutable release/);
    assert.equal(f.hasRelease('v1.0.0'), true);
    assert.equal(f.tag('v1'), '');
  }
});

for (const fault of ['changed-before-create', 'changed-during-create'] as const) {
  test(`the major stays put when the signed version tag changes (${fault})`, (t) => {
    const f = fixture(t);
    const first = f.commit('1.0.0');
    let result = f.publish('1.0.0');
    assert.equal(result.status, 0, result.stderr);
    f.commit('1.1.0');
    result = f.publish('1.1.0', fault);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /refs\/tags\/v1\.1\.0 changed after its signature was verified/);
    assert.equal(f.hasRelease('v1.1.0'), fault === 'changed-during-create');
    assert.equal(f.tag('v1'), first);
  });
}

test('an older release cannot advance a floating tag while a newer published release awaits retry', (t) => {
  const f = fixture(t);
  const previous = f.commit('1.0.0');
  let result = f.publish('1.0.0');
  assert.equal(result.status, 0, result.stderr);

  const intermediate = f.commit('1.1.0');
  const newest = f.commit('1.2.0');
  f.blockFloatingPush(true);
  result = f.publish('1.2.0');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /hook declined/);
  assert.equal(f.tag('v1'), previous);
  assert.equal(f.tag('v1.2.0'), newest);

  f.blockFloatingPush(false);
  f.git('checkout', '-q', '--detach', intermediate);
  result = f.publish('1.1.0');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /v1\.2\.0.*retry/i);
  assert.equal(f.tag('v1'), previous);

  f.git('checkout', '-q', '--detach', newest);
  result = f.publish('1.2.0');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(f.tag('v1'), newest);
});

test('release requires a verified commit and signed annotated tags before publishing', (t) => {
  const f = fixture(t);
  const commit = f.commit('1.0.0', false);
  let result = f.publish('1.0.0');
  assert.match(result.stderr, /Prepare the signed annotated tag v1.0.0/);

  f.git('tag', 'v1.0.0');
  f.git('push', '-q', 'origin', 'refs/tags/v1.0.0');
  result = f.publish('1.0.0');
  assert.match(result.stderr, /annotated tags/);

  f.git('tag', '-af', 'v1.0.0', '-m', 'Unsigned');
  f.git('push', '-q', '--force', 'origin', 'refs/tags/v1.0.0');
  result = f.publish('1.0.0');
  assert.match(result.stderr, /verify the signature on v1.0.0/);

  f.git('tag', '-sf', 'v1.0.0', '-m', 'Signed');
  f.git('push', '-q', '--force', 'origin', 'refs/tags/v1.0.0');
  result = f.publish('1.0.0');
  assert.match(result.stderr, /Push a signed v1 tag object/);

  f.git('tag', '-s', 'v2', '-m', 'Wrong embedded tag');
  f.git('push', '-q', 'origin', 'refs/tags/v2:refs/tags/release-candidates/v1.0.0-major');
  result = f.publish('1.0.0');
  assert.match(result.stderr, /signed tag must name v1/);
  assert.equal(f.tag('v1'), '');

  f.git('tag', '-s', 'v1', '-m', 'Initial major');
  f.git('push', '-q', 'origin', 'refs/tags/v1');
  result = f.publish('1.0.0');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(f.tag('v1'), commit);

  f.git('config', 'commit.gpgSign', 'false');
  f.commit('1.1.0');
  result = f.publish('1.1.0');
  assert.match(result.stderr, /verify the signature on the release commit/);
  assert.equal(f.tag('v1'), commit);
});
