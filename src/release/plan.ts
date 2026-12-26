// .opsbay/release.yaml and the plan for one release: which apps to deploy, in which order, with which image.
//
//   project: shop
//   apps:
//     api: { path: apps/api }
//     web: { path: apps/web, needs: [api], connections: { API_URL: 'api:8080' } }
//
// The file is data only. Unknown fields, unsafe paths and dependency cycles stop the job before any request.
import { record } from '../core/api.ts';
import { ConfigError, parseYamlDocument, typeName } from '../core/config.ts';

export const DEFAULT_RELEASE_FILE = '.opsbay/release.yaml';
const MAX_APPS = 32;
const MAX_CONNECTIONS = 16;
const MAX_MANIFEST_BYTES = 65_536;

const APP_NAME = /^[a-z0-9](?:[a-z0-9-]{0,48}[a-z0-9])?$/;
const PROJECT_NAME = /^[a-z][a-z0-9-]{1,49}$/;
const IMAGE_TAG = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const IMAGE_DIGEST = /^sha256:[a-f0-9]{64}$/;
const VARIABLE = /^(?=.{5,64}$)[A-Z][A-Z0-9_]*_URL$/;
const CONNECTION = /^([a-z0-9-]{1,50}):([1-9][0-9]{0,4})$/;
const PATH_SEGMENT = /^[A-Za-z0-9._@+()-]+$/;
/** Set by Opsbay, the platform or a managed resource. The API refuses the same prefixes. */
const RESERVED_VARIABLE = /^(?:OPSBAY_|AWS_|KUBERNETES_|DATABASE_|REDIS_|POSTGRES_|S3_|OTEL_)/;

export interface Connection { target: string; port: number; variable: string }

export interface ReleaseApp {
  name: string;
  /** Directory relative to the checkout; '.' is the checkout itself. */
  path: string;
  needs: string[];
  /** '' uses the file under the app's path when present. */
  configFile: string;
  redirectsFile: string;
  connections: Connection[];
}

export interface ReleaseManifest { project: string; apps: Map<string, ReleaseApp>; expectedApps: string[] }

export interface PlanInput {
  apps: string;
  changedFiles: string;
  expectedApps: string;
  imageTag: string;
  imageTags: string;
  imageDigests: string;
  releaseFile: string;
}

export interface PlannedApp extends ReleaseApp {
  imageTag: string;
  imageDigest: string;
  /** The needs that are part of this release, deployed here or by another workflow. */
  dependsOn: string[];
}

export interface ReleasePlan {
  project: string;
  /** Every app in the whole release, sorted. */
  expected: string[];
  /** The apps this job deploys, dependencies first. */
  apps: PlannedApp[];
  /** Changed files outside every app path. */
  unmatchedFiles: number;
}

function onlyFields(value: Record<string, unknown>, owner: string, supported: readonly string[]): void {
  for (const name of Object.keys(value)) {
    if (!supported.includes(name)) throw new ConfigError(`Unknown setting in ${owner}: ${name}`, [`Available settings: ${supported.join(', ')}.`]);
  }
}

function names(value: unknown, owner: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new ConfigError(`${owner} must be a list of app names, not a ${typeName(value)}`);
  if (value.length > MAX_APPS) throw new ConfigError(`${owner} has more than ${MAX_APPS} apps`);
  const list = value.map((name: unknown) => {
    if (typeof name !== 'string' || !APP_NAME.test(name)) throw new ConfigError(`${owner} contains an invalid app name`);
    return name;
  });
  if (new Set(list).size !== list.length) throw new ConfigError(`${owner} names the same app twice`);
  return list;
}

/** A path inside the checkout, without a leading ./ or trailing slash. */
export function checkoutPath(value: unknown, owner: string): string {
  if (typeof value !== 'string' || value === '' || value.length > 200) throw new ConfigError(`${owner} must be a path in the repository`);
  const path = value.replace(/^(?:\.\/)+/, '').replace(/\/$/, '');
  if (path === '.' || (path === '' && value.startsWith('./'))) return '.';
  if (path.split('/').some((segment) => segment === '.' || segment === '..' || !PATH_SEGMENT.test(segment))) {
    throw new ConfigError(`${owner} must be a relative path inside the repository`, ['Use a path such as apps/web, without a leading slash or "..".']);
  }
  return path;
}

