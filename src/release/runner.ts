// Opsbay Release: deploy several apps of one project as a named release, dependencies first.
//
// Each app goes through the same code as the Deploy action. Opsbay records an attempt before the deploy and its
// outcome after it, so a re-run continues where the release stopped and other repositories can join it.
import { actionHeader, actionSummary, failureMessage, failureSummary, logField, type ActionPorts } from '../core/action.ts';
import { createApiClient, dataOf, failWithApiError, record, requestIdOf, supportIdLine, type ApiClient, type ApiResponse } from '../core/api.ts';
import { ConfigError, DEFAULT_CONFIG_FILE, loadAppConfig } from '../core/config.ts';
import { githubContext } from '../core/context.ts';
import { probeAddress, type ProbeAddress } from '../core/https.ts';
import { apiOrigin, booleanInput, readInputs, requireInput, tokenValue, wholeSeconds } from '../core/inputs.ts';
import { ActionFailure, publicAddress, summaryText, type Reporter } from '../core/output.ts';
import { loadRedirects } from '../core/redirects.ts';
import { summaryProse } from '../core/services.ts';
import { addVariables, appSettings, run as deploy, type EnvVariable } from '../deploy/run.ts';
import { deployedEnvironment, runtimeImage } from '../deploy/runtime.ts';
import { DEFAULT_RELEASE_FILE, checkoutPath, parseReleaseManifest, planRelease, type PlannedApp, type ReleasePlan } from './plan.ts';

export const INPUTS = [
  'api_url', 'token', 'release', 'environment', 'release_file', 'apps', 'changed_files', 'expected_apps',
  'image_tag', 'image_tags', 'image_digests', 'strategy', 'retry', 'confirm_running',
  'wait_for_dependencies_seconds', 'wait_timeout_seconds', 'degraded_grace_seconds',
] as const;

