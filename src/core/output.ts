// GitHub Actions logging, annotations and step outputs.
import { appendFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';

export type AnnotationLevel = 'error' | 'warning' | 'notice';

export interface FailureReport {
  title: string;
  hint?: string;
  requestId?: string;
  diagnosticRequestId?: string;
  unconfirmed?: boolean;
}

/** Thrown by `Reporter.fail` after the failure has been reported and the false outputs written. */
export class ActionFailure extends Error {
  readonly title: string;
  readonly lines: readonly string[];
  readonly report: FailureReport;
  constructor(title: string, lines: readonly string[] = [], context: Omit<FailureReport, 'title'> = {}) {
    super(title);
    this.name = 'ActionFailure';
    this.title = title;
    this.lines = lines;
    this.report = { title, ...context };
  }
}

export interface Reporter {
  /** One step output. Multi-line values use the heredoc form with a random delimiter. */
  out(name: string, value: string): void;
  /** `::error::`, `::warning::` or `::notice::` with escaped data. */
  annotate(level: AnnotationLevel, text: string): void;
  /** Append a Markdown report to the GitHub Actions job summary. */
  summary(markdown: string): void;
  /** Register a secret with the runner so it is redacted from the log. */
  mask(value: string): void;
  /** Progress text, which may include input or API values. */
  log(line: string): void;
  /** Error annotation, diagnostic lines, false outputs, then throws ActionFailure. */
  fail(title: string, lines: readonly string[], falseOutputs: readonly string[], context?: Omit<FailureReport, 'title'>): never;
}

export interface ReporterPorts {
  write(line: string): void;
  appendOutput(text: string): void;
  random(): string;
  appendSummary?(text: string): void;
}

export function escapeData(text: string): string {
  return text.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
}

/** Plain lines cannot become workflow commands or move the terminal cursor. */
function safeText(text: string): string {
  // GitHub accepts :: at the beginning (after whitespace) and the legacy ##[ marker anywhere.
  const line = text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').replaceAll('##[', '# #[');
  return line.trimStart().startsWith('::') ? 'Text: ' + line.trimStart() : line;
}

export function publicAddress(value: string): string {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash) return url.href;
  } catch {
    // An address may be absent or incomplete while the environment is provisioning.
  }
  return '';
}

export function summaryText(value: string): string {
  return value.replace(/[^a-zA-Z0-9._:/@ -]/gu, ' ').trim();
}

export function createReporter(ports: ReporterPorts): Reporter {
  const reporter: Reporter = {
    out(name, value) {
      if (value.includes('\n') || value.includes('\r')) {
        let delimiter = `EOF_${ports.random()}`;
        while (value.includes(delimiter)) delimiter = `EOF_${ports.random()}`;
        ports.appendOutput(`${name}<<${delimiter}\n${value}\n${delimiter}\n`);
      } else {
        ports.appendOutput(`${name}=${value}\n`);
      }
    },
    annotate(level, text) {
      ports.write(`::${level}::${safeText(escapeData(text))}`);
    },
    summary(markdown) {
      try { ports.appendSummary?.(markdown + '\n\n'); }
      catch { ports.write('Could not write the job summary. Read the result in the step log.'); }
    },
    mask(value) { if (value !== '') ports.write(`::add-mask::${escapeData(value)}`); },
    log(line) { ports.write(safeText(line)); },
    fail(title, lines, falseOutputs, context) {
      reporter.annotate('error', title);
      for (const line of lines) if (line !== '') reporter.log(`  ${line}`);
      for (const name of falseOutputs) reporter.out(name, 'false');
      throw new ActionFailure(title, lines, context);
    },
  };
  return reporter;
}

/** Ports for a real GitHub Actions job: stdout and the GITHUB_OUTPUT file. */
export function runnerPorts(env: NodeJS.ProcessEnv): ReporterPorts {
  const outputPath = env.GITHUB_OUTPUT;
  const summaryPath = env.GITHUB_STEP_SUMMARY;
  return {
    write: (line) => { process.stdout.write(`${line}\n`); },
    appendOutput: (text) => { if (outputPath) appendFileSync(outputPath, text, { encoding: 'utf8' }); },
    appendSummary: (text) => { if (summaryPath) appendFileSync(summaryPath, text, { encoding: 'utf8' }); },
    random: () => randomBytes(8).toString('hex'),
  };
}
