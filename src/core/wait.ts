// Check the requested tag against the rollout status Opsbay reports.
import { dataOf, record, requestIdOf, supportIdLine, type ApiClient } from './api.ts';
import { publicAddress, type FailureReport, type Reporter } from './output.ts';

/**
 * What the wait is for:
 *   live    the tag must run as the live version and become Healthy (a direct deploy, a copy between
 *           environments, or the promotion of a staged version);
 *   staged  the tag was set up beside live (strategy staged): it must be listed as the waiting version and
 *           Opsbay must report it ready to promote. With a deployment id, the runtime evidence for that staged
 *           deployment decides (needs-promotion, failed, superseded); without usable evidence the waiting tag and
 *           awaitingPromotion=true decide. The live version's health is not this release's health and is never
 *           used to decide.
 */
export type WaitTarget = 'live' | 'staged';

interface ImageVerification {
  state: 'verified' | 'pending' | 'different-digest' | 'failed' | 'superseded' | 'unavailable';
  requestId?: string;
}

export interface WaitParams {
  app: string;
  appId?: unknown;
  deploymentId?: string;
  environment: string;
  imageTag: string;
  timeoutSeconds: number;
  degradedGraceSeconds: number;
  target: WaitTarget;
  pollIntervalSeconds?: number;
  syncGraceSeconds?: number;
  stagedUrl?: string;
  reusesImage?: boolean;
  verifyImage?: () => Promise<ImageVerification>;
}

export interface WaitPorts {
  api: ApiClient;
  reporter: Reporter;
  now: () => number;
  sleep: (milliseconds: number) => Promise<void>;
}

export interface WaitResult {
  /** 'asleep': the release is applied and the environment sleeps; the next request starts it. Not a health result. */
  healthy: 'true' | 'false' | 'staged' | 'asleep';
  healthStatus: string;
  syncStatus: string;
  exitCode: 0 | 1;
  imageVerified?: boolean;
  failure?: FailureReport;
}

const workloadHints = new Map<string, string>([
  ['AUTOSCALER_NOT_READY', 'Autoscaling is configured but the autoscaler has not become ready. Open Scaling in Opsbay and check the autoscaling settings.'],
  ['AUTOSCALER_CONFIGURATION_REJECTED', 'The autoscaling configuration could not be applied. Open Scaling in Opsbay and review the settings.'],
  ['CONFIGURATION_APPLY_FAILED', 'Opsbay could not apply the release configuration. Open Deployments in Opsbay and review this rollout.'],
  ['STORAGE_NOT_READY', 'Storage for the environment is not ready. Check the attached storage in Opsbay.'],
  ['ROUTE_NOT_READY', 'An environment route is not ready. Check Routes & redirects in Opsbay.'],
  ['CERTIFICATE_NOT_READY', 'A TLS certificate is not ready. Check the domain in Opsbay.'],
  ['CONTAINER_START_FAILED', 'A container could not start. Check application logs and the image entrypoint.'],
  ['CONTAINER_EXITED', 'A container exited. Check application logs and the image entrypoint.'],
  ['BACKOFF', 'A container is backing off after repeated failures. Check the environment’s Health view and application logs.'],
  ['CRASH_LOOP', 'A container keeps restarting. Read the application logs.'],
  ['IMAGE_PULL_FAILED', 'A container could not pull its image. Check the image tag and registry access.'],
  ['OUT_OF_MEMORY', 'A container ran out of memory. Check its memory limit and usage.'],
  ['CONFIG_ERROR', 'A container could not load its configuration. Check required environment variables and secrets.'],
  ['UNSCHEDULABLE', 'An instance could not be scheduled. Check resource requests and limits.'],
  ['VOLUME_MOUNT_FAILED', 'A volume could not be mounted. Check storage attached to the environment.'],
  ['HEALTH_CHECK_FAILED', 'A health check failed. Check the container port, health path and startup time.'],
  ['QUOTA_EXCEEDED', 'A resource quota prevented an instance from starting. Check Quotas in Opsbay.'],
]);