const F: readonly string[] = [];
const PORTAL = 'https://portal.opsbay.cloud';
const RELEASES = '/api/v1/deploy/project-releases';
const ENVIRONMENTS = ['dev', 'test', 'stage', 'prod'];
const RELEASE_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const INTERNAL_URL = /^http:\/\/[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?(?::[1-9][0-9]{0,4})?\/?$/;
const NOTHING_SENT = 'No app was deployed.';
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const MAX_DEPENDENCY_WAIT_SECONDS = 900;
/** Opsbay allows another attempt an hour after the start. Leave time for the requests before and after the wait. */
const MAX_APP_WAIT_SECONDS = 1800;
const DEPENDENCY_POLL_MS = 15_000;

type Reported = 'healthy' | 'failed' | 'approval-required' | 'promotion-required' | 'accepted';
type Outcome = Reported | 'blocked';
const REPORTED: readonly string[] = ['healthy', 'failed', 'approval-required', 'promotion-required', 'accepted'];

const labels: Record<Outcome, string> = {
  healthy: 'Healthy', failed: 'Failed', 'approval-required': 'Approval required',
  'promotion-required': 'Waiting for promotion', accepted: 'Applied, health not verified', blocked: 'Not deployed',
};

/** What Opsbay can say about a needed app that is not healthy in the release. */
const dependencyStates: ReadonlyMap<unknown, string> = new Map([
  ['pending', 'not started'], ['running', 'deploying'], ['failed', 'failed'], ['approval-required', 'waiting for approval'],
  ['promotion-required', 'waiting for promotion'], ['accepted', 'health not verified'],
]);

const conflictHints: ReadonlyMap<unknown, string> = new Map([
  ['RELEASE_APPS_MISMATCH', 'This release started with another list of apps. Use the same expected_apps in every repository, or choose a new release name.'],
  ['RELEASE_IDENTITY_MISMATCH', 'This release already has another image tag, repository or commit for this app. Choose a new release name.'],
  ['RELEASE_RETRY_REQUIRED', "An earlier attempt in this release did not end healthy. Re-run the job in GitHub, or set retry: 'true' to deploy the app again."],
]);

interface AppResult {
  app: string;
  outcome: Outcome;
  /** For a blocked app: the outcome that stopped it, followed back to the first dependency. */
  cause: Reported;
  /** Reported healthy by an earlier attempt; this job neither deployed nor checked it. */
  skipped: boolean;
  imageTag: string;
  deploymentId: string;
  defaultUrl: string;
  signalUrl: string;
  logsUrl: string;
  detail: string;
}

interface Context {
  env: NodeJS.ProcessEnv;
  ports: ActionPorts;
  probe: ProbeAddress;
  api: ApiClient;
  token: string;
  plan: ReleasePlan;
  release: string;
  environment: string;
  repository: string;
  commit: string;
  retry: boolean;
  confirmRunning: boolean;
  /** What is left of the time this job may wait for apps deployed elsewhere. */
  dependencyWaitMs: number;
  deployInputs: Record<string, string>;
  /** App config files that exist, by app name. */
  configFiles: Map<string, string>;
  deploySummaries: string[];
}

const isHeld = (outcome: Outcome): boolean => outcome === 'approval-required' || outcome === 'promotion-required';
const succeeded = (response: ApiResponse): boolean =>
  response.status >= 200 && response.status < 300 && record(response.body) && response.body.success === true;
const inApp = (app: PlannedApp, file: string): string => (app.path === '.' ? file : `${app.path}/${file}`);
const redirectsPath = (app: PlannedApp): string => app.redirectsFile || inApp(app, '.opsbay/redirects.yaml');

const resultLabel = (result: AppResult): string => (result.skipped ? 'Reported healthy earlier' : labels[result.outcome]);

/** The portal parses search values as JSON, so text such as 1.10 or true must arrive quoted to stay text. */
function searchText(value: string): string {
  try {
    JSON.parse(value);
  } catch {
    return value;
  }
  return JSON.stringify(value);
}

function search(values: Record<string, string>): string {
  return new URLSearchParams(Object.fromEntries(Object.entries(values).map(([name, value]) => [name, searchText(value)]))).toString();
}

function signalLink(c: Context, projectId: string, appId: string): string {
  return `${PORTAL}/projects/${projectId}?${search({ release: c.release, mapEnv: c.environment, mapService: appId })}`;
}

function logsLink(c: Context, appId: string, imageTag: string): string {
  return `${PORTAL}/apps/${appId}/logs?${search({ env: c.environment, imageTag })}`;
}

async function readManifest(path: string, ports: ActionPorts): Promise<string> {
  try {
    return await ports.readFile(path);
  } catch (error) {
    if (record(error) && error.code === 'ENOENT') {
      throw new ConfigError(`Release file not found: ${path}`, ['Check out the repository in this job and commit the release file.']);
    }
    throw new ConfigError(`Could not read ${path}`, ['Make sure the release file is readable by the runner.']);
  }
}

/** Read an app's files with the rules Deploy applies later. Returns its config file, or '' when it has none. */
async function checkAppFiles(app: PlannedApp, environment: string, ports: ActionPorts): Promise<string> {
  const configFile = app.configFile || inApp(app, DEFAULT_CONFIG_FILE);
  const found = await ports.exists(configFile);
  if (!found && app.configFile) throw new ConfigError(`Config file not found: ${configFile}`);
  if (found) {
    const doc = await loadAppConfig(configFile, ports.readFile);
    addVariables(appSettings(doc, environment), app.connections.map(({ variable }) => ({ name: variable, value: '' })));
  }
  if (app.redirectsFile && !(await ports.exists(app.redirectsFile))) throw new ConfigError(`Redirects file not found: ${app.redirectsFile}`);
  await loadRedirects(redirectsPath(app), { exists: ports.exists, read: ports.readFile });
  return found ? configFile : '';
}

function failPreflight(r: Reporter, error: unknown, source: string): never {
  if (!(error instanceof ConfigError)) throw error;
  const hint = [error.message, ...error.hintLines].map((line) => (line.endsWith('.') ? line : `${line}.`)).join(' ');
  return r.fail(`Check ${source}`, [error.message, ...error.hintLines, NOTHING_SENT], F, { hint });
}

/** The deployment id when Opsbay proves that the requested image already runs in the environment. */
async function runningDeployment(app: PlannedApp, c: Context): Promise<string> {
  const current = await deployedEnvironment(c.api, app.name, c.environment);
  if (!current || current.imageTag !== app.imageTag || !UUID.test(current.deploymentId)) return '';
  const image = await runtimeImage(c.api, app.name, c.environment, current.appId, current.deploymentId);
  return image.state === 'running' && (app.imageDigest === '' || image.digest === app.imageDigest) ? current.deploymentId : '';
}

/** Opsbay refused to start an attempt because another app or job has to finish first. */
interface Refusal {
  title: string;
  hint: string;
  /** '' unless Opsbay named the project and app with valid IDs. */
  projectId: string;
  appId: string;
  /** The needed apps, when every one of them can still become healthy on its own. */
  waitingFor: string;
}

const apiError = (answer: ApiResponse): Record<string, unknown> =>
  (record(answer.body) && record(answer.body.error) ? answer.body.error : {});

function refusalOf(answer: ApiResponse, app: PlannedApp): Refusal | undefined {
  if (answer.status !== 409) return undefined;
  const error = apiError(answer);
  const details = record(error.details) ? error.details : {};
  const { projectId, appId, retryAt } = details;
  const target = typeof projectId === 'string' && UUID.test(projectId) && typeof appId === 'string' && UUID.test(appId)
    ? { projectId, appId } : { projectId: '', appId: '' };

  if (error.code === 'RELEASE_IN_PROGRESS') {
    const at = typeof retryAt === 'string' && ISO_TIME.test(retryAt) ? Date.parse(retryAt) : NaN;
    const after = Number.isNaN(at) ? 'an hour after it started' : `after ${new Date(at).toISOString().slice(0, 19).replace('T', ' ')} UTC`;
    return {
      ...target, waitingFor: '', title: `${app.name} is already being deployed in this release`,
      hint: `Wait for the other job to finish, then re-run this job. If the other job was cancelled, re-run this one ${after}.`,
    };
  }
  if (error.code !== 'RELEASE_DEPENDENCY_UNMET') return undefined;

  // Only apps this job asked about, in states this version knows. Anything else is neither shown nor waited for.
  const listed: unknown[] = Array.isArray(details.dependencies) ? details.dependencies : [];
  const unmet = listed.flatMap((item) => {
    if (!record(item) || typeof item.app !== 'string' || !app.dependsOn.includes(item.app)) return [];
    const state = dependencyStates.get(item.outcome);
    return state === undefined ? [] : [{ outcome: item.outcome, text: `${item.app} (${state})` }];
  });
  const complete = unmet.length > 0 && unmet.length === listed.length;
  const canWait = complete && unmet.every(({ outcome }) => outcome === 'pending' || outcome === 'running');
  const stopped = !complete || unmet.some(({ outcome }) => outcome === 'failed' || outcome === 'accepted');
  const names = complete ? unmet.map(({ text }) => text).join(', ') : app.dependsOn.join(', ');
  const action = canWait
    ? 'Run their workflows with the same release name, or let them finish, then re-run this job. To let the job wait for them, set or raise wait_for_dependencies_seconds.'
    : stopped
      ? 'Open Signal to see what they need and get them healthy in this release. Then re-run this job.'
      : 'Approve or promote the waiting version in Opsbay. When it is healthy, re-run its release job with confirm_running enabled, then re-run this job.';
  return {
    ...target, waitingFor: canWait ? names : '',
    title: `${app.name} was not deployed because a needed app is not healthy in this release`, hint: `Needs ${names}. ${action}`,
  };
}

/** Ask to start the app. With wait_for_dependencies_seconds, ask again while its needs are pending or running. */
async function requestStart(app: PlannedApp, c: Context): Promise<ApiResponse> {
  const r: Reporter = c.ports.reporter;
  const budget = c.dependencyWaitMs;
  let since: number | undefined;
  let shown = '';
  for (;;) {
    // A refused start creates no attempt, so repeating it is safe.
    const answer = await c.api.request('POST', `${RELEASES}/start`, {
      project: c.plan.project, environment: c.environment, release: c.release, apps: c.plan.expected, app: app.name, imageTag: app.imageTag,
      ...(c.repository ? { repository: c.repository } : {}), ...(c.commit ? { commit: c.commit } : {}),
      ...(app.dependsOn.length > 0 ? { needs: app.dependsOn } : {}), ...(c.retry ? { retry: true } : {}),
    });
    const now = c.ports.now();
    if (since !== undefined) c.dependencyWaitMs = Math.max(0, budget - (now - since));
    const waitingFor = refusalOf(answer, app)?.waitingFor ?? '';
    if (!waitingFor || c.dependencyWaitMs <= 0) return answer;
    since ??= now;
    if (waitingFor !== shown) r.log(`${app.name} waits for ${waitingFor}. Up to ${Math.ceil(c.dependencyWaitMs / 1000)}s left.`);
    shown = waitingFor;
    await c.ports.sleep(Math.min(c.dependencyWaitMs, DEPENDENCY_POLL_MS));
  }
}

function confirmStart(app: PlannedApp, c: Context, answer: ApiResponse): { projectId: string; appId: string; attemptId: string; skip: boolean } {
  const r: Reporter = c.ports.reporter;
  if (answer.status < 200 || answer.status >= 300) {
    failWithApiError(r, `Could not start ${app.name} in this release`, answer, {
      app: app.name, environment: c.environment, imageTag: app.imageTag,
      statusHints: {
        404: 'Check the project, app and environment names. The app must belong to the project in the workspace that issued the token.',
        409: conflictHints.get(apiError(answer).code)
          ?? 'The project or its apps may have changed, or this release name may already be used with a different image, commit or app list. Open the release in Opsbay, then re-run the failed job or choose a new release name.',
      },
    }, [], F);
  }
  const data = dataOf(answer);
  const { projectId, appId, attemptId, skip } = data;
  if (!succeeded(answer) || typeof projectId !== 'string' || !UUID.test(projectId) || typeof appId !== 'string' || !UUID.test(appId)
    || typeof attemptId !== 'string' || !UUID.test(attemptId) || typeof skip !== 'boolean') {
    const hint = 'Open the project in Opsbay to check this release before retrying.';
    return r.fail(`Opsbay did not confirm the start of ${app.name}`, [hint], F, { hint, requestId: requestIdOf(answer), unconfirmed: true });
  }
  return { projectId, appId, attemptId, skip };
}

/** Allow the declared connections and return their variables. Values stay out of the log. */
async function connect(app: PlannedApp, c: Context): Promise<EnvVariable[]> {
  if (app.connections.length === 0) return [];
  const r: Reporter = c.ports.reporter;
  const answer = await c.api.request('POST', '/api/v1/deploy/connections', {
    project: c.plan.project, environment: c.environment, app: app.name, connections: app.connections,
  });
  if (answer.status < 200 || answer.status >= 300) {
    const target = 'Check that each target app has this environment and that the port matches its container port. If the target is new, add it to needs so it is deployed first.';
    const code = apiError(answer).code;
    failWithApiError(r, `Could not connect ${app.name}`, answer, {
      app: app.name, environment: c.environment,
      statusHints: {
        400: target, 404: target,
        409: code === 'CONNECTION_TARGET_SLEEPS'
          ? 'Disable sleep on the target HTTP service in this environment, then retry the release job. Internal requests cannot wake it.'
          : code === 'PROJECT_MEMBERSHIP_CHANGED'
            ? 'The project changed. Check that the source and target apps still belong to this project before retrying.'
            : target,
        403: code === 'CONNECTION_PUBLICATION_UNCONFIRMED'
          ? 'The saved rule needs to be published again. Use a token with deploy:write and connections:write to retry the release job.'
          : 'Ask a workspace Admin to approve the connection or grant connections:write alongside deploy:write.',
        503: code === 'NETWORK_SYNC_FAILED'
          ? 'Network publication is unconfirmed. Retry the release job after network sync. If the problem persists, contact support with the request ID.'
          : 'The connection could not be confirmed. Retry the release job when the service is available.',
      },
    }, [`${app.name} was not deployed.`], F);
  }
  const returned = dataOf(answer).variables;
  const variables = record(returned) ? Object.entries(returned) : [];
  const expected = new Set(app.connections.map(({ variable }) => variable));
  const result: EnvVariable[] = [];
  for (const [name, value] of variables) {
    if (expected.delete(name) && typeof value === 'string' && INTERNAL_URL.test(value)) result.push({ name, value });
  }
  if (!succeeded(answer) || result.length !== app.connections.length || result.length !== variables.length) {
    const hint = 'Check the connections of this app in Opsbay, then retry. Contact Opsbay support if the problem persists.';
    return r.fail(`Opsbay did not return the expected connections for ${app.name}`, [hint], F, { hint, requestId: requestIdOf(answer) });
  }
  for (const { target, port, variable } of app.connections) logField(r, 'Connection', `${variable} → ${target}:${port}`);
  return result;
}

/** Run Deploy for one app. Its step outputs are collected here and never reach GITHUB_OUTPUT. */
async function deployApp(app: PlannedApp, c: Context, variables: readonly EnvVariable[]): Promise<{ outcome: Reported; outputs: Map<string, string> }> {
  const r: Reporter = c.ports.reporter;
  const outputs = new Map<string, string>();
  const reporter: Reporter = {
    out: (name, value) => { outputs.set(name, value); },
    summary: (markdown) => { c.deploySummaries.push(markdown); },
    annotate: (level, text) => r.annotate(level, text),
    mask: (value) => r.mask(value),
    log: (line) => r.log(line),
    fail: (title, lines, _falseOutputs, context) => r.fail(title, lines, F, context),
  };
  const configFile = c.configFiles.get(app.name) ?? '';
  const ports: ActionPorts = {
    reporter,
    fetcher: c.ports.fetcher,
    // An app without its own config must not pick up the one at the repository root.
    readFile: (path) => (configFile === '' && path === DEFAULT_CONFIG_FILE
      ? Promise.reject(Object.assign(new Error('This app has no config file'), { code: 'ENOENT' }))
      : c.ports.readFile(path)),
    exists: (path) => c.ports.exists(path),
    now: () => c.ports.now(),
    sleep: (milliseconds) => c.ports.sleep(milliseconds),
  };
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(c.env).filter(([name]) => !name.startsWith('INPUT_')));
  const inputs: Record<string, string> = {
    ...c.deployInputs, api_url: c.api.origin, token: c.token, app: app.name, environment: c.environment,
    image_tag: app.imageTag, image_digest: app.imageDigest, config_file: configFile, redirects_file: redirectsPath(app), wait_for_healthy: 'true',
  };
  for (const [name, value] of Object.entries(inputs)) env[`INPUT_${name.toUpperCase()}`] = value;
  const exitCode = await deploy(env, ports, c.probe, variables);
  const outcome = outputs.get('outcome') ?? '';
  return { outcome: exitCode === 0 && REPORTED.includes(outcome) ? outcome as Reported : 'failed', outputs };
}

