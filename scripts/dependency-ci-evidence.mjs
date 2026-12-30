// Credentialless provenance from the actual checked-out GitHub PR merge commit.
// The controller independently checks the event, native run/job/App identities,
// candidate tree and this artifact's registry SHA256. A PR comment is not proof.
import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const REPO = 'opsbay-cloud/deploy-actions';
const REPO_ID = 1488104117;
const BOT_ID = 49699333;
const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value) && !/^0+$/.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
const identity = repo => repo?.id === REPO_ID && repo.full_name === REPO;
const require = (condition, message) => { if (!condition) throw new Error(message); };

export function evidence(event, env, git) {
  const pr = event.pull_request;
  require(env.GITHUB_EVENT_NAME === 'pull_request' && env.GITHUB_REPOSITORY === REPO &&
    Number(env.GITHUB_REPOSITORY_ID) === REPO_ID && identity(event.repository) &&
    identity(pr?.head?.repo) && identity(pr?.base?.repo) && pr.base.ref === 'main' &&
    pr.state === 'open' && pr.draft === false && pr.user?.id === BOT_ID &&
    pr.user.login === 'dependabot[bot]' && pr.user.type === 'Bot' &&
    positive(pr.number) && event.number === pr.number &&
    env.GITHUB_REF === `refs/pull/${pr.number}/merge`, 'unexpected native pull-request identity');
  const head = pr.head.sha, base = pr.base.sha, merge = env.GITHUB_SHA;
  require([head, base, merge].every(sha) && git('rev-parse', 'HEAD') === merge, 'wrong checkout');
  const headers = git('cat-file', '-p', merge).split(/\n\n/, 1)[0].split('\n');
  const parents = headers.filter(line => line.startsWith('parent ')).map(line => line.slice(7));
  const tree = git('rev-parse', 'HEAD^{tree}');
  require(parents.length === 2 && parents[0] === base && parents[1] === head &&
    sha(tree) && headers.filter(line => line.startsWith('tree ')).join('') === 'tree ' + tree,
    'wrong merge-tree parents or tree');
  const run = Number(env.GITHUB_RUN_ID), attempt = Number(env.GITHUB_RUN_ATTEMPT);
  require(positive(run) && positive(attempt) &&
    env.GITHUB_WORKFLOW_REF === `${REPO}/.github/workflows/ci.yml@${env.GITHUB_REF}`,
    'wrong native workflow attempt');
  return {
    schema: 1, repository: REPO, repository_id: REPO_ID, number: pr.number,
    head_sha: head, base_sha: base, merge_sha: merge, merge_tree_sha: tree,
    run_id: run, run_attempt: attempt,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8', timeout: 10000 }).trimEnd();
  const result = evidence(event, process.env, git);
  // Fixed output file, no user-controlled path and no credentials or log content.
  writeFileSync('dependency-ci-evidence.json', JSON.stringify(result) + '\n', { flag: 'wx', mode: 0o600 });
}
