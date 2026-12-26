import { deploymentAddresses } from '../core/addresses.ts';
import { probeAddress, type ProbeAddress } from '../core/https.ts';
// Opsbay Deploy: submit an image tag to one environment and wait until Opsbay reports it healthy.
// Imported by the Deploy entry point and by Release, which runs it once per app.
import { createApiClient, dataOf, failWithApiError, heldForApproval, record, reportNote, requestIdOf, str, token, withSource } from '../core/api.ts';
import { actionHeader, actionSummary, failureSummary, failureMessage, failConfig, logField, shortDigest, type ActionPorts } from '../core/action.ts';
import { ConfigError, DEFAULT_CONFIG_FILE, SHAPE_HINT, checkSettings, globalEnv, loadAppConfig, resolveEnvironmentConfig, stagedConfig } from '../core/config.ts';
import { githubContext } from '../core/context.ts';
import { apiOrigin, appName, booleanInput, environmentName, imageDigest, readInputs, requireInput, tokenValue, wholeSeconds } from '../core/inputs.ts';
import { ActionFailure, publicAddress, summaryText, type Reporter } from '../core/output.ts';
import { KEEP_LINE, RedirectsError, loadRedirects } from '../core/redirects.ts';
import { changeLine, changesOf, servicesOf, summaryProse, takeRelationships, type Service } from '../core/services.ts';
import { waitForRollout } from '../core/wait.ts';
import { deploymentSettings } from './environment-settings.ts';
import { deployedEnvironment, hasRuntimeTarget, imageLabel, runtimeImage } from './runtime.ts';

export const INPUTS = [
  'api_url', 'token', 'environment', 'image_tag', 'app', 'image', 'image_digest', 'config_file',
  'redirects_file', 'strategy', 'wait_for_healthy', 'wait_timeout_seconds', 'degraded_grace_seconds',
] as const;

const F: readonly string[] = [];

export interface AppSettings {
  declaredServices: { declared: boolean; services: Record<string, Service> };
  relationships: Record<string, string>;
  settings: Record<string, unknown>;
  global: unknown[];
  staged: Record<string, unknown>;
}

/** Everything Deploy reads from an app config for one environment. Throws ConfigError. */
export function appSettings(doc: unknown, environment: string): AppSettings {
  const declaredServices = servicesOf(doc);
  const { relationships, rest } = takeRelationships(resolveEnvironmentConfig(doc, environment, { persistGlobals: true }), environment, declaredServices.services);
  const settings = deploymentSettings(rest, environment);
  const global = globalEnv(doc);
  const staged = stagedConfig(doc, environment);
  checkSettings(staged, `${environment}-staged`, ['env']);
  return { declaredServices, relationships, settings, global, staged };
}

export interface EnvVariable { name: string; value: string }

/** Add variables that Opsbay returned for this deploy. A name the app config already sets is refused. */
export function addVariables(app: AppSettings, variables: readonly EnvVariable[]): AppSettings {
  if (variables.length === 0) return app;
  const config = record(app.settings.config) ? app.settings.config : {};
  const env: unknown[] = Array.isArray(config.env) ? config.env : [];
  const staged: unknown[] = Array.isArray(app.staged.env) ? app.staged.env : [];
  const taken = new Set([...env, ...staged, ...app.global].map((entry) => (record(entry) ? entry.name : undefined)));
  for (const { name } of variables) {
    if (taken.has(name)) {
      throw new ConfigError(`${name} is set by both the app config and a connection`, ['Remove the variable from env, or rename the connection.']);
    }
    taken.add(name);
  }
  return { ...app, settings: { ...app.settings, config: { ...config, env: [...env, ...variables] } } };
}

function stagedLink(value: string): string {
  const address = publicAddress(value);
  if (address && new URL(address).pathname === '/') return `[Open the Staged address](<${address}>)`;
  return 'Find the Staged address in Opsbay under **Network → Domains**.';
}