/** Record the outcome. Safe to repeat: Opsbay ignores a duplicate and refuses an attempt that was replaced. */
async function finish(app: PlannedApp, c: Context, attemptId: string, outcome: Reported, deploymentId: string): Promise<string> {
  const r: Reporter = c.ports.reporter;
  const body = { attemptId, outcome, ...(deploymentId ? { deploymentId } : {}) };
  let requestId = '';
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt > 0) await c.ports.sleep(attempt * 2000);
    const answer = await c.api.request('POST', `${RELEASES}/finish`, body, { timeoutMs: 30_000, soft: true });
    if (succeeded(answer)) return '';
    requestId = requestIdOf(answer);
    const { status } = answer;
    if (status === 409) {
      const problem = `Opsbay did not record this result for ${app.name}. A newer attempt may have replaced it.`;
      r.annotate('error', problem);
      return problem;
    }
    if (status >= 300 && status < 500 && status !== 408 && status !== 429) break;
  }
  const problem = `Opsbay did not record the result for ${app.name}. Check Deployments, then retry the release.`;
  r.annotate('error', problem);
  if (requestId) r.log(supportIdLine(requestId));
  return problem;
}

async function releaseApp(app: PlannedApp, c: Context): Promise<AppResult> {
  const r: Reporter = c.ports.reporter;
  const result: AppResult = {
    app: app.name, outcome: 'failed', cause: 'failed', skipped: false, imageTag: app.imageTag, deploymentId: '', defaultUrl: '', signalUrl: '', logsUrl: '', detail: '',
  };
  // Written at once so that later steps have a link even when this job is interrupted.
  const linkSignal = (projectId: string, appId: string): void => {
    result.signalUrl = signalLink(c, projectId, appId);
    r.out('signal_url', result.signalUrl);
    logField(r, 'Signal', result.signalUrl);
  };
  let outcome: Reported = 'failed';
  let attemptId = '';
  let refused = false;
  try {
    const answer = await requestStart(app, c);
    const refusal = refusalOf(answer, app);
    if (refusal) {
      refused = true;
      if (refusal.projectId) linkSignal(refusal.projectId, refusal.appId);
      const requestId = requestIdOf(answer);
      r.fail(refusal.title, [refusal.hint, supportIdLine(requestId)], F, { hint: refusal.hint, requestId });
    }
    const started = confirmStart(app, c, answer);
    linkSignal(started.projectId, started.appId);
    result.logsUrl = logsLink(c, started.appId, app.imageTag);
    logField(r, 'Logs', result.logsUrl);
    if (started.skip) {
      r.log(`${app.name} was already reported healthy in this release. It was not deployed or checked again.`);
      return { ...result, outcome: 'healthy', cause: 'healthy', skipped: true, detail: 'Not deployed or checked again' };
    }
    attemptId = started.attemptId;
    const running = c.confirmRunning ? await runningDeployment(app, c) : '';
    if (running) {
      outcome = 'healthy';
      result.deploymentId = running;
      result.detail = 'The requested image was already running';
      r.log(`${app.name} already runs ${app.imageTag}. Its deployment was added to the release.`);
    } else {
      const deployed = await deployApp(app, c, await connect(app, c));
      outcome = deployed.outcome;
      const id = deployed.outputs.get('deployment_id') ?? '';
      result.deploymentId = UUID.test(id) ? id : '';
      result.defaultUrl = publicAddress(deployed.outputs.get('default_url') ?? '');
      result.detail = outcome === 'healthy' ? '' : deployed.outputs.get('message') ?? '';
      if (outcome === 'healthy' && !result.deploymentId) {
        outcome = 'accepted';
        result.detail = 'Opsbay reported the app healthy without a deployment ID, so the release cannot confirm it';
      }
    }
  } catch (error) {
    outcome = 'failed';
    if (error instanceof ActionFailure) result.detail = failureMessage(error.report);
    else {
      result.detail = 'The deployment stopped unexpectedly. Check Deployments in Opsbay before retrying.';
      r.annotate('error', `${app.name}: ${result.detail}`);
    }
  }
  // No attempt exists, so there is no failed deployment to report.
  if (refused) return { ...result, outcome: 'blocked', cause: 'failed' };
  if (attemptId) {
    const problem = await finish(app, c, attemptId, outcome, result.deploymentId);
    if (problem) {
      result.detail = `${problem} Deploy result: ${labels[outcome]}.`;
      outcome = 'failed';
    }
  }
  return { ...result, outcome, cause: outcome };
}

