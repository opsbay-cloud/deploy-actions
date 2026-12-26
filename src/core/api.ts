// Opsbay API transport and response semantics shared by the actions.
//
// The token travels only in the Authorization header to `origin`. Response bodies are bounded,
// redirects are never followed, and diagnostic fields are filtered before going to the log.
import { setTimeout as delay } from 'node:timers/promises';
import type { Reporter } from './output.ts';
import { describePlanLimits } from './plan-quota.ts';
import { VERSION } from './version.ts';

export type ActionName = 'deploy' | 'pr' | 'promote' | 'registry-login' | 'release' | 'runtime-secrets';

/** `status` 0 means the request never produced a response; `body` is null when it was not JSON. */
export interface ApiResponse { status: number; body: unknown; raw: string; requestId?: string }

export interface RequestOptions {
  /** Per-request deadline (default 180 s). */
  timeoutMs?: number;
  /** soft: return a response with status 0 / body null instead of failing the step. */
  soft?: boolean;
}

export interface ApiClient {
  readonly origin: string;
  request(method: 'GET' | 'POST', path: string, body?: unknown, options?: RequestOptions): Promise<ApiResponse>;
}

export interface ApiClientOptions {
  origin: string;
  token: string;
  action: ActionName;
  reporter: Reporter;
  fetcher: typeof fetch;
  falseOutputs: readonly string[];
  sleep?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
}

const MAX_RESPONSE_BYTES = 1_048_576;
const LEGACY_AUTH_POST_PATHS = new Set(['/api/v1/deploy/submit', '/api/v1/pr', '/api/v1/registry/push-token']);
const LEGACY_AUTH_BUSY_CODE = 'LEGACY_KEY_VERIFICATION_BUSY';

function legacyAuthRetryDelay(response: Response, payload: unknown): number | null {
  // #495 emits this exact error exclusively before the mutation handler. Generic
  // 429s, after-handler refusals and missing/ambiguous responses do not imply that.
  if (response.status !== 429 || !record(payload) || !record(payload.error) || payload.error.code !== LEGACY_AUTH_BUSY_CODE) return null;
  const value = response.headers.get('Retry-After') ?? '';
  // The API sends delay-seconds (currently 1). Refuse a server delay beyond our
  // small budget rather than sending the request earlier than instructed.
  if (!/^[0-9]{1,3}$/.test(value)) return null;
  const seconds = Number(value);
  return seconds >= 1 && seconds <= 5 ? seconds * 1000 : null;
}

export function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** A string from the API, or '' for anything else (null, missing, objects). */
export function str(value: unknown): string {
  return typeof value === 'string' ? value : typeof value === 'number' || typeof value === 'boolean' ? String(value) : '';
}

/** An identifier from the API (tag, digest, sha, namespace, health) reduced to a safe charset for logs. */
export function token(value: unknown): string {
  return str(value).replace(/[^A-Za-z0-9._:/@+=-]/g, '');
}

/** `body.data` as an object, or {} when absent. */
export function dataOf(response: ApiResponse): Record<string, unknown> {
  return record(response.body) && record(response.body.data) ? response.body.data : {};
}

async function readBounded(response: Response): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.byteLength;
      if (length > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new Error('response body exceeds 1 MiB');
      }
      chunks.push(part.value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8');
}

function describeTransportError(error: unknown, origin: string, timeoutMs: number): { title: string; why: string } {
  const err = error as { name?: string; code?: string; cause?: { code?: string } };
  const code = err.cause?.code ?? err.code ?? err.name ?? 'error';
  let why = 'Unexpected HTTP client error.';
  if (err.name === 'TimeoutError' || code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'UND_ERR_HEADERS_TIMEOUT') {
    why = `Timeout: no response within ${Math.round(timeoutMs / 1000)}s — the request may still be processing; check the Opsbay portal.`;
  } else if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    why = `Could not resolve ${origin} (DNS).`;
  } else if (code === 'ECONNREFUSED') {
    why = `Connection refused: ${origin} is unreachable.`;
  } else if (/^(ERR_TLS|CERT_|UNABLE_TO_|SELF_SIGNED|DEPTH_ZERO|ERR_SSL|ERR_OSSL)/.test(code)) {
    why = `TLS error talking to ${origin}.`;
  }
  return { title: `API request failed (${code})`, why };
}