function connectionsOf(value: unknown, app: string): Connection[] {
  if (value === undefined) return [];
  const owner = `apps.${app}.connections`;
  if (!record(value)) throw new ConfigError(`${owner} must be a mapping such as API_URL: 'api:8080', not a ${typeName(value)}`);
  const entries = Object.entries(value);
  if (entries.length > MAX_CONNECTIONS) throw new ConfigError(`${owner} has more than ${MAX_CONNECTIONS} connections`);
  return entries.map(([variable, address]) => {
    if (!VARIABLE.test(variable)) throw new ConfigError(`${owner} contains an invalid variable name`, ['Use uppercase letters, digits and underscores ending in _URL, such as API_URL.']);
    if (RESERVED_VARIABLE.test(variable)) {
      throw new ConfigError(`${owner}.${variable} uses a reserved prefix`, ['Choose a name that does not start with OPSBAY_, AWS_, KUBERNETES_, DATABASE_, REDIS_, POSTGRES_, S3_ or OTEL_.']);
    }
    const match = typeof address === 'string' ? CONNECTION.exec(address) : null;
    const target = match?.[1] ?? '';
    const port = Number(match?.[2]);
    if (!APP_NAME.test(target) || !(port <= 65_535)) {
      throw new ConfigError(`${owner}.${variable} must be an app and its container port, such as 'api:8080'`);
    }
    if (target === app) throw new ConfigError(`${owner}.${variable} connects ${app} to itself`);
    return { target, port, variable };
  });
}

/** Dependencies first, otherwise in the given order. */
function ordered(list: readonly string[], needsOf: (name: string) => readonly string[]): string[] {
  const waiting = [...list];
  const done: string[] = [];
  while (waiting.length > 0) {
    const index = waiting.findIndex((name) => needsOf(name).every((need) => !waiting.includes(need)));
    if (index < 0) throw new ConfigError(`needs: forms a cycle between ${waiting.join(', ')}`, ['Remove one of the needs entries. A connection does not require one.']);
    done.push(...waiting.splice(index, 1));
  }
  return done;
}

export function parseReleaseManifest(text: string, source: string): ReleaseManifest {
  if (Buffer.byteLength(text) > MAX_MANIFEST_BYTES) throw new ConfigError(`${source} is larger than 64 KiB`);
  const doc = parseYamlDocument(text, source);
  if (!record(doc)) throw new ConfigError(`the file must be a mapping with project: and apps:, not a ${typeName(doc)}`);
  onlyFields(doc, 'the release file', ['project', 'apps', 'expected_apps']);
  if (typeof doc.project !== 'string' || !PROJECT_NAME.test(doc.project)) throw new ConfigError('project: must be the project name shown in Opsbay');
  if (!record(doc.apps)) throw new ConfigError(`apps: must be a mapping of app names, not a ${typeName(doc.apps)}`);
  const entries = Object.entries(doc.apps);
  if (entries.length === 0 || entries.length > MAX_APPS) throw new ConfigError(`apps: must have 1 to ${MAX_APPS} apps`);
  const apps = new Map<string, ReleaseApp>();
  for (const [name, value] of entries) {
    if (!APP_NAME.test(name)) throw new ConfigError('apps: contains an invalid app name', ['Use the app name shown in Opsbay: lowercase letters, digits and hyphens.']);
    const owner = `apps.${name}`;
    if (!record(value)) throw new ConfigError(`${owner} must be a mapping with a path, not a ${typeName(value)}`);
    onlyFields(value, owner, ['path', 'needs', 'config_file', 'redirects_file', 'connections']);
    const needs = names(value.needs, `${owner}.needs`);
    if (needs.includes(name)) throw new ConfigError(`${owner}.needs names the app itself`);
    apps.set(name, {
      name, needs,
      path: checkoutPath(value.path, `${owner}.path`),
      configFile: value.config_file === undefined ? '' : checkoutPath(value.config_file, `${owner}.config_file`),
      redirectsFile: value.redirects_file === undefined ? '' : checkoutPath(value.redirects_file, `${owner}.redirects_file`),
      connections: connectionsOf(value.connections, name),
    });
  }
  ordered([...apps.keys()], (name) => apps.get(name)?.needs ?? []);
  return { project: doc.project, apps, expectedApps: names(doc.expected_apps, 'expected_apps') };
}

/** Names separated by commas, spaces or lines, or a JSON array as produced by change-detection steps. */
export function nameList(text: string, input: string): string[] {
  const trimmed = text.trim();
  if (trimmed === '') return [];
  let list: unknown[];
  if (trimmed.startsWith('[')) {
    let parsed: unknown;
    try { parsed = JSON.parse(trimmed); } catch { parsed = null; }
    if (!Array.isArray(parsed)) throw new ConfigError(`${input} is not a valid JSON array`);
    list = parsed;
  } else list = trimmed.split(/[\s,]+/).filter((name) => name !== '');
  return names([...new Set(list)], input);
}

