// Only display resource names and quantities from the public plan-limit contract.
type Unit = 'cpu' | 'bytes' | 'count';
const fields = new Map<string, [string, Unit]>([
  ['limits.cpu', ['Total CPU limit', 'cpu']], ['requests.cpu', ['Total CPU request', 'cpu']],
  ['limits.memory', ['Total memory limit', 'bytes']], ['requests.memory', ['Total memory request', 'bytes']],
  ['limits.ephemeral-storage', ['Total temporary storage limit', 'bytes']],
  ['requests.ephemeral-storage', ['Total temporary storage request', 'bytes']],
  ['cpuLimit', ['CPU limit per instance', 'cpu']], ['cpuRequest', ['CPU request per instance', 'cpu']],
  ['memoryLimit', ['Memory limit per instance', 'bytes']], ['memoryRequest', ['Memory request per instance', 'bytes']],
  ['pods', ['Concurrent instances', 'count']], ['replicas', ['Instances', 'count']],
  ['maxReplicas', ['Maximum instances', 'count']],
]);

const factors = new Map<string, number>([
  ['', 1], ['Ki', 1024], ['Mi', 1024 ** 2], ['Gi', 1024 ** 3], ['Ti', 1024 ** 4],
  ['k', 1e3], ['K', 1e3], ['M', 1e6], ['G', 1e9], ['T', 1e12],
]);

function quantity(value: unknown, unit: Unit): number | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return;
  const raw = String(value);
  if (raw.length > 32 || /\s/.test(raw)) return;
  const match = /^(\d+(?:\.\d+)?)([A-Za-z]*)$/.exec(raw);
  if (!match) return;
  const suffix = match[2]!;
  let scale: number | undefined;
  if (unit === 'bytes') scale = factors.get(suffix);
  if (unit === 'cpu') scale = suffix === 'm' ? 1 : suffix === '' ? 1000 : undefined;
  if (unit === 'count' && /^\d+$/.test(raw)) scale = 1;
  if (scale === undefined) return;
  // A decimal quantity (2.2Gi, 0.5) is a whole number of bytes or mCPU only after rounding.
  const amount = Math.round(Number(match[1]) * scale);
  return Number.isSafeInteger(amount) ? amount : undefined;
}

function display(amount: number, unit: Unit): string {
  if (unit === 'cpu') return `${amount} mCPU`;
  if (unit === 'count') return String(amount);
  for (const [suffix, divisor] of [['GiB', 1024 ** 3], ['MiB', 1024 ** 2], ['KiB', 1024]] as const) {
    if (amount > 0 && amount % divisor === 0) return `${amount / divisor} ${suffix}`;
  }
  if (amount >= 1024 ** 2) return `${Number((amount / 1024 ** 2).toFixed(1))} MiB`;
  return `${amount} B`;
}

const fitFields = new Map<string, [string, string]>([
  ['limits.cpu', ['cpuLimit', 'CPU limit']], ['cpuLimit', ['cpuLimit', 'CPU limit']],
  ['requests.cpu', ['cpuRequest', 'CPU request']], ['cpuRequest', ['cpuRequest', 'CPU request']],
  ['limits.memory', ['memoryLimit', 'memory limit']], ['memoryLimit', ['memoryLimit', 'memory limit']],
  ['requests.memory', ['memoryRequest', 'memory request']], ['memoryRequest', ['memoryRequest', 'memory request']],
]);

/** `total` is true when a namespace total or the instance count was exceeded, not only a per-instance maximum. */
export function describePlanLimits(details: Record<string, unknown>): { reasons: string[]; fit: string; total: boolean } {
  const reasons = new Map<string, string>();
  const targets = new Set<string>();
  let total = false;
  const rows: unknown[] = [details, ...(Array.isArray(details.violations) ? details.violations : [])];
  const fits = details.fits;
  for (const row of rows) {
    if (!row || typeof row !== 'object' || !('field' in row) || typeof row.field !== 'string'
      || !('requested' in row) || !('limit' in row) || reasons.has(row.field)) continue;
    const definition = fields.get(row.field);
    if (!definition) continue;
    const [label, unit] = definition;
    const required = quantity(row.requested, unit);
    const allowed = quantity(row.limit, unit);
    if (required === undefined || allowed === undefined || required <= allowed) continue;
    reasons.set(row.field, `${label} exceeded. Required ${display(required, unit)}, allowed ${display(allowed, unit)} (${display(required - allowed, unit)} over).`);
    if (row.field.includes('.') || row.field === 'pods') total = true;
    const target = fitFields.get(row.field);
    if (target && fits && typeof fits === 'object') {
      const [key, setting] = target;
      const maximum = quantity((fits as Record<string, unknown>)[key], unit);
      if (maximum !== undefined && maximum > 0) targets.add(`${setting} ${display(maximum, unit)}`);
    }
  }
  const pods = details.pods;
  const fit = targets.size && typeof pods === 'number' && Number.isSafeInteger(pods) && pods > 0
    ? `At the rollout peak of ${pods} concurrent instances, the per-instance maximum is ${[...targets].join(' and ')}.` : '';
  return { reasons: [...reasons.values()], fit, total };
}