function overall(results: readonly AppResult[]): Reported {
  if (results.some(({ outcome, cause }) => outcome === 'failed' || (outcome === 'blocked' && !isHeld(cause)))) return 'failed';
  for (const outcome of ['approval-required', 'promotion-required', 'accepted'] as const) {
    if (results.some((result) => result.outcome === outcome)) return outcome;
  }
  return 'healthy';
}

const endings: Record<Reported, { heading: string; next: string }> = {
  healthy: { heading: 'All apps healthy', next: 'Every app deployed by this job was reported healthy.' },
  failed: { heading: 'Release needs attention', next: 'Open Signal for the app that failed. Fix the cause, then choose **Re-run failed jobs** in GitHub. Healthy apps are not deployed again.' },
  'approval-required': { heading: 'Approval required', next: 'Approve the deployment in Opsbay. When it is healthy, re-run this job with `confirm_running` enabled to finish the release.' },
  'promotion-required': { heading: 'Waiting for promotion', next: 'Test and promote the staged version. When it is healthy, re-run this job with `confirm_running` enabled to finish the release.' },
  accepted: { heading: 'Applied, health not verified', next: 'Check the environment in Opsbay. An app that sleeps when idle starts on its next request.' },
};

function endingOf(outcome: Reported, results: readonly AppResult[]): { heading: string; next: string } {
  // A re-run submits an app that still waits again, which can create another approval.
  if (outcome === 'failed' && results.some((result) => isHeld(result.outcome))) {
    const failed = results.some((result) => result.outcome === 'failed');
    return {
      heading: failed ? endings.failed.heading : 'Release not finished',
      next: `${failed ? 'Open Signal for the app that failed and fix the cause.' : 'Some apps were not deployed because another app or job was not ready. Follow **Details** in the table.'} `
        + 'Approve or promote every waiting app in Opsbay and wait until it is healthy. '
        + 'Only then choose **Re-run failed jobs** in GitHub, with `confirm_running` enabled. Healthy apps are not deployed again.',
    };
  }
  if (outcome === 'failed' && !results.some((result) => result.outcome === 'failed')) {
    return {
      heading: 'Release not finished',
      next: 'Some apps were not deployed because another app or job was not ready. Follow **Details** in the table, then choose **Re-run failed jobs** in GitHub. Healthy apps are not deployed again.',
    };
  }
  if (outcome === 'healthy' && results.some(({ skipped }) => skipped)) {
    return {
      heading: 'All apps reported healthy',
      next: 'Apps marked **Reported healthy earlier** were not deployed or checked again. Open Signal for current health. To return to an earlier version, use **Roll back** under **Deployments** for each app.',
    };
  }
  return endings[outcome];
}