/** `app=value` per line. */
function valuesByApp(text: string, input: string, valid: RegExp, known: ReadonlySet<string>): Map<string, string> {
  const result = new Map<string, string>();
  for (const line of text.split(/\r?\n/).map((part) => part.trim())) {
    if (line === '') continue;
    const at = line.indexOf('=');
    const name = line.slice(0, at).trim();
    const value = line.slice(at + 1).trim();
    if (at < 1 || !APP_NAME.test(name) || !valid.test(value)) throw new ConfigError(`${input} has an invalid entry`, [`Write one app=value entry per line in ${input}.`]);
    if (!known.has(name)) throw new ConfigError(`${input} names ${name}, which is not in the release file`);
    if (result.has(name)) throw new ConfigError(`${input} names ${name} twice`);
    result.set(name, value);
  }
  return result;
}

const under = (file: string, path: string): boolean => path === '.' || file === path || file.startsWith(`${path}/`);

function selection(manifest: ReleaseManifest, input: PlanInput): { selected: Set<string>; unmatchedFiles: number } {
  if (input.apps.trim() === '' && input.changedFiles.trim() === '') {
    throw new ConfigError('Choose the apps to release', ["Set apps to a list of names, or '*' for every app in the release file. You can also pass changed_files."]);
  }
  const selected = new Set(input.apps.trim() === '*' ? manifest.apps.keys() : nameList(input.apps, 'apps'));
  for (const name of selected) {
    if (!manifest.apps.has(name)) throw new ConfigError(`apps names ${name}, which is not in the release file`, ['List apps deployed by other repositories in expected_apps.']);
  }
  let unmatchedFiles = 0;
  // Git quotes names with special characters; the opening quote is not part of the path.
  const files = input.changedFiles.split(/\r?\n/).map((line) => line.trim().replace(/^"/, '').replace(/^\.\//, '')).filter((line) => line !== '');
  for (const file of files) {
    let matched = file === input.releaseFile;
    if (matched) for (const name of manifest.apps.keys()) selected.add(name);
    for (const app of manifest.apps.values()) {
      if (under(file, app.path) || file === app.configFile || file === app.redirectsFile) {
        selected.add(app.name);
        matched = true;
      }
    }
    if (!matched) unmatchedFiles++;
  }
  return { selected, unmatchedFiles };
}

export function planRelease(manifest: ReleaseManifest, input: PlanInput): ReleasePlan {
  const { selected, unmatchedFiles } = selection(manifest, input);
  const local = new Set(manifest.apps.keys());
  const stated = nameList(input.expectedApps, 'expected_apps');
  const complete = stated.length > 0 ? stated : manifest.expectedApps;
  const expected = new Set(complete.length > 0 ? complete : selected);
  const known = new Set([...local, ...manifest.expectedApps, ...stated]);
  const tags = valuesByApp(input.imageTags, 'image_tags', IMAGE_TAG, local);
  const digests = valuesByApp(input.imageDigests, 'image_digests', IMAGE_DIGEST, local);
  if (input.imageTag !== '' && !IMAGE_TAG.test(input.imageTag)) throw new ConfigError('image_tag is not a valid image tag');

  const planned = new Map<string, PlannedApp>();
  for (const app of manifest.apps.values()) {
    if (!selected.has(app.name)) continue;
    if (!expected.has(app.name)) throw new ConfigError(`expected_apps does not include ${app.name}`, ['List every app in the release, including the ones this workflow deploys.']);
    const unknown = app.needs.find((need) => !known.has(need));
    if (unknown) throw new ConfigError(`apps.${app.name}.needs names ${unknown}, which is not in the release file or expected_apps`);
    const imageTag = tags.get(app.name) ?? input.imageTag;
    if (imageTag === '') throw new ConfigError(`No image tag for ${app.name}`, ['Set image_tag for all apps, or add the app to image_tags.']);
    planned.set(app.name, { ...app, imageTag, imageDigest: digests.get(app.name) ?? '', dependsOn: app.needs.filter((need) => expected.has(need)) });
  }
  const order = ordered([...planned.keys()], (name) => planned.get(name)?.dependsOn ?? []);
  return { project: manifest.project, expected: [...expected].sort(), apps: order.map((name) => planned.get(name)!), unmatchedFiles };
}