export function createApiClient(o: ApiClientOptions): ApiClient {
  return {
    origin: o.origin,
    async request(method, path, body, options = {}) {
      const timeoutMs = options.timeoutMs ?? 180_000;
      const url = `${o.origin}${path}`;
      const headers: Record<string, string> = {
        Authorization: `Bearer ${o.token}`,
        Accept: 'application/json',
        'X-Platform-Action': `${o.action}/${VERSION}`,
      };
      // Share one deadline across the first attempt, any delay, and the single retry.
      const signal = AbortSignal.timeout(timeoutMs);
      const init: RequestInit = { method, headers, redirect: 'manual', signal };
      if (body !== undefined) {
        headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(body);
      }
      let canRetry = method === 'POST' && LEGACY_AUTH_POST_PATHS.has(path);
      for (;;) {
        let response: Response;
        let raw: string;
        let requestId = '';
        try {
          response = await o.fetcher(url, init);
          requestId = supportRequestId(response.headers.get('X-Request-Id') ?? '');
          raw = await readBounded(response);
        } catch (error) {
          if (options.soft) return { status: 0, body: null, raw: '', ...(requestId ? { requestId } : {}) };
          const { title, why } = describeTransportError(error, o.origin, timeoutMs);
          const hint = method === 'POST'
            ? `${why} Opsbay did not confirm the request. Check its status in Opsbay before resubmitting.`
            : why;
          return o.reporter.fail(title, [hint, supportIdLine(requestId)], o.falseOutputs, { hint, requestId, unconfirmed: method === 'POST' });
        }
        const result = { status: response.status, raw, ...(requestId ? { requestId } : {}) };
        let payload: unknown;
        try {
          payload = raw.trim() === '' ? {} : JSON.parse(raw) as unknown;
        } catch {
          if (options.soft) return { ...result, body: null };
          const hint = method === 'POST'
            ? 'Opsbay did not confirm the request. Check its status in Opsbay before resubmitting.'
            : 'Check that the API address points to Opsbay. Contact Opsbay support if the problem persists.';
          return o.reporter.fail(`API returned HTTP ${response.status} with a non-JSON body`,
            [hint, supportIdLine(requestId)], o.falseOutputs, { hint, requestId, unconfirmed: method === 'POST' });
        }
        const pauseMs = canRetry ? legacyAuthRetryDelay(response, payload) : null;
        if (pauseMs !== null && !signal.aborted) {
          canRetry = false;
          o.reporter.log(`Opsbay is busy verifying workflow credentials. Retrying in ${pauseMs / 1000}s.`);
          try {
            if (o.sleep) await o.sleep(pauseMs, signal);
            else await delay(pauseMs, undefined, { signal });
          } catch {
            // No second dispatch occurred. Report the confirmed first refusal.
            return { ...result, body: payload };
          }
          if (!signal.aborted) continue;
        }
        if (method === 'POST' && response.ok && requestId) o.reporter.log(supportIdLine(requestId));
        return { ...result, body: payload };
      }
    },
  };
}

export interface ApiError {
  code: string;
  message: string;
  details: string;
  requestId: string;
  quota?: { resource: string; used: number; limit: number };
  planLimits?: string[];
  fit?: string;
  /** A namespace total or the instance count was exceeded, not only a per-instance maximum. */
  totalExceeded?: boolean;
  feature?: string;
  repositoryUnverified?: true;
  /** The PR's repository could not be checked because GitHub did not answer; nothing was changed. */
  repositoryCheckUnavailable?: true;
  invalidStartupGrace?: true;
  invalidSettings?: string[];
}

