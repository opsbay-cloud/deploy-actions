// Reading and validating action inputs. Every validator reports through the Reporter and throws
// ActionFailure, so a bad value never leaves a request behind a red job.
import type { Reporter } from './output.ts';

/** `INPUT_<NAME>` for each name (GitHub upper-cases the name and keeps `-`/`_`); missing → ''. */
export function readInputs<const N extends readonly string[]>(env: NodeJS.ProcessEnv, names: N): Record<N[number], string> {
  const result = {} as Record<N[number], string>;
  for (const name of names) result[name as N[number]] = env[`INPUT_${name.toUpperCase()}`] ?? '';
  return result;
}

export function requireInput(r: Reporter, value: string, name: string, falseOutputs: readonly string[]): string {
  if (value === '') r.fail(`Missing required input: ${name}`, [`Set '${name}' in the step's with: block.`], falseOutputs);
  return value;
}

/** Whole seconds: 1 to 9 digits and at least `min`. '5m' or '1.5' are refused before anything is sent. */
export function wholeSeconds(r: Reporter, value: string, name: string, min: number, falseOutputs: readonly string[]): number {
  const atLeast = min > 0 ? ` (at least ${min})` : '';
  if (!/^[0-9]{1,9}$/.test(value) || Number(value) < min) {
    r.fail(`${name} must be a whole number of seconds${atLeast} — got '${value}'`,
      ['Use plain seconds such as 900; units like 5m or 1h are not supported.'], falseOutputs);
  }
  return Number(value);
}

/** '' → undefined; 'true' | 'false' → boolean; anything else fails. */
export function booleanInput(r: Reporter, value: string, name: string, falseOutputs: readonly string[]): boolean | undefined {
  if (value === '') return undefined;
  if (value === 'true') return true;
  if (value === 'false') return false;
  return r.fail(`${name} must be 'true' or 'false', got '${value}'`, [], falseOutputs);
}

/** Named environments and numbered environments shown in Opsbay. Staged overrides are separate targets. */
export function isEnvironmentName(value: string): boolean {
  if (value.length > 50 || value.endsWith('-staged')) return false;
  return /^(?:dev|test|stage|prod|(?:pr|preview|feature|branch)-[0-9](?:[a-z0-9-]*[a-z0-9])?)$/.test(value);
}

export function environmentName(r: Reporter, value: string, label: string, falseOutputs: readonly string[]): string {
  if (!isEnvironmentName(value)) {
    r.fail(`Invalid ${label} name: '${value}'`, [
      'Use dev, test, stage, prod or the exact numbered environment name shown in Opsbay (pr-, preview-, feature- or branch-).',
      'For a staged release, select its base environment and set strategy: staged on Deploy.',
    ], falseOutputs);
  }
  return value;
}

/** An HTTPS origin without credentials, path, query or fragment. */
export function apiOrigin(r: Reporter, value: string, falseOutputs: readonly string[]): string {
  if (value === '') return 'https://api.opsbay.cloud';
  const trimmed = value.trim().replace(/\/+$/, '');
  let url: URL | undefined;
  try { url = new URL(trimmed); } catch { url = undefined; }
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    return r.fail('api_url must be the Opsbay API origin over HTTPS',
      ['Use the HTTPS API address from Opsbay without a path, query, fragment, or credentials.'], falseOutputs);
  }
  return url.origin;
}

/** Trimmed; a token with a line break is refused (a secret pasted with a newline). */
export function tokenValue(r: Reporter, value: string, falseOutputs: readonly string[]): string {
  const trimmed = value.trim();
  if (trimmed.includes('\n') || trimmed.includes('\r')) {
    r.fail('The token secret contains a line break', ['Re-create the secret as a single line.'], falseOutputs);
  }
  return trimmed;
}

export function imageDigest(r: Reporter, value: string, falseOutputs: readonly string[]): string | undefined {
  if (value === '') return undefined;
  if (!/^sha256:[a-f0-9]{64}$/.test(value)) {
    r.fail(`image_digest must be sha256:<64 lowercase hex characters> — got '${value}'`,
      ['Pass the digest your build step reported, e.g. steps.build.outputs.digest.'], falseOutputs);
  }
  return value;
}

/** The `app` input, or the repository name when it is empty. */
export function appName(env: NodeJS.ProcessEnv, input: string): string {
  if (input !== '') return input;
  const repository = env.GITHUB_REPOSITORY ?? '';
  return repository.slice(repository.lastIndexOf('/') + 1);
}
