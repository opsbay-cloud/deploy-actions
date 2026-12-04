// `services:` and an environment's `relationships:` in .opsbay/config.yaml: the databases, Redis and bucket an app
// uses, and which of them the environment is connected to. Deploy sends both to Opsbay before the deploy request
// (POST /api/v1/deploy/services); Opsbay creates what is missing, connects what exists and never deletes anything.
//
//   services:
//     db:    { type: postgresql, database: shop }
//     cache: { type: redis }
//     media: { type: object-storage }
//   environments:
//     prod:
//       relationships: { DATABASE: db, REDIS: cache, S3: media }
//
// The shapes are checked here so a mistake stops the job before anything is sent; Opsbay checks them again.
import { record } from './api.ts';
import { ConfigError, typeName } from './config.ts';

export const SERVICE_TYPES = ['postgresql', 'redis', 'object-storage'] as const;
export type ServiceType = (typeof SERVICE_TYPES)[number];

/** Each relationship key, the service type it needs and the variables the environment receives. */
export const RELATIONSHIPS: Record<string, { type: ServiceType; variables: string }> = {
  DATABASE: { type: 'postgresql', variables: 'DATABASE_URL' },
  REDIS: { type: 'redis', variables: 'REDIS_URL' },
  S3: { type: 'object-storage', variables: 'S3_BUCKET and S3_REGION' },
};

const SERVICE_NAME = /^[a-z][a-z0-9-]{0,39}$/;
const DATABASE_NAME = /^[a-z][a-z0-9]{0,62}$/;
const MAX_SERVICES = 20;

export type Service = { type: 'postgresql'; database: string } | { type: 'redis' } | { type: 'object-storage' };

export interface ServicesDeclaration {
  /** The file has a `services:` key, even an empty one: then Opsbay is asked, so it can detach what the file made. */
  declared: boolean;
  services: Record<string, Service>;
  relationships: Record<string, string>;
}

/** The top-level `services:` mapping; `declared` is false when the key is absent. */
export function servicesOf(doc: unknown): { declared: boolean; services: Record<string, Service> } {
  if (!record(doc) || !Object.hasOwn(doc, 'services')) return { declared: false, services: {} };
  const value = doc.services ?? {};
  if (!record(value)) throw new ConfigError(`services: must be a mapping of service names, not a ${typeName(value)}`);
  const entries = Object.entries(value);
  if (entries.length > MAX_SERVICES) throw new ConfigError(`services: has ${entries.length} services; at most ${MAX_SERVICES} are supported`);
  const services: Record<string, Service> = {};
  for (const [name, service] of entries) {
    if (!SERVICE_NAME.test(name)) {
      throw new ConfigError(`services.${name}: a service name is a lowercase letter, then lowercase letters, digits or hyphens (at most 40)`);
    }
    if (!record(service)) throw new ConfigError(`services.${name} must be a mapping with a type, not a ${typeName(service)}`);
    const type = service.type;
    if (typeof type !== 'string' || !(SERVICE_TYPES as readonly string[]).includes(type)) {
      throw new ConfigError(`services.${name}.type must be ${SERVICE_TYPES.join(', ')}`);
    }
    const allowed = type === 'postgresql' ? ['type', 'database'] : ['type'];
    const unknown = Object.keys(service).filter((key) => !allowed.includes(key));
    if (unknown.length > 0) throw new ConfigError(`Unknown setting in services.${name}: ${unknown.join(', ')}`, [`A ${type} service takes ${allowed.join(' and ')}.`]);
    if (type === 'postgresql') {
      const database = service.database;
      if (typeof database !== 'string' || !DATABASE_NAME.test(database)) {
        throw new ConfigError(`services.${name}.database must be a database name: a lowercase letter, then lowercase letters or digits`);
      }
      services[name] = { type, database };
    } else {
      services[name] = { type: type as 'redis' | 'object-storage' };
    }
  }
  return { declared: true, services };
}

/**
 * The resolved environment's `relationships:` (an inherited parent's relationships merge under the environment's
 * own), checked against the services. Returns the settings without `relationships`, for the deploy request.
 */
export function takeRelationships(settings: Record<string, unknown>, environment: string, services: Record<string, Service>): {
  relationships: Record<string, string>;
  rest: Record<string, unknown>;
} {
  const { relationships: value, ...rest } = settings;
  if (value === undefined || value === null) return { relationships: {}, rest };
  if (!record(value)) throw new ConfigError(`environments.${environment}.relationships must be a mapping, not a ${typeName(value)}`);
  const relationships: Record<string, string> = {};
  for (const [key, service] of Object.entries(value)) {
    const rule = RELATIONSHIPS[key];
    if (!rule) throw new ConfigError(`Unknown relationship in environments.${environment}.relationships: ${key}`, [`Use ${Object.keys(RELATIONSHIPS).join(', ')}.`]);
    if (typeof service !== 'string') throw new ConfigError(`environments.${environment}.relationships.${key} must name a service under services:`);
    const declared = services[service];
    if (!declared) throw new ConfigError(`environments.${environment}.relationships.${key} names ${service}, which is not under services:`);
    if (declared.type !== rule.type) {
      throw new ConfigError(`environments.${environment}.relationships.${key} needs a ${rule.type} service; ${service} is ${declared.type}`);
    }
    relationships[key] = service;
  }
  return { relationships, rest };
}

export type ServiceOutcome = 'created' | 'requested' | 'connected' | 'unchanged' | 'waiting' | 'detached' | 'refused';

export interface ServiceChange {
  name: string;
  kind: 'service' | 'relationship';
  type: string;
  outcome: ServiceOutcome;
  message: string;
}

const OUTCOMES: readonly string[] = ['created', 'requested', 'connected', 'unchanged', 'waiting', 'detached', 'refused'];

/** The `changes` of the answer; entries of an unexpected shape are dropped rather than trusted. */
export function changesOf(data: Record<string, unknown>): ServiceChange[] {
  const changes = Array.isArray(data.changes) ? data.changes : [];
  return changes.filter((change): change is ServiceChange => record(change)
    && typeof change.name === 'string' && (change.kind === 'service' || change.kind === 'relationship')
    && typeof change.type === 'string' && typeof change.outcome === 'string' && OUTCOMES.includes(change.outcome)
    && typeof change.message === 'string');
}

/** One summary line: the service or relationship, the outcome in words and Opsbay's sentence. */
export function changeLine(change: ServiceChange): string {
  const label = change.kind === 'relationship' ? `${change.name} (${RELATIONSHIPS[change.name]?.variables ?? change.type})` : `${change.name} (${change.type})`;
  const outcome: Record<ServiceOutcome, string> = {
    created: 'Created', requested: 'Requested', connected: 'Connected', unchanged: 'Unchanged',
    waiting: 'Waiting', detached: 'Detached', refused: 'Refused',
  };
  return `${label}: ${outcome[change.outcome]}. ${change.message}`;
}

/**
 * A sentence for the job summary: letters, digits and ordinary punctuation stay, and the underscore of a variable name
 * (GitHub Markdown does not emphasise inside a word); anything else Markdown or HTML could act on (link brackets,
 * asterisks, tables, tags, code) becomes a space. Opsbay's sentences are plain prose.
 */
export function summaryProse(value: string): string {
  return value.replace(/[^\p{L}\p{N} .,:;'’()/@→_-]/gu, ' ').replace(/(^|\s)_+|_+(?=\s|$)/g, '$1 ').replace(/ {2,}/g, ' ').trim();
}
