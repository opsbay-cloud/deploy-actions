// Opsbay PR: create, update or delete the per-pull-request environment of an app.
import { createApiClient, dataOf, failWithApiError, requestIdOf, str } from '../core/api.ts';
import { actionHeader, actionSummary, execute, failureMessage, failureSummary, failConfig, isMain, logField, type ActionPorts } from '../core/action.ts';
import { ConfigError, DEFAULT_CONFIG_FILE, checkSettings, loadAppConfig, resolveEnvironmentConfig } from '../core/config.ts';
import { githubContext, pullRequest } from '../core/context.ts';
import { upsertPullRequestComment } from '../core/github.ts';
import { apiOrigin, appName, readInputs, requireInput, tokenValue } from '../core/inputs.ts';
import { ActionFailure, publicAddress, summaryText, type Reporter } from '../core/output.ts';

export const INPUTS = ['api_url', 'token', 'operation', 'image_tag', 'app', 'config_file', 'comment_on_pr', 'github_token'] as const;

const F: readonly string[] = [];
export const COMMENT_MARKER = '<!-- opsbay-pr -->';

export function commentBody(address: string, branch: string, headSha: string): string {
  return [
    COMMENT_MARKER,
    '## Opsbay PR environment',
    '',
    `**PR address** <${address}>`,
    '',
    '| | |',
    '|---|---|',
    `| **Branch** | \`${branch}\` |`,
    `| **Commit** | \`${headSha}\` |`,
    '',
    '> Deployed by Opsbay for this pull request. Check its Health in the Opsbay portal before relying on it. The environment is removed when the pull request closes and the close workflow runs.',
  ].join('\n');
}

