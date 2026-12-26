// Entry point of the Deploy action. The implementation lives in run.ts so that Release can import it
// without starting this action.
import { execute, isMain } from '../core/action.ts';
import { run } from './run.ts';

export { INPUTS, run } from './run.ts';

if (isMain(import.meta.url)) await execute((env, ports) => run(env, ports));
