// Shared plumbing for the action entry points: injectable ports, production wiring and the
// top-level error boundary.
import { realpathSync } from 'node:fs';
import { access, readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { ActionFailure, createReporter, runnerPorts, type FailureReport, type Reporter } from './output.ts';
import { ConfigError } from './config.ts';
import { VERSION } from './version.ts';

export interface ActionPorts {
  reporter: Reporter;
  fetcher: typeof fetch;
  /** Paths are relative to the job's working directory (the checkout). */
  readFile(path: string): Promise<string>;
  exists(path: string): Promise<boolean>;
  now(): number;
  sleep(milliseconds: number): Promise<void>;
}

export type ActionRun = (env: NodeJS.ProcessEnv, ports: ActionPorts) => Promise<number>;

export function productionPorts(env: NodeJS.ProcessEnv): ActionPorts {
  return {
    reporter: createReporter(runnerPorts(env)),
    fetcher: fetch,
    readFile: (path) => readFile(path, 'utf8'),
    exists: (path) => access(path).then(() => true, () => false),
    now: Date.now,
    sleep: (milliseconds) => delay(milliseconds),
  };
}

/** True when this module is the script Node was started with (the bundled action), not an import. */
export function isMain(moduleUrl: string): boolean {
  const script = process.argv[1];
  if (!script || !moduleUrl.startsWith('file:')) return false;
  try {
    return realpathSync(script) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    // Node also supports entry points without a filesystem path, such as stdin.
    return false;
  }
}

/** Runs an action with real ports and turns its result into the process exit code. */
export async function execute(run: ActionRun): Promise<void> {
  const ports = productionPorts(process.env);
  try {
    process.exitCode = await run(process.env, ports);
  } catch (error) {
    if (error instanceof ActionFailure) {
      process.exitCode = 1;
      return;
    }
    ports.reporter.annotate('error', 'The Opsbay action stopped unexpectedly. Check the preceding steps and share the workflow run link with Opsbay support.');
    process.exitCode = 1;
  }
}

export function actionHeader(reporter: Reporter, name: string, ref = ''): void {
  reporter.log(`Opsbay ${name} v${VERSION}${ref ? ` (${ref})` : ''}`);
}

export function logField(r: Reporter, label: string, value: string): void {
  if (value) r.log(`  ${label.padEnd(12)} ${value}`);
}

export function actionSummary(r: Reporter, action: string, result: string, details: string[], next: string): void {
  r.summary([`## Opsbay ${action} · ${result}`, '', ...details, '', next].join('\n'));
}

/** Add only a public diagnosis and a validated request ID to the failed step's summary. */
export function failureSummary(details: string[], failure: FailureReport, fallback: string, requestLabel = 'Support request ID'): string {
  const plain = (text: string) => text.replace(/[^a-zA-Z0-9._:/@ =,!?()+%'’·–—→-]/gu, ' ').trim();
  details.push(`- **Reason** ${plain(failure.title)}`);
  if (failure.requestId && !details.some(detail => detail.endsWith(`** ${failure.requestId}`))) {
    details.push(`- **${requestLabel}** ${failure.requestId}`);
  }
  if (failure.diagnosticRequestId && !details.some(detail => detail.endsWith(`** ${failure.diagnosticRequestId}`))) {
    details.push(`- **Diagnostic request ID** ${failure.diagnosticRequestId}`);
  }
  return failure.hint ? plain(failure.hint) : fallback;
}

export function failureMessage(failure: FailureReport): string {
  const parts = [failure.title, failure.hint];
  if (failure.requestId) parts.push(`Support request ID: ${failure.requestId}`);
  if (failure.diagnosticRequestId && failure.diagnosticRequestId !== failure.requestId) {
    parts.push(`Diagnostic request ID: ${failure.diagnosticRequestId}`);
  }
  return parts.filter(Boolean).join(' · ');
}

/**
 * Report a configuration file problem and stop. A parse error keeps its own title; a shape error is
 * reported under "Unexpected structure in <file>".
 */
export function failConfig(r: Reporter, error: unknown, file: string, extraLines: readonly string[], falseOutputs: readonly string[]): never {
  if (!(error instanceof ConfigError)) throw error;
  if (error.message.startsWith('Could not parse ') || error.message.startsWith('Could not read ') || error.message.startsWith('Config file not found: ')) {
    const hint = error.hintLines[0];
    return r.fail(error.message, [...error.hintLines, ...extraLines], falseOutputs, hint ? { hint } : {});
  }
  if (error.message.includes(' YAML documents: ')) return r.fail(`Could not parse ${file}`, [error.message, ...extraLines], falseOutputs);
  return r.fail(`Unexpected structure in ${file}`, [error.message, ...error.hintLines, ...extraLines], falseOutputs);
}

/** `${digest.slice(0, 19)}…` for log lines. */
export function shortDigest(digest: string): string {
  return digest.length > 19 ? `${digest.slice(0, 19)}…` : digest;
}
