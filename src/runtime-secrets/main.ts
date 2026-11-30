import { actionHeader, actionSummary, execute, failureSummary, isMain, type ActionPorts } from '../core/action.ts';
import { createApiClient, dataOf, requestIdOf, supportIdLine } from '../core/api.ts';
import { apiOrigin, appName, isEnvironmentName, readInputs, requireInput, tokenValue } from '../core/inputs.ts';
import { ActionFailure, summaryText } from '../core/output.ts';

export const INPUTS = ['api_url', 'token', 'app', 'environment', 'names'] as const;

export async function run(env: NodeJS.ProcessEnv, ports: ActionPorts): Promise<number> {
  const r = ports.reporter;
  let outcome = 'failed';
  let heading = 'Secret update failed';
  let next = 'Check the failed step and the app’s Config & secrets in Opsbay.';
  const details: string[] = [];
  try {
    const input = readInputs(env, INPUTS);
    const token = requireInput(r, tokenValue(r, input.token, []), 'token', []);
    r.mask(token);
    actionHeader(r, 'Runtime Secrets', env.GITHUB_ACTION_REF);
    const origin = apiOrigin(r, input.api_url, []);
    const app = requireInput(r, appName(env, input.app), 'app', []);
    const target = requireInput(r, input.environment, 'environment', []);
    if (target !== 'all' && !isEnvironmentName(target) && !/^(?:dev|test|stage|prod)-staged$/.test(target)) {
      r.fail('Unknown secret target', ['Copy the environment name from Opsbay. Use a named Staged override such as prod-staged, or all to update every environment of this app.'], []);
    }
    const names = input.names.split(/\r?\n/).map(name => name.trim()).filter(Boolean);
    if (!names.length || names.length > 50 || new Set(names).size !== names.length ||
      names.some(name => !/^[A-Z_][A-Z0-9_]{0,126}$/.test(name))) {
      r.fail('Invalid secret names', ['List 1–50 unique uppercase variable names, one per line. Use letters, digits and underscores.'], []);
    }
    const secrets = names.map(name => {
      const value = env[`OPSBAY_VALUE_${name}`];
      if (!value) return r.fail(`No value supplied for ${name}`, [`Bind OPSBAY_VALUE_${name} under the step’s env and check that its GitHub secret is available to this job.`], []);
      r.mask(value);
      return { name: name.toLowerCase().replaceAll('_', '-'), value };
    });
    details.push(`- **App** ${summaryText(app)}`, `- **Environment** ${summaryText(target)}`);
    const api = createApiClient({ origin, token, action: 'runtime-secrets', reporter: r, fetcher: ports.fetcher, falseOutputs: [] });
    const response = await api.request('POST', '/api/v1/secrets', { app, environment: target, secrets });
    const requestId = requestIdOf(response);
    if (requestId) details.push(`- **Support request ID** ${requestId}`);
    if (response.status === 207) {
      outcome = 'partial';
      heading = 'Secret update needs attention';
      next = 'Some values may already be saved. Check Config & secrets and the environment restart before retrying.';
      r.fail(heading, [next, supportIdLine(requestId)], [], { hint: next, requestId });
    }
    if (response.status !== 200) {
      next = response.status === 403 ? 'Use an env:write token from the workspace that owns the app.'
        : response.status === 401 ? 'Check the token under Workspace settings → API tokens.' : next;
      r.fail(`Opsbay could not save the secrets (HTTP ${response.status})`, [next, supportIdLine(requestId)], [], { hint: next, requestId });
    }
    const data = dataOf(response);
    const synced = data.synced;
    if (!Array.isArray(synced) || synced.length !== names.length || !secrets.every(secret => synced.includes(secret.name)) ||
      !Array.isArray(data.failed) || data.failed.length !== 0) {
      r.fail('Opsbay did not confirm all requested secrets', [next, supportIdLine(requestId)], [], { hint: next, requestId });
    }
    outcome = 'saved';
    heading = 'Runtime secrets saved';
    next = 'Follow the environment restart or pending promotion under Deployments in Opsbay.';
    r.log(`✓ ${names.length} runtime ${names.length === 1 ? 'secret' : 'secrets'} saved for ${app} / ${target}`);
    return 0;
  } catch (error) {
    if (error instanceof ActionFailure) {
      if (error.report.unconfirmed) heading = 'Secret update result unconfirmed';
      next = failureSummary(details, error.report, next);
      return 1;
    }
    throw error;
  } finally {
    r.out('outcome', outcome);
    actionSummary(r, 'Runtime Secrets', heading, details, next);
  }
}

if (isMain(import.meta.url)) await execute(run);
