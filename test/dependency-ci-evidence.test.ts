import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evidence } from '../scripts/dependency-ci-evidence.mjs';

const repo = { id: 1488104117, full_name: 'opsbay-cloud/deploy-actions' };
const head = 'a'.repeat(40), base = 'b'.repeat(40), merge = 'c'.repeat(40), tree = 'd'.repeat(40);
const event = { number: 7, repository: repo, pull_request: {
  number: 7, state: 'open', draft: false,
  user: { id: 49699333, login: 'dependabot[bot]', type: 'Bot' },
  head: { repo, sha: head }, base: { repo, ref: 'main', sha: base },
}};
const env = { GITHUB_EVENT_NAME: 'pull_request', GITHUB_REPOSITORY: repo.full_name,
  GITHUB_REPOSITORY_ID: String(repo.id), GITHUB_REF: 'refs/pull/7/merge',
  GITHUB_SHA: merge, GITHUB_RUN_ID: '99', GITHUB_RUN_ATTEMPT: '2',
  GITHUB_WORKFLOW_REF: repo.full_name + '/.github/workflows/ci.yml@refs/pull/7/merge' };
const git = (...args: string[]) => args[0] === 'cat-file'
  ? `tree ${tree}\nparent ${base}\nparent ${head}\n\nmerge`
  : args[1] === 'HEAD^{tree}' ? tree : merge;

test('native exact merge-tree evidence binds repo, PR, head/base/tree and run attempt', () => {
  assert.deepEqual(evidence(event, env, git), {
    schema: 1, repository: repo.full_name, repository_id: repo.id, number: 7,
    head_sha: head, base_sha: base, merge_sha: merge, merge_tree_sha: tree, run_id: 99, run_attempt: 2,
  });
});
test('refuses foreign/draft/malicious bot or wrong source event', () => {
  for (const candidate of [
    {...event, pull_request: {...event.pull_request, draft:true}},
    {...event, pull_request: {...event.pull_request, user:{...event.pull_request.user, id:2}}},
    {...event, pull_request: {...event.pull_request, head:{...event.pull_request.head, repo:{...repo,id:2}}}},
  ]) assert.throws(() => evidence(candidate, env, git));
  for (const input of [{...env,GITHUB_REF:'refs/heads/main'}, {...env,GITHUB_EVENT_NAME:'pull_request_target'},
    {...env,GITHUB_RUN_ATTEMPT:'0'}, {...env,GITHUB_WORKFLOW_REF:'foreign'}]) {
    assert.throws(() => evidence(event,input,git));
  }
});
test('refuses mismatched checkout or merge parents/tree', () => {
  assert.throws(() => evidence(event,env,() => head));
  assert.throws(() => evidence(event,env,(...args:string[])=>args[0]==='cat-file' ? git(...args).replace(base,head) : git(...args)));
  assert.throws(() => evidence(event,env,(...args:string[])=>args[0]==='cat-file' ? git(...args).replace(tree,head) : git(...args)));
});
