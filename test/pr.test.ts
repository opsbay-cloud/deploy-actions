import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COMMENT_MARKER, INPUTS, run } from '../src/pr/main.ts';
import { json, testPorts, workflowEnv, type RecordedRequest, type RouteHandler } from './helpers.ts';

const PR = { number: 17, branch: 'feature/cart', headSha: 'c'.repeat(40), title: 'Cart', url: 'https://github.com/acme/shop/pull/17' };
const BASE = { api_url: 'https://api.opsbay.cloud', token: 'sample-token', operation: 'create', image_tag: 'pr-17-abc', github_token: 'ghs_job' };

const created = () => json(200, { data: { success: true, prUrl: 'https://pr.example.test', namespace: 'acme-shop-pr-17', gitCommitSha: 'd'.repeat(40), message: 'PR environment created' } });
const isGitHub = (r: RecordedRequest) => r.url.startsWith('https://api.github.com/');

function routes(api: () => Response, github: RouteHandler = (r) => (r.method === 'GET' ? json(200, []) : json(201, { id: 9 }))): RouteHandler {
  return (request, index) => (isGitHub(request) ? github(request, index) : api());
}

test('INPUTS lists every input the action reads', () => {
  assert.deepEqual([...INPUTS].sort(), ['api_url', 'app', 'comment_on_pr', 'config_file', 'github_token', 'image_tag', 'operation', 'token']);
});

