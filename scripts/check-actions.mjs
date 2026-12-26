// Verifies each actions/<name>/action.yml against its src/<name>/main.ts and committed bundle.
import { readFile, readdir, access } from 'node:fs/promises';
import { parse } from 'yaml';
import { isDeepStrictEqual } from 'node:util';

const NAMES = ['deploy', 'pr', 'promote', 'registry-login', 'release', 'runtime-secrets'];
const root = new URL('../', import.meta.url);
let failed = false;
const manifests = new Map();

function fail(name, message) {
  console.log(`::error::${name}: ${message}`);
  failed = true;
}

for (const name of NAMES) {
  const problems = [];
  try {
    const doc = parse(await readFile(new URL(`actions/${name}/action.yml`, root), 'utf8'));
    manifests.set(name, doc);
    if (doc?.runs?.using !== 'node24') problems.push(`runs.using must be node24 (got ${doc?.runs?.using})`);
    if (doc?.runs?.main !== 'dist/index.js') problems.push(`runs.main must be dist/index.js (got ${doc?.runs?.main})`);
    await access(new URL(`actions/${name}/dist/index.js`, root)).catch(() => problems.push('actions/' + name + '/dist/index.js is missing'));

    const mod = await import(new URL(`src/${name}/main.ts`, root).href);
    const declared = Object.keys(doc.inputs ?? {}).sort();
    const expected = [...mod.INPUTS].sort();
    if (!isDeepStrictEqual(declared, expected)) {
      const missing = expected.filter((i) => !declared.includes(i));
      const extra = declared.filter((i) => !expected.includes(i));
      problems.push(`inputs differ from INPUTS in src (missing in action.yml: [${missing}]; not read by code: [${extra}])`);
    }
    if ((name === 'deploy' || name === 'pr') && doc.inputs.config_file?.default) {
      problems.push('config_file must default to an empty input so an omitted file stays optional');
    }
    for (const [key, spec] of Object.entries(doc.inputs ?? {})) {
      if (typeof spec?.description !== 'string' || spec.description.trim() === '') problems.push(`input ${key} has no description`);
    }
    if (problems.length === 0) {
      console.log(`${name}: ok (${declared.length} inputs, ${Object.keys(doc.outputs ?? {}).length} outputs)`);
    }
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error));
  }
  for (const p of problems) fail(name, p);
}

// The examples are customer workflows. Check their Opsbay inputs and step outputs
// against the same manifests GitHub will load.
const examples = new URL('examples/', root);
const prefix = 'opsbay-cloud/deploy-actions/actions/';
for (const file of (await readdir(examples)).filter(name => name.endsWith('.yml'))) {
  const workflow = parse(await readFile(new URL(file, examples), 'utf8'));
  for (const [jobName, job] of Object.entries(workflow.jobs)) {
    const source = `${file} / ${jobName}`;
    const steps = new Map();
    for (const step of job.steps ?? []) {
      if (!step.uses?.startsWith(prefix)) continue;
      const [action, ref] = step.uses.slice(prefix.length).split('@');
      const manifest = manifests.get(action);
      if (!manifest || !ref) {
        fail(source, `unknown or unversioned Opsbay action: ${step.uses}`);
        continue;
      }
      if (step.id) steps.set(step.id, manifest);
      const inputs = step.with ?? {};
      for (const key of Object.keys(inputs)) {
        if (!Object.hasOwn(manifest.inputs, key)) fail(source, `${action} has no input named ${key}`);
      }
      for (const [key, spec] of Object.entries(manifest.inputs)) {
        if (spec.required && spec.default === undefined && !Object.hasOwn(inputs, key)) {
          fail(source, `${action} requires the ${key} input`);
        }
      }
    }
    for (const [, stepId, output] of JSON.stringify(job).matchAll(/\bsteps\.([\w-]+)\.outputs\.([\w-]+)/g)) {
      const manifest = steps.get(stepId);
      if (manifest && !Object.hasOwn(manifest.outputs, output)) fail(source, `${stepId} has no output named ${output}`);
    }
  }
}
process.exitCode = failed ? 1 : 0;
