import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const stableVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const version = process.argv[2];
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const packageVersion = () => JSON.parse(readFileSync('package.json', 'utf8')).version;

function verifiedObject(kind, id, label) {
  const response = spawnSync('gh', ['api', `repos/{owner}/{repo}/git/${kind}/${id}`], { encoding: 'utf8' });
  if (response.error) throw response.error;
  if (response.status !== 0) {
    throw new Error(`Could not verify ${label} on GitHub. Check repository access and that signed commits and annotated tags are pushed.`);
  }
  const result = JSON.parse(response.stdout);
  if (result.sha !== id || result.verification?.verified !== true || result.verification.reason !== 'valid') {
    throw new Error(`GitHub must verify the signature on ${label} before release.`);
  }
  return result;
}

function signedTagTarget(id, name) {
  if (!id) throw new Error(`Prepare the signed annotated tag ${name} before release.`);
  const tag = verifiedObject('tags', id, name);
  if (tag.tag !== name || tag.object?.type !== 'commit' || !/^[0-9a-f]{40}$/.test(tag.object.sha)) {
    throw new Error(`The signed tag must name ${name} and point directly to a commit.`);
  }
  return tag.object.sha;
}

function releaseNotes() {
  const lines = readFileSync('CHANGELOG.md', 'utf8').split(/\r?\n/);
  const header = `## [${version}]`;
  const start = lines.findIndex(line => line.startsWith(header));
  if (start < 0) throw new Error(`CHANGELOG.md has no entry for ${version}.`);
  const end = lines.findIndex((line, index) => index > start && line.startsWith('## ['));
  return lines.slice(start, end < 0 ? undefined : end).join('\n');
}

function compareVersions(left, right) {
  const parts = left.split('.');
  const rightParts = right.split('.');
  const difference = parts.findIndex((part, index) => part !== rightParts[index]);
  return difference === -1 ? 0 : BigInt(parts[difference]) > BigInt(rightParts[difference]) ? 1 : -1;
}

function latestPublishedVersion(major) {
  const tags = execFileSync('gh', ['api', 'repos/{owner}/{repo}/releases?per_page=100', '--paginate',
    '--jq', '.[] | select(.draft == false and .prerelease == false) | .tag_name'], { encoding: 'utf8' });
  let latest = null;
  for (const tag of tags.split('\n')) {
    if (!tag.startsWith(`v${major}.`)) continue;
    const candidate = tag.slice(1);
    if (stableVersion.test(candidate) && (latest === null || compareVersions(candidate, latest) > 0)) {
      latest = candidate;
    }
  }
  return latest;
}

function verifyVersionRef(tag, expectedTagId) {
  const ref = `refs/tags/${tag}`;
  const actual = git('ls-remote', '--refs', 'origin', ref).split('\t')[0];
  if (actual !== expectedTagId) {
    throw new Error(`${ref} changed after its signature was verified. Check the exact release before retrying.`);
  }
}

function ensureRelease(tag, expectedTagId, notes, olderThanFloatingTag) {
  const result = spawnSync('gh', ['release', 'view', tag, '--json', 'tagName,isDraft,isPrerelease'], { encoding: 'utf8' });
  if (result.error) throw result.error;
  if (result.status === 0) {
    const existing = JSON.parse(result.stdout);
    if (existing.tagName !== tag || existing.isDraft !== false || existing.isPrerelease !== false) {
      throw new Error(`${tag} must have a published release before the floating tag can advance.`);
    }
  }
  verifyVersionRef(tag, expectedTagId);
  if (result.status !== 0) {
    execFileSync('gh', ['release', 'create', tag, '--verify-tag', '--title', `Opsbay Deploy Actions ${version}`,
      '--notes-file', '-', ...(olderThanFloatingTag ? ['--latest=false'] : [])], { input: notes, stdio: ['pipe', 'inherit', 'inherit'] });
  }
  const release = JSON.parse(execFileSync('gh', ['api', `repos/{owner}/{repo}/releases/tags/${tag}`], { encoding: 'utf8' }));
  if (release.tag_name !== tag || release.draft !== false || release.prerelease !== false) {
    throw new Error(`${tag} must have a published release before the floating tag can advance.`);
  }
  if (release.immutable !== true) {
    throw new Error(`GitHub must confirm ${tag} is an immutable release before the floating tag can advance.`);
  }
  verifyVersionRef(tag, expectedTagId);
}