const validationFields = new Map([
  ['app', 'app'], ['environment', 'environment'], ['image', 'image'], ['image_tag', 'image_tag'], ['image_digest', 'image_digest'],
  ['config.containerPort', 'container_port'], ['config.healthCheckPath', 'health_check_path'],
  ['config.replicas', 'replicas'], ['config.resources', 'resources'], ['config.env', 'env'],
  ['config.autoscaling', 'autoscaling'], ['redirects', 'redirects'], ['http', 'http'],
]);

/**
 * The `{error:{code,message,details,requestId}}` envelope, the API's own 429 shape
 * `{error:"Too Many Requests", message}`, or a `{data:{message}}` failure body.
 */
export function readApiError(body: unknown): ApiError {
  const empty: ApiError = { code: '', message: '', details: '', requestId: '' };
  if (!record(body)) return empty;
  const error = body.error;
  if (record(error)) {
    const details = Array.isArray(error.details)
      ? error.details.map((item) => (record(item) ? str(item.message) : '')).filter((m) => m !== '').join('; ')
      : '';
    const decoded: ApiError = { code: str(error.code), message: str(error.message) || str(body.message), details, requestId: str(error.requestId) };
    const metadata = error.details;
    if (decoded.code === 'FORBIDDEN' && record(metadata) && metadata.reason === 'PR_REPOSITORY_UNVERIFIED') decoded.repositoryUnverified = true;
    if (decoded.code === 'GITHUB_API_ERROR' && record(metadata) && metadata.reason === 'PR_REPOSITORY_CHECK_UNAVAILABLE') decoded.repositoryCheckUnavailable = true;
    if (record(metadata) && decoded.code === 'QUOTA_EXCEEDED'
      && typeof metadata.used === 'number' && metadata.used >= 0 && Number.isSafeInteger(metadata.used)
      && typeof metadata.limit === 'number' && metadata.limit >= 0 && Number.isSafeInteger(metadata.limit)) {
      decoded.quota = { resource: str(metadata.resource), used: metadata.used, limit: metadata.limit };
    }
    if (record(metadata) && decoded.code === 'PLAN_LIMIT_EXCEEDED') {
      const { reasons, fit, total } = describePlanLimits(metadata);
      decoded.planLimits = reasons;
      decoded.fit = fit;
      decoded.totalExceeded = total;
    }
    if (record(metadata) && decoded.code === 'TIER_NOT_SUPPORTED') decoded.feature = str(metadata.feature);
    if (Array.isArray(metadata) && decoded.code === 'VALIDATION_ERROR') {
      const fields = metadata.flatMap(issue => record(issue) && typeof issue.field === 'string' ? [issue.field] : []);
      if (fields.includes('config.startupGracePeriod')) decoded.invalidStartupGrace = true;
      const settings = fields.flatMap(field => {
        const rootField = field.split('.').slice(0, field.startsWith('config.') ? 2 : 1).join('.');
        const name = validationFields.get(rootField);
        return name ? [name] : [];
      });
      if (settings.length) decoded.invalidSettings = [...new Set(settings)].slice(0, 4);
    }
    return decoded;
  }
  const data = record(body.data) ? body.data : {};
  return { ...empty, message: typeof error === 'string' ? error : str(data.message) || str(body.message) };
}

export interface HintContext {
  app?: string;
  environment?: string;
  imageTag?: string;
  configFile?: string;
  redirectCount?: number;
  redirectSource?: string;
  /** The request asked for the Staged strategy (strategy: staged). */
  staged?: boolean;
  /** Advice for an HTTP status that means something specific on this endpoint; known error codes still win. */
  statusHints?: Readonly<Record<number, string>>;
}

