// Entry point of the Release action.
import { execute, isMain } from '../core/action.ts';
import { run } from './runner.ts';

export { INPUTS, run } from './runner.ts';

if (isMain(import.meta.url)) await execute((env, ports) => run(env, ports));
