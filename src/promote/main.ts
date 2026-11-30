// Opsbay Promote: copy what runs in one environment to another, or promote the Staged version that waits beside live.
import { createApiClient, dataOf, failWithApiError, heldForApproval, reportNote, requestIdOf, str, token, withSource } from '../core/api.ts';
import { deploymentAddresses } from '../core/addresses.ts';
import { probeAddress, type ProbeAddress } from '../core/https.ts';
import { actionHeader, actionSummary, execute, failureMessage, failureSummary, isMain, logField, type ActionPorts } from '../core/action.ts';
import { githubContext } from '../core/context.ts';
import { apiOrigin, appName, booleanInput, environmentName, readInputs, requireInput, tokenValue, wholeSeconds } from '../core/inputs.ts';
import { ActionFailure, summaryText, type Reporter } from '../core/output.ts';
import { waitForRollout } from '../core/wait.ts';
import { hasRuntimeTarget, runtimeImage } from '../deploy/runtime.ts';

export const INPUTS = [
  'api_url', 'token', 'app', 'mode', 'source_environment', 'target_environment', 'staged_image_tag',
  'wait_for_healthy', 'wait_timeout_seconds', 'degraded_grace_seconds',
] as const;

const F: readonly string[] = [];

export async function run(env: NodeJS.ProcessEnv, ports: ActionPorts, probe: ProbeAddress = probeAddress): Promise<number> {
  const r: Reporter = ports.reporter;
  let heading = 'Promotion request failed';
  let next = 'Open the Promote step log for the error and suggested next step.';
  const details: string[] = [];
  try {
    const input = readInputs(env, INPUTS);
    if (input.token.trim() !== '') r.mask(input.token.trim());
    const ctx = await githubContext(env, ports.readFile);
    actionHeader(r, 'Promote', ctx.actionRef);

    const origin = apiOrigin(r, input.api_url, F);
    const apiToken = requireInput(r, tokenValue(r, input.token, F), 'token', F);
    const app = requireInput(r, appName(env, input.app), 'app (defaults to the repository name)', F);
    const timeout = input.wait_timeout_seconds === '' ? 900 : wholeSeconds(r, input.wait_timeout_seconds, 'wait_timeout_seconds', 1, F);
    const degradedGrace = input.degraded_grace_seconds === '' ? 60 : wholeSeconds(r, input.degraded_grace_seconds, 'degraded_grace_seconds', 0, F);
    const mode = requireInput(r, input.mode, 'mode', F);
    if (mode !== 'copy' && mode !== 'confirm') r.fail('mode must be copy or confirm', [], F);
    const staged = mode === 'confirm';
    const waitEnabled = input.wait_for_healthy === '' ? true : booleanInput(r, input.wait_for_healthy, 'wait_for_healthy', F) === true;
    const environment = environmentName(r, requireInput(r, input.target_environment, 'target_environment', F), 'target_environment', F);
    const imageTag = input.staged_image_tag;
    let body: Record<string, unknown>;
    let label: string;
    if (staged) {
      if (input.source_environment !== '') r.fail('source_environment is only used with mode: copy', [], F);
      // Opsbay requires the waiting tag: a promotion always names the version it releases, so a newer deploy that
      // replaced the waiting version is never promoted by mistake (409 STAGED_VERSION_MISMATCH).
      if (imageTag === '') {
        r.fail('staged_image_tag is required to promote the Staged version', [
          "Pass the deploy step's image_tag output as staged_image_tag. Opsbay promotes the waiting version only when exactly that tag waits.",
        ], F);
      }
      if (imageTag === 'ignored') {
        r.fail('staged_image_tag cannot be the reserved value ignored', [
          'Deploy the image under a unique build tag and promote that tag.',
        ], F);
      }
      label = `${app}/${environment} · image ${imageTag}`;
      body = { action: 'promote-staged', app, environment, image_tag: imageTag };
    } else {
      if (imageTag !== '') r.fail('staged_image_tag is only used with mode: confirm', [], F);
      const from = environmentName(r, requireInput(r, input.source_environment, 'source_environment', F), 'source_environment', F);
      label = `${app} · ${from} → ${environment}`;
      body = { action: 'promote', app, from_environment: from, environment, image_tag: 'ignored' };
    }
    details.push(`- **App** ${summaryText(app)}`, `- **Environment** ${summaryText(environment)}`);
    if (staged) details.push(`- **Image tag** ${summaryText(imageTag)}`);
    else details.push(`- **Source environment** ${summaryText(String(body.from_environment))}`);
    body = withSource(body, env);
    logField(r, 'App', `${app} / ${environment}`);
    logField(r, 'Source', staged ? 'Staged version' : String(body.from_environment));
    if (staged) logField(r, 'Promoting', `${app}:${imageTag}`);

    const hintContext = { app, environment, imageTag };
    const api = createApiClient({ origin, token: apiToken, action: 'promote', reporter: r, fetcher: ports.fetcher, falseOutputs: F });
    const response = await api.request('POST', '/api/v1/deploy/submit', body);

    const requestId = requestIdOf(response);
    if (requestId) details.push(`- **Support request ID** ${requestId}`);
    const held = heldForApproval(response);
    if (held) {
      heading = 'Approval required';
      next = 'Approve the request under Deployments in Opsbay.';
      if (held.approvalId) details.push(`- **Approval ID** ${summaryText(held.approvalId)}`);
      r.annotate('notice', `Promotion held for approval${held.approvalId ? ` (approval ${held.approvalId})` : ''}: a deployment rule requires approval in the portal`);
      r.out('outcome', 'approval-required');
      r.out('approval_id', held.approvalId);
      r.out('message', held.message || 'Held for approval');
      return 0;
    }
    if (response.status !== 200) failWithApiError(r, 'Promotion failed', response, hintContext, [`Target: ${label}`], F);
    const data = dataOf(response);
    if (data.success !== true) {
      const hint = 'Open Deployments in Opsbay to check the request before retrying.';
      r.fail('Opsbay did not confirm the promotion request', [hint], F, { hint, requestId, unconfirmed: true });
    }
    const deploymentId = token(data.deploymentId);
    const previousTag = token(data.previousImageTag);
    let newTag = token(data.newImageTag);
    if (newTag === 'ignored') newTag = '';
    const message = str(data.message);
    const note = str(data.note);
    // A staged promotion releases exactly the confirmed tag (Opsbay refuses any other); copy reports what it copied.
    const want = newTag || (staged ? imageTag : '');
    r.out('previous_image_tag', previousTag);
    r.out('image_tag', want);
    r.out('message', message);
    r.out('approval_id', '');
    if (want) {
      const image = `- **Image tag** ${summaryText(want)}`;
      if (staged) details[2] = image;
      else details.push(image);
    }
    if (deploymentId) details.push(`- **Deployment ID** ${summaryText(deploymentId)}`);
    if (previousTag && previousTag !== want) logField(r, 'Previous', `${app}:${previousTag}`);
    if (!staged && newTag) logField(r, 'Promoting', `${app}:${newTag}`);
    logField(r, 'Deployment', deploymentId || 'Accepted');
    const addAddresses = async (checkHttps: boolean) => {
      const addresses = await deploymentAddresses(api, r, data.appId, environment, checkHttps, probe,
        { omitLiveAddressFromLog: true });
      details.push(...addresses.summary);
      return addresses.liveAddress;
    };
    reportNote(r, note, `Promotion ${label}`);

    if (!waitEnabled || want === '') {
      await addAddresses(false);
      heading = 'Promotion submitted';
      next = 'Follow the rollout under Deployments in Opsbay.';
      if (want === '') r.annotate('notice', `Opsbay did not return the promoted image tag. Follow the rollout in Deployments for ${app}/${environment}.`);
      r.log('✓ Promotion accepted · check Deployments in Opsbay for rollout progress');
      r.out('outcome', 'accepted');
      return 0;
    }
    // A promoted version already ran beside live, so its tag is among the running images before live switches:
    // a confirm promotion is healthy only when live runs the promoted digest (verified for this deployment).
    const promotedDigest = token(data.newImageDigest);
    const exactTarget = staged && hasRuntimeTarget(data.appId, deploymentId, promotedDigest);
    if (promotedDigest) details.push(`- **Image digest** ${summaryText(promotedDigest)}`);
    // Both modes go live: a copy from another environment and a staged promotion are never staged again.
    const result = await waitForRollout({ app, appId: data.appId, deploymentId, environment, imageTag: want, timeoutSeconds: timeout, degradedGraceSeconds: degradedGrace, target: 'live',
      ...(exactTarget ? { verifyImage: async () => {
        const actual = await runtimeImage(api, app, environment, data.appId, deploymentId);
        if (actual.state !== 'running') return actual;
        return { state: actual.digest === promotedDigest ? 'verified' : 'different-digest', ...(actual.requestId ? { requestId: actual.requestId } : {}) };
      } } : {}) },
      { api, reporter: r, now: ports.now, sleep: ports.sleep });
    r.out('health_status', result.healthStatus);
    details.push(`- **Health** ${summaryText(result.healthStatus)}`, `- **Sync** ${summaryText(result.syncStatus)}`);
    const rolloutHealthy = result.healthy === 'true' && result.syncStatus === 'Synced';
    const imageVerified = result.imageVerified === true;
    if (rolloutHealthy && imageVerified) details.push('- **Runtime image** Digest verified');
    else if (rolloutHealthy && exactTarget) {
      r.log('Rollout reported healthy. Opsbay could not verify the promoted image digest in the running instance.');
      details.push('- **Runtime image** Promoted digest not verified');
    }
    const live = await addAddresses(rolloutHealthy && (!exactTarget || imageVerified));
    if (result.exitCode !== 0) {
      heading = 'Promotion needs attention';
      next = 'Opsbay accepted the request. Check Deployments and Health before retrying.';
      if (result.failure) next = failureSummary(details, result.failure, next, 'Status check request ID');
      r.out('message', result.failure ? failureMessage(result.failure) : next);
      r.out('outcome', 'failed');
      return result.exitCode;
    }
    if (result.healthy === 'asleep') {
      heading = 'Promotion applied · environment asleep';
      next = `The environment sleeps when idle. It starts ${want} on the next request; open its address, then check Health in Opsbay.`;
      r.log(`Promotion applied · ${app} / ${environment} is asleep. Health was not checked: no instance runs until the next request.`);
      r.out('message', `Promotion applied. The environment is asleep and starts ${want} on the next request; health was not checked.`);
      r.out('outcome', 'accepted');
      return 0;
    }
    heading = staged ? (imageVerified ? 'Staged version promoted and running live' : 'Staged version promoted and reported healthy') : 'Promoted image reported healthy';
    r.log(live ? `✓ Live at ${live.url} · HTTPS ${live.httpStatus}` : '✓ Promoted image reported healthy');
    next = staged
      ? `Opsbay reports ${imageVerified ? 'live running the promoted digest' : 'the promoted image'} and application health for the environment. Run a smoke test to verify the behavior of the promoted build.`
      : 'Opsbay reports the requested image and application health for the target environment.';
    r.out('outcome', 'healthy');
    return 0;
  } catch (error) {
    r.out('outcome', 'failed');
    if (error instanceof ActionFailure) {
      if (error.report.unconfirmed) heading = 'Promotion result unconfirmed';
      next = failureSummary(details, error.report, next);
      r.out('message', failureMessage(error.report));
      return 1;
    }
    throw error;
  } finally {
    actionSummary(r, 'Promote', heading, details, next);
  }
}

if (isMain(import.meta.url)) await execute(run);
