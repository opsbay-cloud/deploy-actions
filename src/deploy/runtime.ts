import { dataOf, record, requestIdOf, token, type ApiClient } from '../core/api.ts';

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const DIGEST = /^sha256:[a-f0-9]{64}$/;
const TAG = /^[\w][\w.-]{0,127}$/;
const readOptions = { timeoutMs: 8000, soft: true };

export async function deployedEnvironment(api: ApiClient, app: string, environment: string) {
  const query = new URLSearchParams({ search: app, pageSize: '100' });
  const response = await api.request('GET', `/api/v1/apps?${query}`, undefined, readOptions);
  const body = response.body;
  if (response.status !== 200 || !record(body) || !Array.isArray(body.data)) return;
  const entry = body.data.find((item): item is Record<string, unknown> => record(item) && item.name === app);
  if (!entry || !Array.isArray(entry.environments)) return;
  const env = entry.environments.find((item): item is Record<string, unknown> => record(item) && item.name === environment);
  if (!env) return;
  return {
    appId: token(entry.id),
    deploymentId: token(env.currentDeploymentId),
    imageTag: token(env.currentImageTag),
    imageName: token(env.imageRepository || entry.imageRepository).split('/').at(-1) || app,
    networkAccess: env.networkAccess,
  };
}

export function hasRuntimeTarget(appId: unknown, id: string, digest: string) {
  return typeof appId === 'string' && UUID.test(appId) && UUID.test(id) && DIGEST.test(digest);
}

type RuntimeImage = ({ state: 'running'; digest: string } | { state: 'pending' | 'failed' | 'superseded' | 'unavailable' }) & { requestId?: string };

export async function runtimeImage(api: ApiClient, app: string, environment: string, appId: unknown, deploymentId: string): Promise<RuntimeImage> {
  if (typeof appId !== 'string' || !UUID.test(appId) || !UUID.test(deploymentId)) return { state: 'unavailable' };
  const query = new URLSearchParams({ app, environment, deploymentId });
  const response = await api.request('GET', `/api/v1/deploy/status?${query}`, undefined, readOptions);
  const evidence = dataOf(response).runtimeEvidence;
  if (response.status !== 200 || !record(evidence) || evidence.version !== 1 ||
      evidence.appId !== appId || evidence.deploymentId !== deploymentId || evidence.environment !== environment) return { state: 'unavailable' };
  if (evidence.phase === 'failed' || evidence.phase === 'superseded') return { state: evidence.phase, requestId: requestIdOf(response) };
  if (evidence.phase === 'pending' || (evidence.phase === 'unknown' && evidence.reasonCode !== 'PROVENANCE_UNAVAILABLE')) {
    return { state: 'pending' };
  }
  if (evidence.phase !== 'running' || !record(evidence.expected) || !record(evidence.observed)) return { state: 'unavailable' };
  const observed = evidence.observed.imageDigest;
  return typeof observed === 'string' && DIGEST.test(observed) && evidence.expected.imageDigest === observed &&
    typeof evidence.observed.readyPods === 'number' && evidence.observed.readyPods > 0
    ? { state: 'running', digest: observed, requestId: requestIdOf(response) } : { state: 'unavailable' };
}

export function imageLabel(name: string, tag: string): string {
  return TAG.test(tag) && tag !== 'unknown' ? `${name}:${tag}` : '';
}