const scalingErrors = new Map<string, { reason: string; hint: string }>([
  ['SCALING_DEPLOY_IN_PROGRESS', {
    reason: 'Another deployment is applying autoscaling settings to this environment',
    hint: 'Wait for it to finish, then retry.',
  }],
  ['SCALING_CONFIG_CHANGED', {
    reason: 'Autoscaling settings changed during deployment',
    hint: 'Open Settings → Scaling for this environment. Compare the latest settings with your workflow, then retry with the intended values.',
  }],
  ['SCALING_CONFIG_UNAVAILABLE', {
    reason: 'Opsbay could not confirm the saved autoscaling settings',
    hint: 'Check Deployments and Settings → Scaling before retrying. If the requested deployment is absent and the saved settings look correct, retry in a few minutes.',
  }],
  ['SCALING_ROLLOUT_UNAVAILABLE', {
    reason: 'Opsbay could not apply autoscaling to this workload',
    hint: 'Check the environment’s Health and Settings → Scaling. If the workload or its startup and shutdown settings need attention, contact Opsbay support with the request ID if shown.',
  }],
  ['SCALING_WRITE_FAILED', {
    reason: 'Opsbay could not confirm the autoscaling update',
    hint: 'Check Deployments for this image and review the settings under Settings → Scaling. If the deployment or settings are unclear, contact Opsbay support before retrying.',
  }],
]);

