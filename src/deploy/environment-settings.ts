import { record } from '../core/api.ts';
import { ConfigError, checkSettings } from '../core/config.ts';
import { validateHttpSettings } from './http-settings.ts';

type Settings = Record<string, unknown>;

// Only translate keys owned by Opsbay. User-supplied variable names and header names stay literal.
function apiFields(value: unknown, path: string, fields: Record<string, string>): Settings {
  if (!record(value)) throw new ConfigError(`environments.${path} must be a mapping.`);
  checkSettings(value, path, Object.keys(fields));
  return Object.fromEntries(Object.entries(value).map(([name, setting]) => [fields[name]!, setting]));
}

const scalingFields = {
  enabled: 'enabled', min_replicas: 'minReplicas', max_replicas: 'maxReplicas', scale_to_zero: 'scaleToZero',
  triggers: 'triggers', behavior: 'behavior', behavior_preset: 'behaviorPreset',
  polling_interval_seconds: 'pollingInterval', cooldown_seconds: 'cooldownPeriod',
};
const triggerFields: Record<string, Record<string, string>> = {
  cpu: { utilization_percentage: 'utilizationPercentage' },
  memory: { utilization_percentage: 'utilizationPercentage' },
  http: { requests_per_second: 'requestsPerSecond' },
  cron: { schedule: 'schedule', desired_replicas: 'desiredReplicas', end_schedule: 'endSchedule', timezone: 'timezone' },
};
const behaviorFields = {
  scale_up: 'scaleUp', scale_down: 'scaleDown', min_ready_seconds: 'minReadySeconds',
  termination_grace_period_seconds: 'terminationGracePeriodSeconds',
};
const policyFields = {
  max_pods: 'maxPods', period_seconds: 'periodSeconds', stabilization_window_seconds: 'stabilizationWindowSeconds',
};

function scalingConfig(value: unknown, path: string): Settings {
  const config = apiFields(value, path, scalingFields);
  if (config.behaviorPreset !== undefined) {
    const profile = config.behaviorPreset;
    const profiles = ['balanced', 'burst', 'paced', 'custom_policy'];
    if (typeof profile !== 'string' || !profiles.includes(profile)) {
      const legacy = typeof profile === 'string' && ['default', 'gradual', 'cautious', 'custom'].includes(profile);
      throw new ConfigError(
        `Unsupported scaling profile${legacy ? ` '${profile}'` : ''} in environments.${path}.behavior_preset.`,
        [`Choose ${profiles.join(', ')}. To keep the saved profile, omit behavior_preset in this environment and in any configuration it inherits.`],
      );
    }
  }
  if (config.triggers !== undefined) {
    if (!Array.isArray(config.triggers)) throw new ConfigError(`environments.${path}.triggers must be a list.`);
    config.triggers = config.triggers.map((trigger: unknown, index: number) => {
      const location = `${path}.triggers[${index}]`;
      if (!record(trigger) || typeof trigger.type !== 'string' || !Object.hasOwn(triggerFields, trigger.type)) {
        throw new ConfigError(`environments.${location}.type must be cpu, memory, http or cron.`);
      }
      return apiFields(trigger, location, { type: 'type', ...triggerFields[trigger.type] });
    });
  }
  if (config.behavior !== undefined) {
    const behavior = apiFields(config.behavior, `${path}.behavior`, behaviorFields);
    for (const name of ['scale_up', 'scale_down'] as const) {
      const field = behaviorFields[name];
      if (behavior[field] !== undefined) behavior[field] = apiFields(behavior[field], `${path}.behavior.${name}`, policyFields);
    }
    config.behavior = behavior;
  }
  return config;
}

/** Translate a resolved environment to the API payload, preserving omitted settings. */
export function deploymentSettings(settings: Settings, environment: string): Settings {
  const { network_access, http, ...config } = apiFields(settings, environment, {
    network_access: 'network_access', http: 'http',
    container_port: 'containerPort', health_check_path: 'healthCheckPath', startup_grace_seconds: 'startupGracePeriod',
    replicas: 'replicas', resources: 'resources', env: 'env', autoscaling: 'autoscaling',
  });
  if (config.autoscaling !== undefined) config.autoscaling = scalingConfig(config.autoscaling, `${environment}.autoscaling`);
  const payload: Settings = {};
  if (Object.keys(config).length) payload.config = config;
  if (http !== undefined) {
    validateHttpSettings(http);
    payload.http = http;
  }
  if (network_access !== undefined) {
    if (network_access !== 'public' && network_access !== 'private' && network_access !== 'vpn') {
      throw new ConfigError(`environments.${environment}.network_access must be public, private or vpn.`);
    }
    payload.network_access = network_access;
  }
  return payload;
}
