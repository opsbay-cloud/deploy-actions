import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { githubContext, pullRequest } from '../src/core/context.ts';
import { upsertPullRequestComment } from '../src/core/github.ts';
import { fakeFetch, json, workflowEnv } from './helpers.ts';

const read = (p: string) => readFile(p, 'utf8');

test('githubContext reads the environment and the event payload', async () => {
  const env = workflowEnv({ pullRequest: { number: 7, branch: 'feature/x', headSha: 'c'.repeat(40), title: 'Add x', url: 'https://github.com/acme/shop/pull/7' } });
  const ctx = await githubContext(env, read);
  assert.equal(ctx.repository, 'acme/shop');
  assert.equal(ctx.eventName, 'pull_request');
  assert.equal(ctx.headRef, 'feature/x');
  assert.deepEqual(pullRequest(ctx), { number: 7, branch: 'feature/x', headSha: 'c'.repeat(40), title: 'Add x', url: 'https://github.com/acme/shop/pull/7' });
});

test('pullRequest is null for a push and for a malformed number', async () => {
  const push = await githubContext(workflowEnv(), read);
  assert.equal(pullRequest(push), null);
  const env = workflowEnv({ pullRequest: { number: 7, branch: 'b', headSha: 's', title: 't', url: 'u' } });
  const ctx = await githubContext(env, read);
  ctx.event.pull_request = { number: 'x' };
  assert.equal(pullRequest(ctx), null);
});

test('an unreadable, oversized or non-object event payload becomes {}', async () => {
  assert.deepEqual((await githubContext({ GITHUB_EVENT_PATH: '/nope' }, read)).event, {});
  assert.deepEqual((await githubContext({ GITHUB_EVENT_PATH: 'x' }, async () => 'x'.repeat(1_048_577))).event, {});
  assert.deepEqual((await githubContext({ GITHUB_EVENT_PATH: 'x' }, async () => '[1]')).event, {});
  assert.equal((await githubContext({}, read)).serverUrl, 'https://github.com');
});

const target = { apiUrl: 'https://api.github.com', token: 'ghs_x', repository: 'acme/shop', issueNumber: 7, marker: '<!-- opsbay-pr -->', body: '<!-- opsbay-pr -->\nhello' };

test('upsertPullRequestComment creates a comment when none carries the marker', async () => {
  const f = fakeFetch((request) => (request.method === 'GET' ? json(200, [{ id: 1, body: 'unrelated' }]) : json(201, { id: 2 })));
  assert.equal(await upsertPullRequestComment(target, f.fetch), 'created');
  assert.equal(f.requests.length, 2);
  assert.equal(f.requests[0]!.url, 'https://api.github.com/repos/acme/shop/issues/7/comments?per_page=100');
  assert.equal(f.requests[0]!.headers.authorization, 'Bearer ghs_x');
  assert.equal(f.requests[0]!.headers['x-github-api-version'], '2022-11-28');
  assert.match(f.requests[0]!.headers['user-agent']!, /^deploy-actions\//);
  assert.equal(f.requests[1]!.method, 'POST');
  assert.deepEqual(f.requests[1]!.body, { body: target.body });
});

test('upsertPullRequestComment updates the marked comment found on a later page', async () => {
  const f = fakeFetch((request) => {
    if (request.method === 'GET' && request.url.endsWith('per_page=100')) {
      return json(200, [{ id: 1, body: 'x' }], { link: '<https://api.github.com/repos/acme/shop/issues/7/comments?per_page=100&page=2>; rel="next"' });
    }
    if (request.url.endsWith('/user')) return json(200, { id: 7 });
    if (request.method === 'GET') return json(200, [{ id: 55, user: { id: 7 }, body: 'old <!-- opsbay-pr --> text' }]);
    return json(200, { id: 55 });
  });
  assert.equal(await upsertPullRequestComment(target, f.fetch), 'updated');
  assert.equal(f.requests.length, 4);
  assert.equal(f.requests[3]!.method, 'PATCH');
  assert.equal(f.requests[3]!.url, 'https://api.github.com/repos/acme/shop/issues/comments/55');
});

test('skips a marker copied into another author’s comment and updates its own comment', async () => {
  const f = fakeFetch((request) => {
    if (request.url.endsWith('/user')) return json(200, { id: 7 });
    if (request.method === 'GET') return json(200, [
      { id: 99, user: { id: 3 }, body: target.marker },
      { id: 100, user: { id: 7 }, body: target.marker },
    ]);
    assert.equal(request.method, 'PATCH');
    assert.match(request.url, /comments\/100$/);
    return json(200, { id: 100 });
  });
  assert.equal(await upsertPullRequestComment(target, f.fetch), 'updated');
});

test('the Actions bot updates its own comment when the installation token cannot use the user endpoint', async () => {
  const f = fakeFetch((request) => {
    if (request.url.endsWith('/user')) return json(403, { message: 'Installation token' });
    if (request.method === 'GET') return json(200, [
      { id: 11, user: { login: 'example-user', type: 'User' }, body: target.marker },
      { id: 12, user: { login: 'github-actions[bot]', type: 'Bot' }, body: target.marker },
    ]);
    assert.match(request.url, /comments\/12$/);
    return json(200, { id: 12 });
  });
  assert.equal(await upsertPullRequestComment(target, f.fetch), 'updated');
});

test('a custom installation can post if GitHub refuses to edit the workflow bot comment', async () => {
  const f = fakeFetch((request) => {
    if (request.url.endsWith('/user') || request.method === 'PATCH') return json(403, {});
    if (request.method === 'GET') return json(200, [{ id: 12, user: { login: 'github-actions[bot]', type: 'Bot' }, body: target.marker }]);
    assert.equal(request.method, 'POST');
    return json(201, { id: 13 });
  });
  assert.equal(await upsertPullRequestComment(target, f.fetch), 'created');
});

test('upsertPullRequestComment throws on a GitHub error without leaking the body', async () => {
  const f = fakeFetch(() => json(403, { message: 'Resource not accessible by integration' }));
  await assert.rejects(upsertPullRequestComment(target, f.fetch), /^Error: GitHub API HTTP 403 for GET \/repos\/acme\/shop\/issues\/7\/comments$/);
});

test('comment pagination stays on the configured HTTPS API origin', async () => {
  for (const next of ['https://different.example.test/comments', 'http://api.github.com/comments', 'blob:https://api.github.com/example']) {
    const f = fakeFetch(() => json(200, [], { link: `<${next}>; rel="next"` }));
    await assert.rejects(upsertPullRequestComment(target, f.fetch), /Unexpected GitHub comment pagination URL/);
    assert.equal(f.requests.length, 1);
  }
});

test('comment requests refuse a non-HTTPS API before sending the token', async () => {
  const f = fakeFetch(() => json(200, []));
  await assert.rejects(upsertPullRequestComment({ ...target, apiUrl: 'http://api.example.test' }, f.fetch), /HTTPS GitHub API/);
  assert.equal(f.requests.length, 0);
});

test('comment pagination accepts relative links on a GitHub Enterprise API', async () => {
  const targetUrl = 'https://github.example.test/api/v3';
  const f = fakeFetch((request) => {
    if (request.method === 'POST') return json(201, { id: 2 });
    if (request.url.endsWith('page=2')) return json(200, []);
    return json(200, [], { link: '<?per_page=100&page=2>; rel="next"' });
  });
  assert.equal(await upsertPullRequestComment({ ...target, apiUrl: targetUrl }, f.fetch), 'created');
  assert.equal(f.requests[1]!.url, `${targetUrl}/repos/acme/shop/issues/7/comments?per_page=100&page=2`);
});