function publish() {
  if (!stableVersion.test(version ?? '') || packageVersion() !== version) {
    throw new Error('The release needs a stable version that matches package.json.');
  }
  const notes = releaseNotes();
  const commit = git('rev-parse', 'HEAD');
  const tag = `v${version}`;
  const major = version.split('.')[0];
  const floatingTag = `v${major}`;
  const versionRef = `refs/tags/${tag}`;
  const floatingRef = `refs/tags/${floatingTag}`;
  const preparedRef = `refs/tags/release-candidates/${tag}-major`;
  const remoteRefs = new Map(git('ls-remote', '--refs', 'origin', versionRef, floatingRef, preparedRef)
    .split('\n').filter(Boolean).map(line => {
      const [objectId, ref] = line.split('\t');
      return [ref, objectId];
    }));
  const previousFloatingObject = remoteRefs.get(floatingRef) ?? '';
  let floatingComparison = -1;
  let floatingVersion = null;

  verifiedObject('commits', commit, 'the release commit');
  const versionTagId = remoteRefs.get(versionRef);
  if (signedTagTarget(versionTagId, tag) !== commit) {
    throw new Error(`${tag} already points to a different commit.`);
  }
  if (previousFloatingObject) {
    const floatingCommit = signedTagTarget(previousFloatingObject, floatingTag);
    git('fetch', '--no-tags', '--depth=1', 'origin', floatingCommit);
    const currentVersion = JSON.parse(git('show', `${floatingCommit}:package.json`)).version;
    if (typeof currentVersion !== 'string' || !stableVersion.test(currentVersion) || !currentVersion.startsWith(`${major}.`)) {
      throw new Error(`${floatingTag} does not point to a valid release of major ${major}.`);
    }
    floatingVersion = currentVersion;
    floatingComparison = compareVersions(currentVersion, version);
    if (floatingComparison === 0 && floatingCommit !== commit) {
      throw new Error(`${floatingTag} already points to a different commit for ${version}.`);
    }
  }

  const latest = latestPublishedVersion(major);
  const newerPublished = latest !== null && compareVersions(latest, version) > 0;
  if (newerPublished && (floatingVersion === null || compareVersions(floatingVersion, latest) < 0)) {
    throw new Error(`v${latest} is published. Retry its release to reconcile ${floatingTag} first.`);
  }
  const moveFloatingTag = !newerPublished && floatingComparison < 0;
  const prepared = remoteRefs.get(preparedRef);
  if (moveFloatingTag) {
    if (!prepared) throw new Error(`Push a signed ${floatingTag} tag object to ${preparedRef} before release.`);
    if (signedTagTarget(prepared, floatingTag) !== commit) {
      throw new Error(`The prepared ${floatingTag} tag points to a different commit.`);
    }
    git('fetch', '--no-tags', '--depth=1', 'origin', preparedRef);
    if (git('rev-parse', 'FETCH_HEAD') !== prepared) throw new Error(`${preparedRef} changed. Retry the release.`);
  }
  ensureRelease(tag, versionTagId, notes, newerPublished || floatingComparison > 0);
  if (moveFloatingTag) {
    git('push', '--atomic', `--force-with-lease=${floatingRef}:${previousFloatingObject}`,
      `--force-with-lease=${preparedRef}:${prepared}`, 'origin', `${prepared}:${floatingRef}`, `:${preparedRef}`);
  }
}

try {
  publish();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
