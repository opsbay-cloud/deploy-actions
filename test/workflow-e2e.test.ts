import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve as resolvePath } from 'node:path';
import { test } from 'node:test';
import { parseOutputs } from './helpers.ts';

const digest = `sha256:${'a'.repeat(64)}`;
const registryLogin = 'temporary-test-password';
const credentials = {
  'workspace-a-token': 'workspaces/a/web',
  'workspace-b-token': 'workspaces/b/web',
  'dedicated-token': 'web',
} as const;

test('bundled Actions connect registry login, exact deployment, staged promotion and user-facing errors', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'opsbay-workflow-e2e-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cert = join(dir, 'cert.pem');
  const key = join(dir, 'key.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert], { stdio: 'pipe' });

  const docker = join(dir, 'docker');
  await writeFile(docker, `#!/bin/sh
set -eu
[ "$*" = "login --username AWS --password-stdin 000000000000.dkr.ecr.eu-north-1.amazonaws.com" ]
[ "$(cat)" = "temporary-test-password" ]
printf '%s' logged-in > "$TEST_DOCKER_RECEIPT"
`);
  await chmod(docker, 0o700);
  const source = process.cwd();
  const deployments: string[] = [];
  const group: string[] = [];
  const projectId = 'c1100011-1111-4111-8111-111111111111';
  const webId = 'c2200022-2222-4222-8222-222222222222';
  const apiId = 'c3300033-3333-4333-8333-333333333333';
  const server = createServer({ key: await readFile(key), cert: await readFile(cert) }, async (req, res) => {
    const token = (req.headers.authorization ?? '').replace(/^Bearer /, '');
    const repository = credentials[token as keyof typeof credentials];
    const content = [];
    for await (const chunk of req) content.push(chunk as Buffer);
    const body = content.length ? JSON.parse(Buffer.concat(content).toString()) : {};
    const reply = (status: number, payload: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    const error = (status: number, code: string) => reply(status, { error: { code, requestId: 'demo-request', message: 'private diagnostic' } });
    if (req.url === '/api/v1/secrets') {
      if (token !== 'settings-token') return error(403, 'FORBIDDEN');
      if (body.app !== 'web' || body.environment !== 'stage-staged' || body.secrets?.length !== 1 ||
        body.secrets[0].name !== 'payment-key' || body.secrets[0].value !== 'secret-fixture') return error(400, 'INVALID_SECRET_UPDATE');
      return reply(200, { data: { synced: ['payment-key'], failed: [], total: 1 } });
    }
    if (!repository) return error(401, 'UNAUTHORIZED');
    if (req.url === '/api/v1/registry/push-token') {
      if (body.app !== 'web' || body.environment !== 'stage') return error(404, 'NOT_FOUND');
      return reply(200, { data: { registry: '000000000000.dkr.ecr.eu-north-1.amazonaws.com', username: 'AWS', password: registryLogin, repository } });
    }
    if (req.url === '/api/v1/deploy/project-releases/start') {
      if (body.project !== 'shop' || body.apps.join() !== 'api,web' || body.environment !== 'stage') return error(400, 'INVALID_RELEASE');
      group.push('start ' + body.app);
      const appId = body.app === 'web' ? webId : apiId;
      return reply(200, { success: true, data: { appId, projectId, attemptId: appId, skip: false } });
    }
    if (req.url === '/api/v1/deploy/project-releases/finish') {
      if (body.deploymentId !== body.attemptId || body.outcome !== 'healthy') return error(400, 'INVALID_ATTEMPT');
      group.push(body.attemptId === webId ? 'finish web' : 'finish api');
      return reply(200, { success: true, data: { attemptId: body.attemptId } });
    }
    if (req.url === '/api/v1/deploy/submit') {
      if (group.length > 0) {
        group.push('deploy ' + body.app);
        return reply(200, { data: { success: true, deploymentId: body.app === 'web' ? webId : apiId, newImageTag: 'build-1' } });
      }
      if (body.action === 'promote-staged') {
        if (body.image_tag !== 'build-1') return error(409, 'STAGED_VERSION_MISMATCH');
        return reply(200, { data: { success: true, deploymentId: 'demo-deployment', newImageTag: 'build-1' } });
      }
      if (body.app === 'quota-test') return reply(403, { error: {
        code: 'QUOTA_EXCEEDED', requestId: 'quota-demo-request', message: 'private diagnostic',
        details: { resource: 'apps', used: 4, limit: 4, requestUrl: '/private/admin-path' },
      } });
      if (body.image_digest !== digest) return error(409, 'IMAGE_DIGEST_MISMATCH');
      deployments.push(repository);
      return reply(200, { data: { success: true, deploymentId: 'demo-deployment', newImageTag: 'build-1', newImageDigest: digest } });
    }
    if (req.url?.startsWith('/api/v1/deploy/status?')) {
      return reply(200, { data: { healthStatus: 'Healthy', syncStatus: 'Synced', imageTag: 'build-1' } });
    }
    return error(404, 'NOT_FOUND');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const port = address.port;

  async function run(action: string, token: string, inputs: Record<string, string> = {}) {
    const output = join(dir, 'github-output');
    const summaryPath = join(dir, 'github-summary');
    await writeFile(output, '');
    await writeFile(summaryPath, '');
    const stdio = await new Promise<{ code: number | string | null; stdout: string; stderr: string }>((resolve) => {
      const env = {
        ...process.env, GITHUB_ACTION_REF: '', PATH: `${dir}${delimiter}${process.env.PATH}`, NODE_EXTRA_CA_CERTS: cert,
        TEST_DOCKER_RECEIPT: join(dir, 'docker-receipt'), GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summaryPath, INPUT_TOKEN: token,
        INPUT_API_URL: `https://127.0.0.1:${port}`, INPUT_APP: 'web', INPUT_ENVIRONMENT: 'stage',
        ...inputs,
      };
      execFile(process.execPath, [resolvePath(source, `actions/${action}/dist/index.js`)], { cwd: dir, env, timeout: 20_000 },
        (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr }));
    });
    const outputs = parseOutputs(await readFile(output, 'utf8'));
    assert.doesNotMatch(JSON.stringify(outputs), /temporary-test-password|private diagnostic|secret-fixture/);
    assert.doesNotMatch(stdio.stdout.split('\n').filter((line) => !line.startsWith('::add-mask::')).join('\n'), /temporary-test-password|private diagnostic|secret-fixture/);
    const summary = await readFile(summaryPath, 'utf8');
    assert.doesNotMatch(summary, /temporary-test-password|private diagnostic|secret-fixture|workspace-[ab]-token|dedicated-token/);
    return { ...stdio, outputs, summary };
  }

  for (const [token, repository] of Object.entries(credentials)) {
    const login = await run('registry-login', token);
    assert.equal(login.code, 0, login.stderr);
    assert.equal(login.outputs.image_repository, `000000000000.dkr.ecr.eu-north-1.amazonaws.com/${repository}`);
    const deploy = await run('deploy', token, { INPUT_IMAGE_TAG: 'build-1', INPUT_IMAGE_DIGEST: digest });
    assert.equal(deploy.code, 0, deploy.stderr);
    assert.equal(deploy.outputs.outcome, 'healthy');
    assert.match(deploy.summary, /Deployment healthy/);
    assert.match(deploy.summary, /Image tag\*\* build-1/);
  }
  assert.deepEqual(deployments, Object.values(credentials));

  const promotion = await run('promote', 'workspace-a-token', { INPUT_MODE: 'confirm', INPUT_TARGET_ENVIRONMENT: 'stage', INPUT_STAGED_IMAGE_TAG: 'build-1' });
  assert.equal(promotion.code, 0, promotion.stderr);
  assert.equal(promotion.outputs.outcome, 'healthy');
  assert.match(promotion.stdout, /App +web \/ stage/);
  assert.match(promotion.stdout, /Source +Staged version/);
  assert.match(promotion.stdout, /Promoting +web:build-1/);
  assert.match(promotion.stdout, /✓ Promoted image reported healthy/);
  assert.match(promotion.stdout, /Deployment +demo-deployment/);
  assert.match(promotion.stdout, /New image reported Healthy \/ Synced/);
  assert.doesNotMatch(promotion.stdout, /::stop-commands::|ref: unknown/);
  assert.match(promotion.summary, /Staged version promoted and reported healthy/);
  assert.match(promotion.summary, /Deployment ID\*\* demo-deployment/);

  const bindings = { INPUT_NAMES: 'PAYMENT_KEY', INPUT_ENVIRONMENT: 'stage-staged', OPSBAY_VALUE_PAYMENT_KEY: 'secret-fixture' };
  const saved = await run('runtime-secrets', 'settings-token', bindings);
  assert.equal(saved.code, 0);
  assert.equal(saved.outputs.outcome, 'saved');
  const denied = await run('runtime-secrets', 'workspace-a-token', bindings);
  assert.equal(denied.code, 1);
  assert.match(denied.summary, /env:write/);

  const missing = await run('registry-login', 'workspace-b-token', { INPUT_APP: 'other-workspace' });
  assert.equal(missing.code, 1);
  assert.match(missing.stdout, /app and environment exist in the workspace/);
  assert.match(missing.stdout, /demo-request/);

  const expired = await run('registry-login', 'invalid-token');
  assert.equal(expired.code, 1);
  assert.match(expired.stdout, /Workspace settings/);

  const mismatch = await run('deploy', 'workspace-a-token', { INPUT_IMAGE_TAG: 'build-1', INPUT_IMAGE_DIGEST: `sha256:${'b'.repeat(64)}` });
  assert.equal(mismatch.code, 1);
  assert.equal(mismatch.outputs.outcome, 'failed');
  assert.match(mismatch.summary, /Deployment request failed/);
  assert.match(mismatch.stdout, /different image than the supplied digest/);

  const quota = await run('deploy', 'workspace-a-token', { INPUT_APP: 'quota-test', INPUT_IMAGE_TAG: 'build-1', INPUT_IMAGE_DIGEST: digest });
  assert.equal(quota.code, 1);
  assert.match(quota.stdout, /::error::Workspace quota reached \(HTTP 403\)/);
  assert.match(quota.summary, /App quota reached \(4 of 4 used\)/);
  assert.match(quota.summary, /Support request ID.*quota-demo-request/);
  assert.match(quota.outputs.message!, /open Quotas/);
  assert.doesNotMatch(quota.stdout + quota.summary + quota.outputs.message, /private diagnostic|private\/admin-path/);

  await writeFile(join(dir, 'release.yaml'), 'project: shop\napps:\n  web: {path: web, needs: [api]}\n  api: {path: api}\n');
  const release = await run('release', 'workspace-a-token', {
    INPUT_RELEASE_FILE: 'release.yaml', INPUT_RELEASE: 'checkout-42', INPUT_APPS: 'web,api', INPUT_IMAGE_TAG: 'build-1',
  });
  assert.equal(release.code, 0, release.stdout);
  assert.equal(release.outputs.outcome, 'healthy');
  assert.deepEqual(group, ['start api', 'deploy api', 'finish api', 'start web', 'deploy web', 'finish web']);
  assert.match(release.summary, /checkout-42/);
  assert.match(release.outputs.signal_url!, new RegExp('/projects/' + projectId));
  assert.equal(JSON.parse(release.outputs.results!).length, 2);
});