function descriptions(codes: readonly unknown[]): string {
  const hints = new Set<string>();
  for (const code of codes) {
    const hint = typeof code === 'string' ? workloadHints.get(code) : undefined;
    if (hint) hints.add(hint);
    if (hints.size === 3) break;
  }
  return hints.size ? `Environment Health also reports: ${[...hints].join(' ')}` : '';
}

const isDeploymentId = (value: string | undefined): value is string =>
  Boolean(value && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value));

interface DiagnosticObservation {
  hint: string;
  requestId?: string;
  rejected?: boolean;
  superseded?: boolean;
}
async function environmentHealthHint(api: ApiClient, p: WaitParams, allowEnvironmentDiagnostics = true): Promise<DiagnosticObservation> {
  const query = new URLSearchParams({ app: p.app, environment: p.environment });
  if (isDeploymentId(p.deploymentId)) query.set('deploymentId', p.deploymentId);
  const response = await api.request('GET', `/api/v1/deploy/diagnostics?${query}`, undefined, { timeoutMs: 8000, soft: true });
  const data = dataOf(response);
  if (response.status === 200) {
    if (data.observation === 'superseded') return { hint: 'Opsbay reports that a newer deployment is current. Review it before retrying.', requestId: requestIdOf(response), superseded: true };
    const codes = data.observation === 'observed' && Array.isArray(data.reasons) ? data.reasons : [];
    return {
      hint: descriptions(codes), requestId: requestIdOf(response),
      rejected: codes.includes('AUTOSCALER_CONFIGURATION_REJECTED') || codes.includes('CONFIGURATION_APPLY_FAILED'),
    };
  }
  // Older Opsbay versions only offer environment Health. Keep that optional read
  // for old workspaces; never substitute its raw provider fields for diagnostics.
  if (!allowEnvironmentDiagnostics || response.status !== 404 || typeof p.appId !== 'string' || !isDeploymentId(p.appId)) return { hint: '' };
  const path = `/api/v1/apps/${p.appId}/deployment-health?environment=${encodeURIComponent(p.environment)}`;
  const diagnosticResponse = await api.request('GET', path, undefined, { timeoutMs: 8000, soft: true });
  const diagnostics = dataOf(diagnosticResponse).diagnosticHints;
  if (diagnosticResponse.status !== 200 || !record(diagnostics) || !Array.isArray(diagnostics.reasons)) return { hint: '' };
  const codes = diagnostics.reasons.map(reason => record(reason) ? reason.code : undefined);
  return { hint: descriptions(codes), requestId: requestIdOf(diagnosticResponse) };
}

/**
 * Runtime evidence for the staged deployment itself (GET /deploy/status with deploymentId). Opsbay observes the
 * staged workload and reports phase pending | needs-promotion | failed | superseded | unknown with a reasonCode.
 *   usable       the evidence decides this poll;
 *   unsupported  Opsbay cannot give evidence for this deployment (older API, no runtimeEvidence, provenance
 *                unavailable, 400/404): fall back to the legacy awaitingPromotion check for the rest of the wait;
 *   unavailable  a transient read failure: the legacy check decides this poll.
 */
type StagedEvidence =
  | { kind: 'usable'; phase: EvidencePhase; reason: string; sync: string; requestId: string }
  | { kind: 'unsupported' }
  | { kind: 'unavailable' };

type EvidencePhase = 'pending' | 'needs-promotion' | 'failed' | 'superseded' | 'unknown';
const evidencePhases: ReadonlySet<string> = new Set<EvidencePhase>(['pending', 'needs-promotion', 'failed', 'superseded', 'unknown']);