/** One hint table: error code first, then HTTP status. '' when nothing applies. */
export function hintFor(error: ApiError, status: number, ctx: HintContext): string {
  const scaling = scalingErrors.get(error.code);
  if (scaling) return scaling.hint;
  const env = ctx.environment ?? '';
  const tag = ctx.imageTag || '?';
  switch (error.code) {
    case 'QUOTA_EXCEEDED': {
      const labels: ReadonlyMap<string, string> = new Map([['apps', 'App quota'], ['environments_per_app', 'Environment quota']]);
      const label = labels.get(error.quota?.resource ?? '') ?? 'Workspace quota';
      const usage = error.quota && error.quota.used <= error.quota.limit && labels.has(error.quota.resource)
        ? ` (${error.quota.used} of ${error.quota.limit} used)` : '';
      return `${label} reached${usage}. Ask a workspace admin to open Quotas in Opsbay and request an increase.`;
    }
    case 'AISCALE_MANAGED':
      return 'AIScale manages CPU and memory for this environment. Keep the managed values, or open Settings → Scaling and choose Fixed and save before editing them. Saving Fixed also disables autoscaling.';
    case 'FORBIDDEN':
      if (error.repositoryUnverified || (error.message.startsWith('The pull request ') && error.message.includes('does not belong to this workspace'))) {
        return 'Opsbay could not verify this repository for the workspace. Check that the Opsbay GitHub App installation connected to this workspace has access to this repository on its owning account. Contact Opsbay support if the connection looks correct.';
      }
      break;
    case 'GITHUB_API_ERROR':
      if (error.repositoryCheckUnavailable) return 'Opsbay could not reach GitHub to verify this repository. Nothing was changed. Re-run the job in a few minutes.';
      break;
    case LEGACY_AUTH_BUSY_CODE:
      if (status === 429) return 'Opsbay could not verify the workflow credential yet. Retry shortly, or use an active Opsbay API token from Workspace settings → API tokens.';
      break;
    case 'TIER_NOT_SUPPORTED':
      if (error.feature === 'pr-ephemeral') return 'Direct PR environments require Dedicated. In this workspace, open Settings → Source & build → Suggestions and choose Suggest a workflow for my CI.';
      if (error.feature === 'scaling-trigger') return 'This autoscaling trigger is unavailable on your plan. For a shared workspace, choose a CPU or cron trigger in the environment’s autoscaling settings.';
      return 'Check your workspace plan. Direct PR environments, per-environment HTTP settings, deploy-time redirects and VPN-only routing require a Dedicated workspace. Check the scaling trigger against your plan if the request changes autoscaling.';
    case 'APPROVAL_IMAGE_DIGEST_UNAVAILABLE':
      return 'Opsbay could not verify the image digest for approval. Check that the image was pushed and its tag is available, then retry.';
    case 'DEPLOY_IN_PROGRESS':
      return 'A deployment for this image and environment is already in progress. Wait for it to finish before retrying.';
    case 'STAGED_VERSION_MISMATCH':
      return `The requested tag (${tag}) does not match the waiting Staged version. Nothing was promoted. Check the waiting image tag in Deployments before confirming a promotion.`;
    case 'IMAGE_DIGEST_MISMATCH':
      return `The tag '${tag}' points to a different image than the supplied digest. Use a fresh tag and pass the digest returned by the build that pushed it.`;
    case 'NO_STAGED_VERSION':
      return 'No version waits on the Staged address. Wait until Deploy reports promotion-required (deploy with strategy: staged sets a version up beside live), then promote.';
    case 'STAGED_IMAGE_UNAVAILABLE':
      return 'The waiting version’s image is no longer in the registry, so it cannot be promoted. Nothing was promoted; live is unchanged. Deploy the version again, then promote it.';
    case 'STAGED_SOURCE_UNREADABLE':
      return 'Opsbay could not read the live version as the base of the staged version. Nothing was changed. Retry the deployment in a few minutes; if it persists, contact Opsbay support with the request ID, if shown.';
    case 'REGISTRY_UNAVAILABLE':
      return `The image registry could not be reached to verify the image — nothing was changed; live traffic is unchanged. This is temporary: re-run the job in a few minutes.`;
    case 'ROLLBACK_TARGET_UNAVAILABLE':
      return `The rollback target is no longer available — it is outside ${env || 'this environment'}'s rollback horizon (only its most recent image deployments are eligible) or its image digest is gone from the registry. Nothing was deployed. Pick a newer deployment from the environment's history in Opsbay, or deploy that build again by tag.`;
    case 'SCALING_CONTROL_CONFLICT':
      return 'Open Scaling in Opsbay and check whether autoscaling is enabled. Match that setting or omit enabled from your configuration before retrying.';
    case 'SCALE_TO_ZERO_CONFLICT':
      return 'HTTP scale to zero controls the instance count. To keep it on, omit fixed replicas and disable trigger-based autoscaling. To set replicas or use scaling triggers, turn off scale to zero in Settings → Scaling first.';
    case 'PLAN_LIMIT_EXCEEDED':
      if (error.planLimits?.length) {
        const advice = error.totalExceeded && (ctx.staged || /staged version/i.test(error.message))
          ? 'Allow capacity for the live rollout and one Staged instance. Review Scaling and Quotas in Opsbay.'
          : 'Review Scaling and Quotas in Opsbay before retrying.';
        return [...error.planLimits.slice(1), error.fit, advice].filter(Boolean).join(' ');
      }
      // A staged version is one more instance of live's size started beside live's running instances.
      if (ctx.staged || /staged version/i.test(error.message)) {
        return `A staged version is one more instance of live’s size beside live’s running instances, and that does not fit your plan’s quota${env ? ` for ${env}` : ''}. Nothing was changed. Lower live’s instances or its CPU and memory, deploy with strategy: direct, or move to a larger plan.`;
      }
      return 'The requested instances or resources exceed the limits for this environment. Check Scaling and Quotas in Opsbay.';
    case 'SIZING_UNKNOWN':
      return `Opsbay could not determine the size of ${env || 'the environment'} from its saved configuration, so it could not check it against your plan’s quota. Nothing was changed. Review the instances, CPU and memory settings in Opsbay, then retry; if it persists, contact Opsbay support with the request ID.`;
    case 'STAGED_RECORD_FAILED':
      return 'Opsbay could not record the staged version and took it out again. Live is unchanged. It is safe to retry the deploy; a new staged version replaces any version left beside live.';
    case 'STAGED_NAME_TOO_LONG':
      return 'The workspace, app and environment names together are too long for the Staged strategy’s name. Use a shorter app or environment name, or deploy with strategy: direct.';
    case 'VOLUME_CONFLICT':
      return 'This environment has a volume, which one instance mounts at a time. A volume cannot be used with the Staged strategy: deploy with strategy: direct or remove the volume. Keep replicas at 1 and autoscaling off.';
    case 'PRIVATE_SERVICE_CONFLICT':
      return 'This environment is a private service: it stays internal-only and runs one fixed set of instances. Switch autoscaling off and keep the environment private, or switch the private service off in Opsbay first.';
    case 'HTTPROUTE_FILTER_LIMIT':
      return `Too many HTTP filters for one route${ctx.redirectCount ? ` (${ctx.redirectCount} redirects${ctx.redirectSource ? ` in ${ctx.redirectSource}` : ''})` : ''}: check the redirects, HTTP settings and access protection on the affected route. Deploy-time redirects apply to live addresses.`;
    case 'ENVIRONMENT_CHANGED':
      return 'The environment changed while the request was running. Review its current settings in Opsbay before trying again.';
    case 'ENVIRONMENT_REGISTRATION_FAILED':
      return 'Opsbay could not confirm environment registration. Check the environment in Opsbay before resubmitting.';
    case 'INVALID_SCALING_PLAN':
      return 'Set autoscaling.max_replicas to at least autoscaling.min_replicas.';
    case 'REDIRECT_CHUNK_LIMIT':
      return `Too many redirects (${ctx.redirectCount ?? '?'} entries${ctx.redirectSource ? ` in ${ctx.redirectSource}` : ''}): reduce the redirect list.`;
    default:
      break;
  }
  const statusHint = ctx.statusHints?.[status];
  if (statusHint) return statusHint;
  if (status === 400) {
    if (error.invalidStartupGrace) return 'Set startup_grace_seconds to a whole number from 10 to 900. Use 300 for the default duration.';
    if (error.invalidSettings?.length) return `Check these settings in the workflow or app configuration: ${error.invalidSettings.join(', ')}.`;
    return error.message.startsWith('Image tag ') && error.message.includes(' does not exist in ')
      ? `Image tag not found in the registry: '${tag}' is not in the Opsbay registry — the build/push step failed or is unfinished, the image name differs from the app (set 'image'), or the pushed tag is not the deployed tag.`
      : `Invalid request — check the action inputs${ctx.configFile ? ` and ${ctx.configFile}` : ''}.`;
  }
  if (status === 401) return 'Check the secret passed as token. Use an active Opsbay API token from Workspace settings → API tokens.';
  if (status === 403) return `Check that the token has deploy:write and belongs to the workspace that owns ${ctx.app || 'the app'}. Verify the app input; it defaults to the repository name.`;
  if (status === 404) return 'Not found — check the app name (defaults to the repository name) and the environment.';
  if (status === 408) return 'The API timed out handling the request; it may still complete — check the portal before retrying.';
  if (status === 409) return 'Open Deployments in Opsbay. Wait for the active rollout or resolve the version that waits on the Staged address, then retry.';
  if (status === 429) return 'Rate limited — retry shortly (re-run the job in a minute).';
  if (status >= 500) return 'Opsbay could not confirm the result. Check Deployments before resubmitting. If the result is unclear, contact Opsbay support with the request ID.';
  return '';
}

