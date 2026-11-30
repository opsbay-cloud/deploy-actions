import { execFile } from 'node:child_process';
import { createApiClient, dataOf, readApiError, requestIdOf, supportIdLine } from '../core/api.ts';
import { actionHeader, actionSummary, execute, failureSummary, isMain, logField, type ActionPorts } from '../core/action.ts';
import { apiOrigin, appName, readInputs, requireInput, tokenValue } from '../core/inputs.ts';
import { ActionFailure, summaryText } from '../core/output.ts';

export const INPUTS = ['api_url', 'token', 'app', 'environment'] as const;

const ECR_HOST = /^\d{12}\.dkr\.ecr\.[a-z]{2}(?:-[a-z]+)+-\d+\.amazonaws\.com$/;
const REPOSITORY = /^[a-z0-9]+(?:[._/-][a-z0-9]+)*$/;

interface RegistryPorts extends Pick<ActionPorts, 'reporter' | 'fetcher'> {
  login(registry: string, username: string, password: string): Promise<void>;
}

function login(registry: string, username: string, password: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = execFile('docker', ['login', '--username', username, '--password-stdin', registry], { timeout: 60_000 }, (error) => {
      if (error) reject(new Error('Docker registry login failed'));
      else resolve();
    });
    child.stdin?.on('error', reject);
    child.stdin?.end(password);
  });
}

export async function run(env: NodeJS.ProcessEnv, ports: RegistryPorts): Promise<number> {
  const { reporter: r } = ports;
  let heading = 'Registry sign-in failed';
  let next = 'Check the Registry Login step log for the reason and how to resolve it.';
  const details: string[] = [];
  try {
    actionHeader(r, 'Registry Login', env.GITHUB_ACTION_REF);
    const input = readInputs(env, INPUTS);
    const token = requireInput(r, tokenValue(r, input.token, []), 'token', []);
    r.mask(token);
    const origin = apiOrigin(r, input.api_url, []);
    const app = requireInput(r, appName(env, input.app), 'app', []);
    const environment = requireInput(r, input.environment, 'environment', []);
    if (environment.length > 63 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(environment)) {
      r.fail('Invalid environment name', ['Copy the name of an existing environment from Opsbay.'], []);
    }
    logField(r, 'App', `${app} / ${environment}`);
    details.push(`- **App** ${summaryText(app)}`, `- **Environment** ${summaryText(environment)}`);
    const api = createApiClient({ origin, token, action: 'registry-login', reporter: r, fetcher: ports.fetcher, falseOutputs: [] });
    const response = await api.request('POST', '/api/v1/registry/push-token', { app, environment });
    const id = requestIdOf(response);
    if (id) details.push(`- **Support request ID** ${id}`);
    if (response.status !== 200) {
      const error = readApiError(response.body);
      const hints: Record<number, string> = {
        400: 'Check the app and environment inputs.',
        401: 'In Workspace settings → API tokens, check that the token is active. Update OPSBAY_API_TOKEN if needed.',
        403: 'Use a token with deploy:write from the workspace that owns the app. Check that the workspace is active.',
        404: 'Check that the app and environment exist in the workspace that issued the token. For a new app or environment, create it in Opsbay before requesting registry access.',
        429: 'Too many requests. Retry in a minute.',
      };
      const hint = error.code === 'REGISTRY_NOT_CONFIGURED'
        ? 'Registry access is not ready for this app. Contact Opsbay support.'
        : hints[response.status] ?? 'Retry in a few minutes. If it still fails, contact Opsbay support.';
      next = hint;
      const lines = [hint, supportIdLine(id)];
      r.fail(`Opsbay could not issue registry access (HTTP ${response.status})`, lines, [], { hint, requestId: id });
    }

    const { registry, repository, username, password } = dataOf(response);
    if (typeof registry !== 'string' || !ECR_HOST.test(registry) || typeof repository !== 'string' || !REPOSITORY.test(repository)
      || username !== 'AWS'
      || typeof password !== 'string' || !password || /[\r\n\x00]/.test(password)) {
      return r.fail('Opsbay returned incomplete or invalid registry credentials', ['Contact Opsbay support if the problem persists.'], []);
    }
    r.mask(password);
    try {
      await ports.login(registry, username, password);
    } catch {
      r.fail('Docker sign-in failed', ['Check that Docker is running and the runner can reach the image registry over HTTPS. Request a new login if the credentials expired.'], []);
    }
    heading = 'Docker signed in';
    next = 'Use the image output to tag and push your build.';
    r.log('✓ Docker signed in · ready to push');
    r.out('image_repository', `${registry}/${repository}`);
    return 0;
  } catch (error) {
    if (error instanceof ActionFailure) {
      next = failureSummary(details, error.report, next);
      return 1;
    }
    throw error;
  } finally {
    actionSummary(r, 'Registry Login', heading, details, next);
  }
}

if (isMain(import.meta.url)) await execute((env, ports) => run(env, { ...ports, login }));