async function stagedEvidence(api: ApiClient, p: WaitParams, deploymentId: string): Promise<StagedEvidence> {
  const query = new URLSearchParams({ app: p.app, environment: p.environment, deploymentId });
  const response = await api.request('GET', `/api/v1/deploy/status?${query}`, undefined, { timeoutMs: 30_000, soft: true });
  if (response.status === 400 || response.status === 404) return { kind: 'unsupported' };
  if (response.status !== 200 || response.body === null) return { kind: 'unavailable' };
  const data = dataOf(response);
  const evidence = data.runtimeEvidence;
  if (!record(evidence)) return { kind: 'unsupported' };
  if (evidence.version !== 1 || evidence.deploymentId !== deploymentId || evidence.environment !== p.environment
    || (typeof p.appId === 'string' && evidence.appId !== p.appId)) return { kind: 'unavailable' };
  const phase = typeof evidence.phase === 'string' && evidencePhases.has(evidence.phase) ? evidence.phase as EvidencePhase : undefined;
  if (!phase) return { kind: 'unavailable' };
  const reason = typeof evidence.reasonCode === 'string' && /^[A-Z_]{1,64}$/.test(evidence.reasonCode) ? evidence.reasonCode : 'UNKNOWN';
  if (phase === 'unknown' && reason === 'PROVENANCE_UNAVAILABLE') return { kind: 'unsupported' };
  const sync = typeof data.syncStatus === 'string' && ['Synced', 'OutOfSync'].includes(data.syncStatus) ? data.syncStatus : 'Unknown';
  return { kind: 'usable', phase, reason, sync, requestId: requestIdOf(response) };
}