const CUSTOMER_ERROR_CODES = new Set(['APPROVAL_IMAGE_DIGEST_UNAVAILABLE', 'DEPLOY_IN_PROGRESS', 'STAGED_VERSION_MISMATCH', 'NO_STAGED_VERSION', 'STAGED_IMAGE_UNAVAILABLE', 'IMAGE_DIGEST_MISMATCH', 'TIER_NOT_SUPPORTED', 'SCALING_CONTROL_CONFLICT', 'SCALE_TO_ZERO_CONFLICT', 'QUOTA_EXCEEDED',
  'AISCALE_MANAGED', 'INVALID_SCALING_PLAN', 'PLAN_LIMIT_EXCEEDED', 'SIZING_UNKNOWN', 'STAGED_RECORD_FAILED', 'STAGED_NAME_TOO_LONG', 'VOLUME_CONFLICT', 'PRIVATE_SERVICE_CONFLICT',
  'HTTPROUTE_FILTER_LIMIT', ...scalingErrors.keys()]);

/** 5xx refusals whose outcome is known: nothing was left half-done, so the result is not "unconfirmed". */
const CONFIRMED_SERVER_ERRORS = new Set(['REGISTRY_UNAVAILABLE', 'STAGED_RECORD_FAILED']);

export function supportRequestId(value: string): string {
  return /^[A-Za-z0-9_-]{1,128}$/.test(value) ? value : '';
}

