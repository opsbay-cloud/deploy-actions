// .opsbay/config.yaml: one YAML document with `environments: <name>: {…}`.
//
// Resolution for an environment: its own mapping, merged over the mapping it `inherits`, with the
// `env` lists of global, parent and environment merged by name (later wins). Anything with an
// unexpected shape is an error that stops the deploy before a request is sent.
import { LineCounter, parseAllDocuments } from 'yaml';
import { record } from './api.ts';

export const DEFAULT_CONFIG_FILE = '.opsbay/config.yaml';
export const SHAPE_HINT = 'Expected: environments: <name>: {replicas, resources, env: [{name, value}], inherits} — see docs/configuration.md.';

export class ConfigError extends Error {
  readonly hintLines: readonly string[];
  constructor(message: string, hintLines: readonly string[] = []) {
    super(message);
    this.name = 'ConfigError';
    this.hintLines = hintLines;
  }
}

/** Catch misplaced settings before the API can discard an unknown field. */
export function checkSettings(config: Record<string, unknown>, scope: string, supported: readonly string[]): void {
  for (const name of Object.keys(config)) {
    if (!supported.includes(name)) throw new ConfigError(`Unknown setting in environments.${scope}: ${name}`, [
      name === 'secrets' ? 'Supply secret values through Runtime Secrets or Config & secrets in Opsbay.' : `Available settings: ${supported.join(', ')}.`,
    ]);
  }
}

/** The YAML type name for messages. */
export function typeName(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value === 'object' ? 'object' : typeof value;
}

/**
 * Parse exactly one YAML document. An empty file is null. A second document would otherwise be
 * dropped silently — for redirects that means deleting the live ones it lists — so it is refused.
 */
export function parseYamlDocument(text: string, path: string): unknown {
  const lineCounter = new LineCounter();
  const documents = parseAllDocuments(text, { prettyErrors: false, lineCounter });
  const issue = documents.find((doc) => doc.errors.length > 0)?.errors[0];
  if (issue) {
    const { line, col } = lineCounter.linePos(issue.pos[0]);
    throw new ConfigError(`Could not parse ${path}`, [`Invalid YAML at line ${line}, column ${col}. Check the syntax and indentation near that line.`]);
  }
  if (documents.length > 1) {
    throw new ConfigError(`${path} has ${documents.length} YAML documents: multiple YAML documents (---) are not supported — merge them into one`);
  }
  try {
    return (documents[0]?.toJS() ?? null) as unknown;
  } catch {
    throw new ConfigError(`Could not parse ${path}`, ['Check that all YAML aliases refer to valid anchors in this file.']);
  }
}

/** Only an omitted config_file may fall back to an absent default file. */
export async function loadAppConfig(inputPath: string, read: (path: string) => Promise<string>): Promise<unknown> {
  const path = inputPath || DEFAULT_CONFIG_FILE;
  let text: string;
  try {
    text = await read(path);
  } catch (error) {
    if (record(error) && error.code === 'ENOENT') {
      if (!inputPath) return null;
      throw new ConfigError(`Config file not found: ${path}`, [
        'Check out the app repository in this job and check that config_file points to the file in the checkout.',
      ]);
    }
    throw new ConfigError(`Could not read ${path}`, ['Check out the app repository and make sure the config file is readable by the runner.']);
  }
  return parseYamlDocument(text, path);
}

function environments(doc: unknown): Record<string, unknown> {
  const root = doc ?? {};
  if (!record(root)) throw new ConfigError(`the file must be a mapping with an environments: key, not a ${typeName(root)}`);
  const envs = root.environments ?? {};
  if (!record(envs)) throw new ConfigError(`environments: must be a mapping of environment names, not a ${typeName(envs)}`);
  return envs;
}

function envList(value: unknown, owner: string): Record<string, unknown>[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((entry) => !record(entry) || typeof entry.name !== 'string')) {
    throw new ConfigError(`every env: must be a list of {name, value} entries (${owner})`);
  }
  return value as Record<string, unknown>[];
}

/** Nested mappings merge recursively. Other values from the overriding mapping take precedence. */
function deepMerge(left: Record<string, unknown>, right: Record<string, unknown>): Record<string, unknown> {
  const overrides = Object.entries(right).map(([key, value]) => {
    const inherited = Object.hasOwn(left, key) ? left[key] : undefined;
    return [key, record(inherited) && record(value) ? deepMerge(inherited, value) : value];
  });
  return { ...left, ...Object.fromEntries(overrides) };
}

/** `environments.global.env`, or [] when absent. */
export function globalEnv(doc: unknown): Record<string, unknown>[] {
  const envs = environments(doc);
  const global = envs.global ?? {};
  if (!record(global)) throw new ConfigError(`environments.global must be a mapping, not a ${typeName(global)}`);
  checkSettings(global, 'global', ['env']);
  return envList(global.env, 'environments.global.env');
}

/** `environments.<environment>` with its parent and the merged env list; `inherits` is removed. */
export function resolveEnvironmentConfig(doc: unknown, environment: string, options: { persistGlobals?: boolean } = {}): Record<string, unknown> {
  const envs = environments(doc);
  const own = envs[environment] ?? {};
  if (!record(own)) throw new ConfigError(`environments.${environment} must be a mapping, not a ${typeName(own)}`);
  let parent: Record<string, unknown> = {};
  const inherits = own.inherits;
  if (inherits !== undefined) {
    if (typeof inherits !== 'string') throw new ConfigError(`environments.${environment}.inherits must be the name of another environment`);
    if (!Object.hasOwn(envs, inherits)) throw new ConfigError(`environments.${environment}.inherits names a missing environment: ${inherits}`);
    const candidate = envs[inherits];
    if (!record(candidate)) throw new ConfigError(`environments.${inherits} (inherited by ${environment}) must be a mapping`);
    if (Object.hasOwn(candidate, 'inherits')) throw new ConfigError(`environments.${environment}.inherits must name a parent without its own inherits setting.`);
    parent = candidate;
  }
  const lists = [globalEnv(doc), envList(parent.env, `environments.${inherits as string}.env`), envList(own.env, `environments.${environment}.env`)];
  if (options.persistGlobals) {
    const globalNames = new Set(lists[0]!.map(entry => entry.name));
    if (lists.slice(1).some(list => list.some(entry => globalNames.has(entry.name)))) {
      throw new ConfigError('A variable in global.env also appears in the target or its parent. Move overridable defaults to the parent environment.');
    }
  }
  const byName = new Map<string, Record<string, unknown>>();
  for (const list of lists) for (const entry of list) byName.set(entry.name as string, entry);
  const merged = [...byName.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, entry]) => entry);
  const { inherits: _ownParent, ...ownSettings } = own;
  const { inherits: _grandparent, ...parentSettings } = parent;
  const result = deepMerge(parentSettings, ownSettings);
  if (merged.length > 0) result.env = merged; else delete result.env;
  return result;
}

/** `environments.<environment>-staged`, or {} when absent. */
export function stagedConfig(doc: unknown, environment: string): Record<string, unknown> {
  const envs = environments(doc);
  const staged = envs[`${environment}-staged`] ?? {};
  if (!record(staged)) throw new ConfigError(`environments.${environment}-staged must be a mapping`);
  return staged;
}