export async function run(env: NodeJS.ProcessEnv, ports: ActionPorts): Promise<number> {
  const r: Reporter = ports.reporter;
  let heading = 'PR environment request failed';
  let next = 'Open the PR environment step log for the error and suggested next step.';
  const details: string[] = [];
  try {
    const input = readInputs(env, INPUTS);
    if (input.token.trim() !== '') r.mask(input.token.trim());
    if (input.github_token.trim() !== '') r.mask(input.github_token.trim());
    const ctx = await githubContext(env, ports.readFile);
    actionHeader(r, 'PR environment', ctx.actionRef);

    const origin = apiOrigin(r, input.api_url, F);
    const apiToken = requireInput(r, tokenValue(r, input.token, F), 'token', F);
    const app = requireInput(r, appName(env, input.app), 'app (defaults to the repository name)', F);
    details.push(`- **App** ${summaryText(app)}`);
    const operation = requireInput(r, input.operation, 'operation', F);
    if (operation !== 'create' && operation !== 'update' && operation !== 'remove') {
      r.fail('operation must be create, update or remove', [], F);
    }
    const removing = operation === 'remove';
    const configFile = input.config_file || DEFAULT_CONFIG_FILE;
    const pr = pullRequest(ctx);
    if (!pr) {
      r.fail('This action must run on pull_request events', ['The workflow event carries no pull request (github.event.pull_request is missing), so there is no PR number for the environment.'], F);
    }
    details.push(`- **Pull request** #${pr.number}`);
    if (!removing && input.image_tag) details.push(`- **Image tag** ${summaryText(input.image_tag)}`);
    if (!removing && input.image_tag === '') r.fail('image_tag is required for create/update', [], F);

    let config: Record<string, unknown> = {};
    if (!removing) {
      let doc: unknown;
      try {
        doc = await loadAppConfig(input.config_file, ports.readFile);
      } catch (error) {
        failConfig(r, error, configFile, ['No PR environment request was sent to Opsbay.'], F);
      }
      try {
        config = resolveEnvironmentConfig(doc, 'pr');
        checkSettings(config, 'pr', ['env', 'replicas', 'resources']);
      } catch (error) {
        if (!(error instanceof ConfigError)) throw error;
        r.fail(`Unexpected structure in ${configFile}`, [error.message, 'Expected: environments: pr: {replicas, resources, env: [{name, value}], inherits}.'], F);
      }
    }

    const body: Record<string, unknown> = { action: removing ? 'delete' : operation, app, pr_number: pr.number };
    if (pr.branch) body.pr_branch = pr.branch;
    if (input.image_tag) body.image_tag = input.image_tag;
    if (pr.headSha) body.commit_sha = pr.headSha;
    if (pr.title) body.pr_title = pr.title;
    if (pr.url) body.pr_url = pr.url;
    if (Object.keys(config).length > 0) body.config = config;

    logField(r, 'App', `${app} / pr-${pr.number}`);
    logField(r, 'Requested', removing ? 'Remove PR environment' : `${app}:${input.image_tag}`);
    const api = createApiClient({ origin, token: apiToken, action: 'pr', reporter: r, fetcher: ports.fetcher, falseOutputs: F });
    const response = await api.request('POST', '/api/v1/pr', body);
    const requestId = requestIdOf(response);
    if (requestId) details.push(`- **Support request ID** ${requestId}`);
    if (response.status !== 200) {
      if (removing && response.status === 404) { // only "not found" is benign on delete
        heading = 'PR environment already removed';
        next = '';
        r.log('✓ PR environment already removed');
        if (requestId) logField(r, 'Support ID', requestId);
        r.out('outcome', 'removed');
        r.out('message', 'PR environment already removed');
        return 0;
      }
      failWithApiError(r, `Failed to ${operation} the PR environment for PR #${pr.number}`, response, { app, environment: `pr-${pr.number}`, imageTag: input.image_tag }, [`App: ${app}`], F);
    }
    const data = dataOf(response);
    if (data.success !== true) {
      const hint = 'Check the PR environment in Opsbay before retrying.';
      r.fail('Opsbay did not confirm the PR environment request', [hint], F, { hint, requestId, unconfirmed: true });
    }
    const address = removing ? '' : publicAddress(str(data.prUrl));
    const message = str(data.message);
    r.out('outcome', removing ? 'removed' : 'accepted');
    r.out('pr_url', address);
    r.out('message', message);
    if (removing) {
      heading = 'PR environment removed';
      next = '';
    } else {
      heading = 'PR environment request accepted';
      next = 'Check the PR environment’s Health in Opsbay before testing the release.';
      if (address) {
        details.push(`- **PR address** <${address}>`);
      } else {
        next = 'Open the PR environment in Opsbay to find its address and check its Health.';
      }
    }

    const githubToken = input.github_token.trim();
    if (!removing && input.comment_on_pr !== 'false' && address && githubToken !== '') {
      try {
        const outcome = await upsertPullRequestComment({
          apiUrl: ctx.apiUrl, token: githubToken, repository: ctx.repository, issueNumber: pr.number, marker: COMMENT_MARKER,
          body: commentBody(address, pr.branch, pr.headSha),
        }, ports.fetcher);
        r.log(`PR comment ${outcome} on PR #${pr.number}`);
      } catch {
        r.annotate('warning', 'The PR environment request was accepted, but GitHub did not accept the comment. Check pull-requests: write or set comment_on_pr: false.');
      }
    }
    r.log(removing ? '✓ PR environment removed'
      : address ? `✓ PR environment accepted · ${address}` : '✓ PR environment accepted · check Opsbay for its address');
    return 0;
  } catch (error) {
    r.out('outcome', 'failed');
    if (error instanceof ActionFailure) {
      r.out('message', failureMessage(error.report));
      if (error.report.unconfirmed) heading = 'PR environment request result unconfirmed';
      next = failureSummary(details, error.report, next);
      return 1;
    }
    throw error;
  } finally {
    actionSummary(r, 'PR environment', heading, details, next);
  }
}

if (isMain(import.meta.url)) await execute(run);