export function requestIdOf(response: ApiResponse): string {
  return supportRequestId(response.requestId ?? '') || supportRequestId(readApiError(response.body).requestId);
}

export function supportIdLine(requestId: string): string {
  return requestId ? `Support request ID: ${requestId}` : '';
}

/** Keep private upstream messages and diagnostic details out of customer workflow logs. */
export function failWithApiError(r: Reporter, title: string, response: ApiResponse, ctx: HintContext, extra: readonly string[], falseOutputs: readonly string[]): never {
  const error = readApiError(response.body);
  const requestId = requestIdOf(response);
  const hint = hintFor(error, response.status, ctx);
  const reason = error.code === 'QUOTA_EXCEEDED' ? 'Workspace quota reached'
    : error.code === 'AISCALE_MANAGED' ? 'CPU and memory are managed by AIScale'
    : error.planLimits?.length ? error.planLimits[0]
    : error.code === 'TIER_NOT_SUPPORTED' && error.feature === 'scaling-trigger' ? 'Autoscaling trigger unavailable on this plan'
    : error.invalidStartupGrace ? 'Invalid startup_grace_seconds'
    : scalingErrors.get(error.code)?.reason ?? title;
  return r.fail(`${reason} (HTTP ${response.status})`, [
    CUSTOMER_ERROR_CODES.has(error.code) ? `Code: ${error.code}` : '',
    hint,
    ...extra,
    supportIdLine(requestId),
  ], falseOutputs, {
    hint, requestId,
    unconfirmed: response.status === 408 || (response.status >= 500 && !CONFIRMED_SERVER_ERRORS.has(error.code) && !error.repositoryCheckUnavailable),
  });
}

/** CI source metadata the portal links to from the deployment history. */
export function withSource(body: Record<string, unknown>, env: NodeJS.ProcessEnv): Record<string, unknown> {
  const server = env.GITHUB_SERVER_URL || 'https://github.com';
  const repo = env.GITHUB_REPOSITORY ?? '';
  const run = env.GITHUB_RUN_ID ?? '';
  const out = { ...body };
  if (repo) out.repo_url = `${server}/${repo}`;
  if (repo && run) out.workflow_run_url = `${server}/${repo}/actions/runs/${run}`;
  if (env.GITHUB_REF_NAME) out.source_ref = env.GITHUB_REF_NAME;
  if (env.GITHUB_ACTOR) out.triggered_by = env.GITHUB_ACTOR;
  return out;
}

/** 202 `{approvalRequired: true}`: held for approval, not failed. */
export function heldForApproval(response: ApiResponse): { approvalId: string; message: string } | null {
  if (response.status !== 202 || !record(response.body) || response.body.approvalRequired !== true) return null;
  return { approvalId: token(response.body.approvalId), message: str(response.body.message) };
}

/**
 * `data.note` from a success response. A note carrying "WARNING:" means the request went ahead but
 * something Opsbay should have verified was not; that is a warning annotation, not just a log line.
 */
export function reportNote(r: Reporter, note: string, context: string): void {
  if (note === '') return;
  if (note.includes('WARNING:')) r.annotate('warning', `${context}: Opsbay reported a warning. Check the deployment in the portal.`);
}