test('create sends the pull request fields and the pr config, writes outputs and comments on the PR', async () => {
  const env = workflowEnv({ pullRequest: PR, inputs: BASE });
  const t = testPorts(env, routes(created), { '.opsbay/config.yaml': 'environments:\n  pr:\n    replicas: 1\n    env: [{ name: MODE, value: review }]\n' });
  assert.equal(await run(env, t.ports), 0);
  assert.equal(t.requests[0]!.url, 'https://api.opsbay.cloud/api/v1/pr');
  assert.equal(t.requests[0]!.headers['x-platform-action'], 'pr/dev');
  assert.deepEqual(t.requests[0]!.body, {
    action: 'create', app: 'shop', pr_number: 17, pr_branch: 'feature/cart', image_tag: 'pr-17-abc', commit_sha: 'c'.repeat(40), pr_title: 'Cart',
    pr_url: 'https://github.com/acme/shop/pull/17', config: { replicas: 1, env: [{ name: 'MODE', value: 'review' }] },
  });
  const out = t.reporter.outputs();
  assert.equal(out.outcome, 'accepted');
  assert.equal(out.pr_url, 'https://pr.example.test/');
  assert.equal(out.namespace, undefined);
  assert.equal(out.git_commit_sha, undefined);
  assert.equal(out.message, 'PR environment created');
  const github = t.requests.filter(isGitHub);
  assert.equal(github.length, 2);
  assert.equal(github[0]!.url, 'https://api.github.com/repos/acme/shop/issues/17/comments?per_page=100');
  assert.equal(github[0]!.headers.authorization, 'Bearer ghs_job');
  assert.equal(github[1]!.method, 'POST');
  const body = (github[1]!.body as { body: string }).body;
  assert.ok(body.startsWith(COMMENT_MARKER));
  const address = 'https://pr.example.test/';
  assert.match(t.reporter.lines.join('\n'), /Opsbay PR environment v/);
  assert.equal(t.reporter.lines.at(-1), `✓ PR environment accepted · ${address}`);
  assert.ok(body.includes(`**PR address** <${address}>`));
  assert.ok(body.includes('| **Branch** | `feature/cart` |'));
  assert.ok(t.reporter.lines.includes('PR comment created on PR #17'));
  assert.match(t.reporter.summary, /PR environment request accepted/);
  assert.match(t.reporter.summary, /Pull request\*\* #17/);
  assert.ok(t.reporter.summary.includes(`**PR address** <${address}>`));
  assert.doesNotMatch(t.reporter.summary, /\bLive\b/);
  assert.deepEqual(t.reporter.lines.slice(0, 2), ['::add-mask::sample-token', '::add-mask::ghs_job']);
});

test('an existing marked comment is updated', async () => {
  const env = workflowEnv({ pullRequest: PR, inputs: { ...BASE, operation: 'update' } });
  const t = testPorts(env, routes(created, (r) => {
    if (r.url.endsWith('/user')) return json(403, {});
    if (r.method === 'GET') return json(200, [{ id: 31, user: { login: 'github-actions[bot]', type: 'Bot' }, body: `${COMMENT_MARKER}\nold` }]);
    return json(200, { id: 31 });
  }));
  assert.equal(await run(env, t.ports), 0);
  assert.equal(t.reporter.outputs().outcome, 'accepted');
  assert.equal((t.requests[0]!.body as { action: string }).action, 'update');
  const github = t.requests.filter(isGitHub);
  assert.equal(github[2]!.method, 'PATCH');
  assert.equal(github[2]!.url, 'https://api.github.com/repos/acme/shop/issues/comments/31');
  assert.ok(t.reporter.lines.includes('PR comment updated on PR #17'));
});

test('remove skips config and comments and handles an already-removed environment', async () => {
  const env = workflowEnv({ pullRequest: PR, inputs: { ...BASE, operation: 'remove', image_tag: '' } });
  const t = testPorts(env, routes(() => json(404, { error: { code: 'NOT_FOUND', message: 'PR environment not found' } })), { '.opsbay/config.yaml': 'environments: [\n' });
  assert.equal(await run(env, t.ports), 0);
  assert.equal(t.requests.length, 1);
  assert.deepEqual(t.requests[0]!.body, { action: 'delete', app: 'shop', pr_number: 17, pr_branch: 'feature/cart', commit_sha: 'c'.repeat(40), pr_title: 'Cart', pr_url: 'https://github.com/acme/shop/pull/17' });
  assert.deepEqual(t.reporter.outputs(), { outcome: 'removed', message: 'PR environment already removed' });
  assert.ok(t.reporter.lines.includes('✓ PR environment already removed'));
  assert.match(t.reporter.summary, /PR environment already removed/);
  assert.doesNotMatch(t.reporter.summary, /PR address/);
});

test('remove reports a successful removal without exposing an address', async () => {
  const env = workflowEnv({ pullRequest: PR, inputs: { ...BASE, operation: 'remove', image_tag: '', config_file: 'missing/config.yaml' } });
  const t = testPorts(env, routes(created));
  assert.equal(await run(env, t.ports), 0);
  assert.equal((t.requests[0]!.body as { action: string }).action, 'delete');
  assert.equal(t.requests.length, 1);
  assert.equal(t.reporter.outputs().outcome, 'removed');
  assert.equal(t.reporter.outputs().pr_url, '');
  assert.doesNotMatch(t.reporter.summary, /PR address/);
});

test('outside a pull request event nothing is sent', async () => {
  const env = workflowEnv({ inputs: BASE });
  const t = testPorts(env, routes(created));
  assert.equal(await run(env, t.ports), 1);
  assert.equal(t.requests.length, 0);
  assert.ok(t.reporter.lines.includes('::error::This action must run on pull_request events'));
  assert.equal(t.reporter.outputs().outcome, 'failed');
});

test('create without image_tag, an unknown action and a bad config fail before any request', async () => {
  const noTagEnv = workflowEnv({ pullRequest: PR, inputs: { ...BASE, image_tag: '' } });
  const noTag = testPorts(noTagEnv, routes(created));
  assert.equal(await run(noTagEnv, noTag.ports), 1);
  assert.ok(noTag.reporter.lines.includes('::error::image_tag is required for create/update'));
  const badActionEnv = workflowEnv({ pullRequest: PR, inputs: { ...BASE, operation: 'destroy' } });
  const badAction = testPorts(badActionEnv, routes(created));
  assert.equal(await run(badActionEnv, badAction.ports), 1);
  assert.ok(badAction.reporter.lines.includes("::error::operation must be create, update or remove"));
  const badConfigEnv = workflowEnv({ pullRequest: PR, inputs: BASE });
  const badConfig = testPorts(badConfigEnv, routes(created), { '.opsbay/config.yaml': 'environments:\n  pr: 3\n' });
  assert.equal(await run(badConfigEnv, badConfig.ports), 1);
  assert.ok(badConfig.reporter.lines.includes('  environments.pr must be a mapping, not a number'));
  assert.ok(badConfig.reporter.lines.includes('  Expected: environments: pr: {replicas, resources, env: [{name, value}], inherits}.'));
  assert.equal(noTag.requests.length + badAction.requests.length + badConfig.requests.length, 0);
});

test('create and update refuse a missing config_file even when the default file exists', async () => {
  const path = 'apps/web/config.yaml';
  for (const operation of ['create', 'update']) {
    const env = workflowEnv({ pullRequest: PR, inputs: { ...BASE, operation, config_file: path } });
    const t = testPorts(env, routes(created), { '.opsbay/config.yaml': 'environments: {pr: {replicas: 1}}' });
    assert.equal(await run(env, t.ports), 1);
    assert.equal(t.requests.length, 0);
    assert.equal(t.reporter.outputs().outcome, 'failed');
    assert.ok(t.reporter.lines.includes(`::error::Config file not found: ${path}`));
    assert.ok(t.reporter.summary.includes(`Config file not found: ${path}`));
    assert.match(t.reporter.outputs().message!, /Check out the app repository/);
  }
});

test('an API refusal fails with the hint', async () => {
  const env = workflowEnv({ pullRequest: PR, inputs: BASE });
  const t = testPorts(env, routes(() => json(403, { error: { code: 'FORBIDDEN', message: 'pr_url is outside your organization' } })));
  assert.equal(await run(env, t.ports), 1);
  assert.ok(t.reporter.lines.includes('::error::Failed to create the PR environment for PR #17 (HTTP 403)'));
  assert.ok(t.reporter.lines.includes('  App: shop'));
  assert.match(t.reporter.summary, /PR environment request failed/);
  assert.doesNotMatch(t.reporter.summary, /PR address|outside your organization/);
});

test('a comment failure is a warning, not a failed step; comment_on_pr=false skips GitHub entirely', async () => {
  const failEnv = workflowEnv({ pullRequest: PR, inputs: BASE });
  const fail = testPorts(failEnv, routes(created, () => json(403, { message: 'Resource not accessible by integration' })));
  assert.equal(await run(failEnv, fail.ports), 0);
  assert.equal(fail.reporter.outputs().outcome, 'accepted');
  assert.ok(fail.reporter.lines.some((l) => l.startsWith('::warning::The PR environment request was accepted, but GitHub did not accept the comment')));

  const offEnv = workflowEnv({ pullRequest: PR, inputs: { ...BASE, comment_on_pr: 'false' } });
  const off = testPorts(offEnv, routes(created));
  assert.equal(await run(offEnv, off.ports), 0);
  assert.equal(off.requests.filter(isGitHub).length, 0);

  const noTokenEnv = workflowEnv({ pullRequest: PR, inputs: { ...BASE, github_token: '' } });
  const noToken = testPorts(noTokenEnv, routes(created));
  assert.equal(await run(noTokenEnv, noToken.ports), 0);
  assert.equal(noToken.requests.filter(isGitHub).length, 0);
});


test('a PR address with a token is omitted from the output, log, summary and comment', async () => {
  const env = workflowEnv({ pullRequest: PR, inputs: BASE });
  const url = 'https://pr.example.test/?token=fixture';
  const t = testPorts(env, routes(() => json(200, { data: { success: true, prUrl: url } })));
  assert.equal(await run(env, t.ports), 0);
  assert.equal(t.reporter.outputs().pr_url, '');
  assert.equal(t.requests.filter(isGitHub).length, 0);
  assert.doesNotMatch(t.reporter.summary + t.reporter.lines.join(''), /token=fixture|pr\.example/);
  assert.match(t.reporter.summary, /find its address and check its Health/);
});

test('a direct PR plan refusal explains the supported workflow across all feedback surfaces', async () => {
  const env = workflowEnv({ pullRequest: PR, inputs: BASE });
  const t = testPorts(env, routes(() => json(409, { error: { code: 'TIER_NOT_SUPPORTED',
    message: 'internal tier diagnostic', details: { feature: 'pr-ephemeral' }, requestId: 'pr-support' } })));
  assert.equal(await run(env, t.ports), 1);
  for (const text of [t.reporter.lines.join(' '), t.reporter.summary, t.reporter.outputs().message!]) {
    assert.match(text, /Direct PR environments require Dedicated/);
    assert.match(text, /Suggest a workflow for my CI/);
    assert.match(text, /pr-support/);
    assert.doesNotMatch(text, /internal tier diagnostic/);
  }
});