export async function run(env: NodeJS.ProcessEnv, ports: ActionPorts, probe: ProbeAddress = probeAddress, variables: readonly EnvVariable[] = []): Promise<number> {
  const r: Reporter = ports.reporter;
  let heading = 'Deployment request failed';
  let next = 'Open the Deploy step log for the error and how to resolve it.';
  const details: string[] = [];
  try {
    const input = readInputs(env, INPUTS);
    if (input.token.trim() !== '') r.mask(input.token.trim());
    const ctx = await githubContext(env, ports.readFile);
    actionHeader(r, 'Deploy', ctx.actionRef);

    const origin = apiOrigin(r, input.api_url, F);
    const apiToken = requireInput(r, tokenValue(r, input.token, F), 'token', F);
    const app = requireInput(r, appName(env, input.app), 'app (defaults to the repository name)', F);
    const environment = environmentName(r, requireInput(r, input.environment, 'environment', F), 'environment', F);
    const imageTag = requireInput(r, input.image_tag, 'image_tag', F);
    details.push(`- **App** ${summaryText(app)}`, `- **Environment** ${summaryText(environment)}`, `- **Image tag** ${summaryText(imageTag)}`);
    const digest = imageDigest(r, input.image_digest, F);
    // The wait step's numbers are checked before anything is submitted: a bad value must not leave a deploy behind a red job.
    const timeout = input.wait_timeout_seconds === '' ? 900 : wholeSeconds(r, input.wait_timeout_seconds, 'wait_timeout_seconds', 1, F);
    const degradedGrace = input.degraded_grace_seconds === '' ? 60 : wholeSeconds(r, input.degraded_grace_seconds, 'degraded_grace_seconds', 0, F);
    const strategy = input.strategy;
    if (strategy !== '' && strategy !== 'direct' && strategy !== 'staged') {
      r.fail("strategy must be 'direct' or 'staged'", ['Omit strategy to use the environment setting in Opsbay.'], F);
    }
    const waitEnabled = input.wait_for_healthy === '' ? true : booleanInput(r, input.wait_for_healthy, 'wait_for_healthy', F) === true;
    const configFile = input.config_file || DEFAULT_CONFIG_FILE;
    const redirectsFile = input.redirects_file || '.opsbay/redirects.yaml';

    let configured: AppSettings = { declaredServices: { declared: false, services: {} }, relationships: {}, settings: {}, global: [], staged: {} };
    let doc: unknown;
    try {
      doc = await loadAppConfig(input.config_file, ports.readFile);
    } catch (error) {
      failConfig(r, error, configFile, ['No deployment request was sent to Opsbay.'], F);
    }
    try {
      configured = addVariables(appSettings(doc, environment), variables);
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      const hint = error.hintLines[0];
      if (hint) r.fail(error.message, error.hintLines, F, { hint });
      r.fail(`Unexpected structure in ${configFile}`, [error.message, SHAPE_HINT], F);
    }
    const { declaredServices, relationships, settings, global, staged } = configured;

    let body: Record<string, unknown> = { action: 'deploy', app, environment, image_tag: imageTag, ...settings };
    if (ctx.sha) body.commit_sha = ctx.sha;
    body = withSource(body, env);
    if (input.image) body.image = input.image;
    if (digest) body.image_digest = digest;
    if (global.length > 0) body.global_env = global;
    if (Object.keys(staged).length > 0) body.staged_config = staged;
    if (strategy !== '') body.strategy = strategy;

    let redirectCount = 0;
    let redirectSource = '';
    let redirects;
    try {
      redirects = await loadRedirects(redirectsFile, { exists: ports.exists, read: ports.readFile });
    } catch (error) {
      if (!(error instanceof RedirectsError)) throw error;
      if (error.source.endsWith('.csv')) r.fail(`Could not read ${error.source}: ${error.message}`, [KEEP_LINE], F);
      failConfig(r, error, error.source, [KEEP_LINE], F);
    }
    if (redirects) {
      redirectSource = redirects.source;
      redirectCount = redirects.entries.length;
      if (redirectCount > 0) r.log(`Found ${redirectCount} redirects in ${redirectSource}`);
      else r.annotate('warning', `${redirectSource} contains 'redirects: []'. This deploy requests removal of all CI-managed redirects for ${app}/${environment}. Portal-managed redirects stay in effect.`);
      body.redirects = redirects.entries;
    }

    const api = createApiClient({ origin, token: apiToken, action: 'deploy', reporter: r, fetcher: ports.fetcher, falseOutputs: F });
    logField(r, 'App', `${app} / ${environment}`);
    if (declaredServices.declared) {
      // Before the deploy request, so a connection made now is part of this deploy. Never sent without a services: key.
      const source: Record<string, string> = { path: configFile };
      if (/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(ctx.repository)) source.repository = ctx.repository;
      if (/^[0-9a-f]{7,40}$/.test(ctx.sha)) source.commit_sha = ctx.sha;
      const answer = await api.request('POST', '/api/v1/deploy/services', { app, environment, services: declaredServices.services, relationships, source });
      if (answer.status !== 200) {
        failWithApiError(r, 'Services from the config file were not applied', answer, { app, environment, configFile },
          ['No deployment request was sent to Opsbay.'], F);
      }
      const applied = dataOf(answer);
      if (applied.applied === false) {
        r.log(`Services: ${environment} does not exist in Opsbay yet. They are applied on the next deploy.`);
        details.push('- **Services** Applied on the next deploy, once the environment exists.');
      }
      for (const change of changesOf(applied)) {
        const line = changeLine(change);
        logField(r, 'Service', line);
        details.push(`- **Service** ${summaryProse(line)}`);
        if (change.outcome === 'refused') r.annotate('warning', `Config file ${line}`);
      }
    }
    const imageName = input.image.split('/').at(-1) || app;
    const expectedImage = `${imageName}:${imageTag}`;
    const before = await deployedEnvironment(api, app, environment);
    const priorImage = before && imageLabel(before.imageName, before.imageTag);
    const observedBefore = priorImage && before
      ? await runtimeImage(api, app, environment, before.appId, before.deploymentId) : undefined;
    if (priorImage && observedBefore?.state === 'running') {
      logField(r, 'Running', `${priorImage} · ${shortDigest(observedBefore.digest)}`);
      details.push(`- **Running image before deploy** ${summaryText(priorImage)}`);
    } else if (priorImage) {
      logField(r, 'Previous', `${priorImage} · running image not verified`);
    } else {
      logField(r, 'Running', 'Image not verified');
    }
    logField(r, 'Deploying', `${expectedImage}${digest ? ` · ${shortDigest(digest)}` : ''}`);
    details.push(`- **Expected image** ${summaryText(expectedImage)}`);
    const access = body.network_access ?? before?.networkAccess;
    const privateAccess = access === 'vpn' || access === 'private' ? access : '';
    const response = await api.request('POST', '/api/v1/deploy/submit', body);
    const requestId = requestIdOf(response);
    if (requestId) details.push(`- **Support request ID** ${requestId}`);
    const held = heldForApproval(response);
    if (held) {
      heading = 'Approval required';
      next = 'Review and approve the deployment in Opsbay. The rollout starts after approval.';
      if (held.approvalId) details.push(`- **Approval ID** ${summaryText(held.approvalId)}`);
      r.annotate('notice', `Deployment held for approval${held.approvalId ? ` (approval ${held.approvalId})` : ''}: a deployment rule requires approval in the portal`);
      r.out('outcome', 'approval-required');
      r.out('approval_id', held.approvalId);
      r.out('message', 'Deployment held for approval — nothing rolls out until it is approved in the portal');
      return 0;
    }
    const hintContext = { app, environment, imageTag, configFile, redirectCount, redirectSource, staged: strategy === 'staged' };
    if (response.status !== 200) failWithApiError(r, 'Deploy failed', response, hintContext, [`App: ${app}  Env: ${environment}  Tag: ${imageTag}`], F);
    const data = dataOf(response);
    if (data.success !== true) {
      const hint = 'Open Deployments in Opsbay to check the request before retrying.';
      r.fail('Opsbay did not confirm the deployment request', [hint], F, { hint, requestId, unconfirmed: true });
    }

    const previousTag = token(data.previousImageTag);
    const recordedTag = token(data.newImageTag);
    const message = str(data.message);
    const deploymentId = token(data.deploymentId);
    const note = str(data.note);
    const publicAccess = access === 'public';
    const stagedUrl = publicAccess ? publicAddress(str(data.stagedUrl)) : '';
    // A staged deploy sets the version up beside live; it waits there for Promote and takes no traffic.
    const stagedDeploy = data.staged === true;
    const newDigest = token(data.newImageDigest) || token(data.imageDigest);
    const previousDigest = token(data.previousImageDigest);
    if (recordedTag && recordedTag !== imageTag) r.annotate('warning', `Requested ${imageTag} but Opsbay recorded ${recordedTag}`);
    // Image content comparison: digests when both are present, otherwise unknown — never guessed from tags.
    const imageChanged = newDigest && previousDigest ? (newDigest === previousDigest ? 'false' : 'true') : 'unknown';
    const finalTag = recordedTag || imageTag;
    details[2] = `- **Image tag** ${summaryText(finalTag)}`;
    if (newDigest) details.push(`- **Image digest** ${summaryText(newDigest)}`);
    if (deploymentId) details.push(`- **Deployment ID** ${summaryText(deploymentId)}`);
    r.out('previous_image_tag', previousTag);
    r.out('image_tag', finalTag);
    r.out('image_digest', newDigest);
    r.out('image_changed', imageChanged);
    r.out('deployment_id', deploymentId);
    r.out('staged_url', stagedUrl);
    r.out('approval_id', '');
    logField(r, 'Deployment', `${deploymentId || 'Accepted'}${newDigest && newDigest !== digest ? ` · digest ${shortDigest(newDigest)}` : ''}`);
    if (imageChanged === 'false') {
      r.log('Reusing the previous image digest. Opsbay can still roll out configuration changes.');
      details.push('- **Image content** Same digest as the previous deployment. Settings can still change.');
    } else if (imageChanged === 'true' && previousTag === imageTag) {
      r.annotate('notice', `${imageTag} now points to a different image. Use a unique tag for each build.`);
    }
    if (!priorImage && previousTag && previousTag !== finalTag) {
      logField(r, 'Previous', `${previousTag} · running image not verified`);
    }
    reportNote(r, note, `Deploy ${imageTag} → ${environment}`);

    if (stagedDeploy) logField(r, 'Strategy', 'Staged · the version waits beside live for promotion');
    if (!waitEnabled) {
      details.push(...(await deploymentAddresses(api, r, data.appId, environment, false, probe, { access: privateAccess })).summary);
      heading = 'Deployment submitted';
      next = 'Follow the rollout under **Deployments** in Opsbay.';
      r.log('✓ Deployment accepted · check Deployments in Opsbay for rollout progress');
      r.out('outcome', 'accepted');
      r.out('message', message || 'Deploy submitted');
      return 0;
    }
    const expectedDigest = digest || newDigest;
    const exactTarget = hasRuntimeTarget(data.appId, deploymentId, expectedDigest);
    const result = await waitForRollout({
      app, appId: data.appId, deploymentId, environment, imageTag: finalTag, timeoutSeconds: timeout, degradedGraceSeconds: degradedGrace,
      reusesImage: imageChanged === 'false',
      target: stagedDeploy ? 'staged' : 'live', ...(stagedUrl ? { stagedUrl } : {}),
      ...(exactTarget ? { verifyImage: async () => {
        const actual = await runtimeImage(api, app, environment, data.appId, deploymentId);
        if (actual.state !== 'running') return actual;
        return { state: actual.digest === expectedDigest ? 'verified' : 'different-digest', ...(actual.requestId ? { requestId: actual.requestId } : {}) };
      } } : {}),
    }, { api, reporter: r, now: ports.now, sleep: ports.sleep });
    r.out('health_status', result.healthStatus);
    r.out('sync_status', result.syncStatus);
    details.push(`- **Health** ${summaryText(result.healthStatus)}`, `- **Sync** ${summaryText(result.syncStatus)}`);
    const rolloutHealthy = result.healthy === 'true' && result.syncStatus === 'Synced';
    const imageVerified = result.imageVerified === true;
    if (rolloutHealthy && imageVerified) {
      details.push('- **Runtime image** Digest verified');
    } else if (rolloutHealthy && exactTarget) {
      r.log('Rollout reported healthy. Opsbay could not verify the expected image digest in the running instance.');
      details.push('- **Runtime image** Expected digest not verified');
    }
    const addresses = await deploymentAddresses(api, r, data.appId, environment,
      rolloutHealthy && (!exactTarget || imageVerified), probe, { omitLiveAddressFromLog: true, access: privateAccess });
    details.push(...addresses.summary);
    if (result.healthy === 'true') {
      heading = 'Deployment healthy';
      next = 'Opsbay observed the requested image tag and reported the app healthy.';
      const live = addresses.liveAddress;
      if (privateAccess && rolloutHealthy) {
        r.log(`✓ Deployment healthy · ${app} / ${environment} · ${privateAccess === 'vpn' ? 'VPN-only access' : 'Private access'}`);
      } else if (live) {
        heading = 'Deployment live';
        r.log(`✓ Live at ${live.url} · HTTPS ${live.httpStatus}`);
      } else if (result.syncStatus !== 'Synced') {
        r.log(`Deployment healthy · ${app} / ${environment} · sync status ${result.syncStatus}. Check the environment in Opsbay.`);
      } else {
        r.log(`Deployment healthy · ${app} / ${environment} · no public address verified. Check Network → Domains in Opsbay.`);
      }
      r.out('outcome', 'healthy');
      r.out('message', 'Requested image tag observed; application health Healthy. See the address statuses for HTTPS results.');
    } else if (result.healthy === 'asleep') {
      heading = 'Deployment applied · environment asleep';
      next = `The environment sleeps when idle. It starts ${finalTag} on the next request; open its address, then check Health in Opsbay.`;
      r.log(`Deployment applied · ${app} / ${environment} is asleep. Health was not checked: no instance runs until the next request.`);
      r.out('outcome', 'accepted');
      r.out('message', `Deployment applied. The environment is asleep and starts ${finalTag} on the next request; health was not checked.`);
    } else if (result.healthy === 'staged') {
      heading = 'Staged version ready for review';
      const stagedAccess = privateAccess ? 'Check access to the Staged address in Opsbay.' : stagedLink(stagedUrl);
      next = `${stagedAccess} Test the release, then promote it in Opsbay or with the Promote action. Live still serves the current release.`;
      r.log('Staged · test the release before promoting it');
      r.out('outcome', 'promotion-required');
      r.out('message', 'Staged and waiting for promotion — live has NOT changed to the new version');
    } else {
      r.out('outcome', 'failed');
      heading = 'Rollout needs attention';
      next = 'Opsbay accepted the request. Check Deployments and Health before retrying.';
      if (result.failure) {
        next = failureSummary(details, result.failure, next, 'Status check request ID');
        r.out('message', failureMessage(result.failure));
      } else r.out('message', next);
    }
    return result.exitCode;
  } catch (error) {
    r.out('outcome', 'failed');
    if (error instanceof ActionFailure) {
      if (error.report.unconfirmed) heading = 'Deployment result unconfirmed';
      next = failureSummary(details, error.report, next);
      r.out('message', failureMessage(error.report));
      return 1;
    }
    throw error;
  } finally {
    actionSummary(r, 'Deploy', heading, details, next);
  }
}