function resultTable(results: readonly AppResult[]): string[] {
  const links = (result: AppResult) => [
    result.signalUrl && `[Signal](<${result.signalUrl}>)`, result.logsUrl && `[Logs](<${result.logsUrl}>)`,
    result.defaultUrl && `[Address](<${result.defaultUrl}>)`,
  ].filter(Boolean).join(' · ');
  return ['', '| App | Result | Image tag | Links | Details |', '| --- | --- | --- | --- | --- |',
    ...results.map((result) => `| ${result.app} | ${resultLabel(result)} | ${summaryText(result.imageTag)} | ${links(result)} | ${summaryProse(result.detail)} |`)];
}

export async function run(env: NodeJS.ProcessEnv, ports: ActionPorts, probe: ProbeAddress = probeAddress): Promise<number> {
  const r: Reporter = ports.reporter;
  let heading = 'Release not started';
  let next = 'Open the Release step log for the error and how to resolve it.';
  const details: string[] = [];
  const results: AppResult[] = [];
  const deploySummaries: string[] = [];
  try {
    const input = readInputs(env, INPUTS);
    if (input.token.trim() !== '') r.mask(input.token.trim());
    const github = await githubContext(env, ports.readFile);
    actionHeader(r, 'Release', github.actionRef);

    const origin = apiOrigin(r, input.api_url, F);
    const token = requireInput(r, tokenValue(r, input.token, F), 'token', F);
    const release = requireInput(r, input.release, 'release', F);
    if (!RELEASE_KEY.test(release)) {
      r.fail('release must be 1 to 96 letters, digits, dots, underscores or hyphens, starting with a letter or digit', [], F);
    }
    const environment = requireInput(r, input.environment, 'environment', F);
    if (!ENVIRONMENTS.includes(environment)) r.fail('environment must be dev, test, stage or prod', ['Use the Deploy action for numbered environments.'], F);
    if (!['', 'direct', 'staged'].includes(input.strategy)) r.fail("strategy must be 'direct' or 'staged'", ['Omit strategy to use the environment setting in Opsbay.'], F);
    if (input.wait_timeout_seconds !== '' && wholeSeconds(r, input.wait_timeout_seconds, 'wait_timeout_seconds', 1, F) > MAX_APP_WAIT_SECONDS) {
      r.fail(`wait_timeout_seconds must be at most ${MAX_APP_WAIT_SECONDS}`, [], F);
    }
    if (input.degraded_grace_seconds !== '') wholeSeconds(r, input.degraded_grace_seconds, 'degraded_grace_seconds', 0, F);
    const dependencyWait = input.wait_for_dependencies_seconds === '' ? 0
      : wholeSeconds(r, input.wait_for_dependencies_seconds, 'wait_for_dependencies_seconds', 0, F);
    if (dependencyWait > MAX_DEPENDENCY_WAIT_SECONDS) r.fail(`wait_for_dependencies_seconds must be at most ${MAX_DEPENDENCY_WAIT_SECONDS}`, [], F);
    // Re-running a GitHub job is an explicit request to try again.
    const retry = booleanInput(r, input.retry, 'retry', F) ?? Number(env.GITHUB_RUN_ATTEMPT) > 1;
    const confirmRunning = booleanInput(r, input.confirm_running, 'confirm_running', F) === true;
    if (confirmRunning && !retry) r.fail('confirm_running requires retry', ["Set retry: 'true' when you continue a release."], F);

    let releaseFile = input.release_file || DEFAULT_RELEASE_FILE;
    let plan: ReleasePlan;
    try {
      releaseFile = checkoutPath(releaseFile, 'release_file');
      plan = planRelease(parseReleaseManifest(await readManifest(releaseFile, ports), releaseFile), {
        apps: input.apps, changedFiles: input.changed_files, expectedApps: input.expected_apps,
        imageTag: input.image_tag, imageTags: input.image_tags, imageDigests: input.image_digests, releaseFile,
      });
    } catch (error) {
      return failPreflight(r, error, `the release inputs and ${releaseFile}`);
    }
    details.push(`- **Project** ${summaryText(plan.project)}`, `- **Release** ${summaryText(release)}`, `- **Environment** ${environment}`);
    if (plan.unmatchedFiles > 0) {
      r.log(`${plan.unmatchedFiles} changed files are outside every app path. Add apps that use shared code to the apps input.`);
    }
    if (plan.apps.length === 0) {
      heading = 'No apps to release';
      next = 'The changed files do not belong to an app in the release file.';
      r.log('No apps to release.');
      r.out('outcome', 'unchanged');
      r.out('message', next);
      r.out('results', '[]');
      return 0;
    }

    // Check every app before the first one is deployed.
    const configFiles = new Map<string, string>();
    for (const app of plan.apps) {
      try {
        const file = await checkAppFiles(app, environment, ports);
        if (file) configFiles.set(app.name, file);
      } catch (error) {
        failPreflight(r, error, `the files for ${app.name}`);
      }
    }

    const c: Context = {
      env, ports, probe, token, plan, release, environment, retry, confirmRunning, configFiles, deploySummaries,
      dependencyWaitMs: dependencyWait * 1000,
      api: createApiClient({ origin, token, action: 'release', reporter: r, fetcher: ports.fetcher, falseOutputs: F }),
      repository: /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(github.repository) ? github.repository : '',
      commit: /^[0-9a-f]{7,64}$/.test(github.sha) ? github.sha : '',
      deployInputs: { strategy: input.strategy, wait_timeout_seconds: input.wait_timeout_seconds, degraded_grace_seconds: input.degraded_grace_seconds },
    };
    r.log(`Release ${release} · ${plan.project} / ${environment} · ${plan.apps.map(({ name }) => name).join(' → ')}`);
    const byName = new Map<string, AppResult>();
    for (const app of plan.apps) {
      r.log(`── ${app.name} ──`);
      const unmet = app.dependsOn.flatMap((need) => {
        const dependency = byName.get(need);
        return dependency && dependency.outcome !== 'healthy' ? [dependency] : [];
      });
      const blocker = unmet.find(({ cause }) => !isHeld(cause)) ?? unmet[0];
      let result: AppResult;
      if (blocker) {
        const detail = `Needs ${blocker.app}, which is not healthy in this release`;
        r.annotate(isHeld(blocker.cause) ? 'notice' : 'warning', `${app.name} was not deployed. ${detail}.`);
        result = { app: app.name, outcome: 'blocked', cause: blocker.cause, skipped: false, imageTag: app.imageTag, deploymentId: '', defaultUrl: '', signalUrl: '', logsUrl: '', detail };
      } else result = await releaseApp(app, c);
      byName.set(app.name, result);
      results.push(result);
    }

    const outcome = overall(results);
    ({ heading, next } = endingOf(outcome, results));
    const linked = results.filter(({ signalUrl }) => signalUrl !== '');
    const focus = linked.find((result) => result.outcome === 'failed') ?? linked.find((result) => result.outcome !== 'healthy') ?? (outcome === 'healthy' ? linked[0] : undefined);
    r.out('outcome', outcome);
    r.out('message', results.map((result) => `${result.app}: ${resultLabel(result)}`).join(' · '));
    r.out('signal_url', focus?.signalUrl ?? '');
    r.out('results', JSON.stringify(results.map((result) => ({
      app: result.app, outcome: result.outcome, image_tag: result.imageTag, deployment_id: result.deploymentId,
      default_url: result.defaultUrl, signal_url: result.signalUrl, logs_url: result.logsUrl,
    }))));
    if (outcome === 'healthy') {
      const skipped = results.filter((result) => result.skipped).length;
      r.log(`✓ Release ${release} · all ${results.length} apps in this job are reported healthy${skipped > 0 ? ` · ${skipped} from an earlier attempt` : ''}`);
    }
    return outcome === 'failed' ? 1 : 0;
  } catch (error) {
    r.out('outcome', 'failed');
    if (error instanceof ActionFailure) {
      next = failureSummary(details, error.report, next);
      r.out('message', failureMessage(error.report));
      return 1;
    }
    throw error;
  } finally {
    actionSummary(r, 'Release', heading, results.length > 0 ? [...details, ...resultTable(results)] : details, next);
    for (const summary of deploySummaries) r.summary(summary);
  }
}