export async function waitForRollout(p: WaitParams, ports: WaitPorts): Promise<WaitResult> {
  const r = ports.reporter;
  const poll = p.pollIntervalSeconds ?? 10;
  const syncGrace = p.syncGraceSeconds ?? 30;
  const degradedGrace = p.degradedGraceSeconds;
  const timeout = p.timeoutSeconds;
  const tag = p.imageTag;
  const imageLabel = p.reusesImage ? 'Requested image' : 'New image';
  const waitForImage = p.reusesImage ? 'Waiting for the rollout with the same image' : 'Waiting for the new image';
  const target = `${p.app}/${p.environment}`;
  const finish = (healthy: WaitResult['healthy'], healthStatus: string, syncStatus: string, exitCode: 0 | 1): WaitResult => ({ healthy, healthStatus, syncStatus, exitCode });
  const sleep = (seconds: number) => ports.sleep(seconds * 1000);

  const minUseful = degradedGrace + syncGrace + 30;
  if (timeout < minUseful) {
    r.annotate('warning', `wait_timeout_seconds=${timeout}s is below the combined grace periods (${minUseful}s); a broken release may time out instead of failing fast.`);
  }
  const healthStates = new Set(['Healthy', 'Progressing', 'Degraded', 'Suspended', 'Missing']);
  const syncStates = new Set(['Synced', 'OutOfSync']);
  const statusPath = `/api/v1/deploy/status?app=${encodeURIComponent(p.app)}&environment=${encodeURIComponent(p.environment)}`;
  const start = ports.now();
  let lastStatus = '';
  let lastReport = -Infinity;
  const report = (elapsed: number, message: string): void => {
    if (message === lastStatus && elapsed - lastReport < 30) return;
    r.log(`  [${elapsed}s] ${message}`);
    lastStatus = message;
    lastReport = elapsed;
  };
  let lastHealth = 'Unknown';
  let lastSync = 'Unknown';
  let lastTag = 'unknown';
  let lastRequestId = '';
  let statusUnavailable = false;
  let imageVerificationPending = false;
  const fail = async (health: string, sync: string, title: string, hint: string, requestId = lastRequestId,
    evidence?: DiagnosticObservation): Promise<WaitResult> => {
    const inspectHealth = !statusUnavailable && (health === 'Degraded' || (health === 'Timeout' && (lastSync === 'OutOfSync' || lastHealth !== 'Unknown' && lastHealth !== 'Healthy')));
    const diagnostic = evidence ?? (inspectHealth ? await environmentHealthHint(ports.api, p) : undefined);
    if (diagnostic?.hint) hint = `${hint} ${diagnostic.hint}`;
    const diagnosticRequestId = diagnostic?.requestId;
    r.annotate('error', title);
    if (hint) r.log(hint);
    if (requestId) r.log(supportIdLine(requestId));
    if (diagnosticRequestId && diagnosticRequestId !== requestId) r.log(`Diagnostic request ID: ${diagnosticRequestId}`);
    return { ...finish('false', health, sync, 1), failure: {
      title, hint, requestId, ...(diagnosticRequestId ? { diagnosticRequestId } : {}),
    } };
  };
  const checkConfiguration = async (sync: string): Promise<WaitResult | undefined> => {
    if (sync !== 'OutOfSync' || !isDeploymentId(p.deploymentId)) return undefined;
    const diagnostic = await environmentHealthHint(ports.api, p, false);
    if (!diagnostic.rejected && !diagnostic.superseded) return undefined;
    return fail(diagnostic.superseded ? 'Aborted' : 'Degraded', sync,
      diagnostic.superseded ? 'A different deployment is now current' : 'The release configuration was rejected',
      'Opsbay accepted the request. Review this deployment before retrying.', lastRequestId, diagnostic);
  };
  let degradedSince = -1;
  let healthySince = -1;
  let stagedReadySince = -1;
  let seenLive = false;
  let useEvidence = true;
  r.log(`Checking rollout · timeout ${timeout}s`);
  for (;;) {
    const elapsed = Math.floor((ports.now() - start) / 1000);
    if (elapsed >= timeout) {
      return fail('Timeout', lastSync,
        `Rollout check timed out after ${timeout}s for ${target} · expected ${tag} · last reported ${lastTag} · ${lastHealth} / ${lastSync}`,
        statusUnavailable
          ? 'The last status check could not be read. Opsbay accepted the request. Check Deployments for the current rollout before retrying.'
          : imageVerificationPending
            ? 'Opsbay reported the requested image and a healthy rollout, but the running digest could not be verified in time. Check Deployments before retrying.'
            : !seenLive
              ? 'Opsbay accepted the request, but did not report the requested image before the time limit. Check Deployments and Health before retrying.'
              : p.target === 'staged'
                ? 'Opsbay set up the staged version, but it did not become ready to promote in time. Live is unchanged. Check the Staged version in Deployments and Health before retrying.'
              : 'Opsbay accepted the request, but the rollout did not become ready in time. Check Deployments and Health before retrying.');
    }

    if (p.target === 'staged' && useEvidence && isDeploymentId(p.deploymentId)) {
      const evidence = await stagedEvidence(ports.api, p, p.deploymentId);
      if (evidence.kind === 'unsupported') useEvidence = false;
      if (evidence.kind === 'usable') {
        statusUnavailable = false;
        seenLive = true;
        lastSync = evidence.sync;
        lastRequestId = evidence.requestId;
        if (evidence.phase === 'needs-promotion') {
          r.log(`Staged version ready for review — ${tag} waits for promotion. Live still serves the current release. (${elapsed}s)`);
          const address = publicAddress(p.stagedUrl ?? '');
          if (address) r.log(`Staged address  ${address}`);
          return finish('staged', 'Staged', evidence.sync, 0);
        }
        if (evidence.phase === 'failed') {
          return fail('Degraded', evidence.sync, `The staged version ${tag} failed for ${target} (${evidence.reason})`,
            'Live is unchanged and still serves the current release. Open the Staged version in Deployments and the environment’s Health view for the cause, fix it, then deploy again.',
            evidence.requestId);
        }
        if (evidence.phase === 'superseded') {
          return evidence.reason === 'STAGED_PROMOTED'
            ? fail('Aborted', evidence.sync, `The staged version ${tag} was already promoted for ${target} (${evidence.reason})`,
              'Someone promoted it before this step finished: it now goes live through its own promotion, so there is nothing left to promote. Open Deployments to follow that rollout.',
              evidence.requestId)
            : fail('Aborted', evidence.sync, `The staged version ${tag} was replaced for ${target} (${evidence.reason})`,
              'A newer deploy replaced it or it was aborted, so it will not be promoted. Live is unchanged. Open Deployments to see what waits now.',
              evidence.requestId);
        }
        report(elapsed, `Staged version starting beside live · ${evidence.reason} · settings sync ${evidence.sync}`);
        await sleep(poll);
        continue;
      }
    }

    const response = await ports.api.request('GET', statusPath, undefined, { timeoutMs: 30_000, soft: true });
    const requestId = requestIdOf(response);
    lastRequestId = requestId;
    if (response.status !== 200 || response.body === null) {
      statusUnavailable = true;
      switch (response.status) {
        case 401:
        case 403:
          return fail('Unauthorized', 'Unknown', `Could not check ${target} (HTTP ${response.status})`,
            'Opsbay accepted the request. Confirm the token is active and has apps:read or deploy:write to check rollout status.');
        case 404:
          return fail('NotFound', 'Unknown', `Opsbay could not find ${target} (HTTP 404)`,
            'Opsbay accepted the request. Check the app, environment and workspace before retrying.');
        case 400:
          return fail('Invalid', 'Unknown', 'Opsbay rejected the rollout status request (HTTP 400)',
            'Opsbay accepted the deployment request. Check the app and environment inputs used for the status check.');
        case 429:
          report(elapsed, `Opsbay is rate limiting status checks (HTTP 429) · retry in ${poll * 2}s`);
          await sleep(poll * 2);
          continue;
        default:
          report(elapsed, `Rollout status unavailable${response.status === 0 ? ' · connection or response timed out' : ` (HTTP ${response.status})`} · retry in ${poll}s`);
          await sleep(poll);
          continue;
      }
    }

    statusUnavailable = false;
    const data = dataOf(response);
    const health = typeof data.healthStatus === 'string' && healthStates.has(data.healthStatus) ? data.healthStatus : 'Unknown';
    const sync = typeof data.syncStatus === 'string' && syncStates.has(data.syncStatus) ? data.syncStatus : 'Unknown';
    const currentTag = typeof data.imageTag === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(data.imageTag) ? data.imageTag : 'unknown';
    const awaiting = typeof data.awaitingPromotion === 'boolean' ? data.awaitingPromotion : null;
    // Is MY tag reported? imageTags lists the live tags (old and new during a rollout) and, while a version
    // waits on the Staged address, the waiting tag last; older APIs omit it → equality.
    imageVerificationPending = false;
    const tagLive = Array.isArray(data.imageTags) && data.imageTags.length > 0 ? data.imageTags.includes(tag) : data.imageTag === tag;
    lastHealth = health; lastSync = sync; lastTag = currentTag;

    if (p.target === 'staged') {
      if (tagLive) seenLive = true;
      else if (seenLive) {
        return fail('Aborted', sync, `The staged version ${tag} is no longer reported for ${target}`,
          'A newer deploy replaced it, it was aborted, or it was promoted elsewhere. Open Deployments to see what waits now.');
      }
      if (!tagLive) {
        report(elapsed, `Setting up the staged version · settings sync ${sync} · live health ${health}`);
      } else if (awaiting !== true) {
        report(elapsed, `Staged version detected · starting beside live${awaiting === null ? ' · readiness unknown' : ''}`);
      }
      stagedReadySince = tagLive && awaiting === true ? (stagedReadySince >= 0 ? stagedReadySince : elapsed) : -1;
      if (stagedReadySince >= 0) {
        // Do not decide on a readiness that predates the sync of this commit.
        if (sync !== 'Synced' && elapsed - stagedReadySince < syncGrace) { await sleep(poll); continue; }
        const configurationFailure = await checkConfiguration(sync);
        if (configurationFailure) return configurationFailure;
        r.log(`Staged version ready for review — ${tag} waits for promotion. Live still serves the current release. (${elapsed}s)`);
        const address = publicAddress(p.stagedUrl ?? '');
        if (address) r.log(`Staged address  ${address}`);
        return finish('staged', 'Staged', sync, 0);
      }
      await sleep(poll);
      continue;
    }

    // An environment that sleeps when idle starts no instance on a deploy, so the requested tag never shows as
    // running. A tag can be reused: require Opsbay's proof for this exact deployment, not a previous
    // sleeping release with the same tag. Older responses without that ID keep the ordinary wait.
    if (p.target === 'live' && data.asleep === true && data.asleepImageTag === tag && sync === 'Synced'
      && isDeploymentId(p.deploymentId) && data.asleepDeploymentId === p.deploymentId) {
      // A poll cannot prove both a running image and an asleep release. Keep waiting instead of probing
      // the address or reporting either terminal outcome on contradictory evidence.
      if (tagLive) {
        report(elapsed, 'Opsbay reported both an asleep release and a running image · checking again');
        await sleep(poll);
        continue;
      }
      r.log(`Release applied · ${target} is asleep and starts ${tag} on the next request. (${elapsed}s)`);
      return finish('asleep', 'Asleep', sync, 0);
    }

    if (health === 'Healthy') degradedSince = -1;
    healthySince = health === 'Healthy' && tagLive ? (healthySince >= 0 ? healthySince : elapsed) : -1;
    if (!tagLive) {
      const progress = sync === 'Synced' ? `Settings synced · ${waitForImage.toLowerCase()}`
        : sync === 'OutOfSync' ? 'Waiting for deployment settings to sync'
        : `${waitForImage} · settings sync ${sync}`;
      report(elapsed, `${progress} · environment health ${health}`);
    } else if (health !== 'Healthy' || sync !== 'Synced') {
      report(elapsed, `${imageLabel} detected · rollout ${health} · settings sync ${sync}`);
    }

    if (tagLive) seenLive = true;
    else if (seenLive && health === 'Degraded') {
      return fail('Aborted', sync,
        `The previously observed image tag ${tag} is no longer reported and application health is Degraded (now: ${currentTag})`,
        'Check deployment history and the environment’s Health view for the cause.');
    }

    if (health === 'Healthy' && tagLive) {
      if (sync === 'Synced') {
        const verification = await p.verifyImage?.();
        if (verification?.state === 'pending') {
          imageVerificationPending = true;
          report(elapsed, `${imageLabel} reported healthy · waiting to verify the running digest`);
          await sleep(poll);
          continue;
        }
        if (verification?.state === 'superseded') {
          return fail('Aborted', sync, 'A newer deployment replaced this rollout',
            'Open Deployments to see the latest release before trying again.', verification.requestId);
        }
        if (verification?.state === 'failed') {
          return fail('Degraded', sync, 'Opsbay reports this deployment failed',
            'Open the environment’s Health view to check readiness and logs.', verification.requestId);
        }
        if (verification?.state === 'different-digest') {
          return fail('ImageNotVerified', sync, `The running image for ${target} does not match the requested digest`,
            'Check the image tag and digest recorded for this deployment in Opsbay.', verification.requestId);
        }
        report(elapsed, verification?.state === 'verified' ? `${imageLabel} running · digest verified · Healthy / Synced`
          : `${imageLabel} reported Healthy / Synced`);
        return { ...finish('true', 'Healthy', sync, 0), ...(verification?.state === 'verified' ? { imageVerified: true } : {}) };
      }
      if (elapsed - healthySince >= syncGrace) {
        const configurationFailure = await checkConfiguration(sync);
        if (configurationFailure) return configurationFailure;
        r.log(`Opsbay reports ${tag} Healthy in ${elapsed}s · sync still ${sync}. Check the environment in Opsbay.`);
        return finish('true', 'Healthy', sync, 0);
      }
    } else if (tagLive && (health === 'Degraded' || health === 'Missing')) {
      if (degradedSince < 0) degradedSince = elapsed;
      if (elapsed - degradedSince >= degradedGrace) {
        return fail(health, sync, `Application health ${health} on requested image tag ${tag} for ${degradedGrace}s · sync ${sync}`,
          health === 'Missing'
            ? 'Opsbay cannot find the workload. Check the environment in Deployments before retrying.'
            : 'Open the environment’s Health view to check readiness, health checks and application logs.');
      }
      if (degradedSince === elapsed) r.log(`  Allowing ${degradedGrace}s for the environment to recover.`);
    }
    await sleep(poll);
  }
}
