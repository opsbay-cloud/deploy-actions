import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ActionFailure, escapeData, publicAddress } from '../src/core/output.ts';
import { captureReporter } from './helpers.ts';

test('single-line outputs are written as name=value', () => {
  const c = captureReporter();
  c.reporter.out('success', 'true');
  c.reporter.out('message', 'Deploy submitted');
  assert.equal(c.output, 'success=true\nmessage=Deploy submitted\n');
  assert.deepEqual(c.outputs(), { success: 'true', message: 'Deploy submitted' });
});

test('multi-line outputs use the heredoc form with a delimiter absent from the value', () => {
  let n = 0;
  const c = captureReporter(() => ['1', '1', '2'][n++] ?? 'x');
  c.reporter.out('message', 'line one\nEOF_1 is inside\nline three');
  assert.equal(c.output, 'message<<EOF_2\nline one\nEOF_1 is inside\nline three\nEOF_2\n');
  assert.equal(c.outputs().message, 'line one\nEOF_1 is inside\nline three');
});

test('a carriage return also forces the heredoc form', () => {
  const c = captureReporter();
  c.reporter.out('message', 'a\rb');
  assert.match(c.output, /^message<<EOF_r1\na\rb\nEOF_r1\n$/);
});

test('annotation data is escaped so it cannot end the annotation or start a command', () => {
  assert.equal(escapeData('100% done\r\n::error::x'), '100%25 done%0D%0A::error::x');
  const c = captureReporter();
  c.reporter.annotate('warning', 'tag %s\nnext');
  assert.deepEqual(c.lines, ['::warning::tag %25s%0Anext']);
});

test('progress removes control characters and cannot start either GitHub command format', () => {
  const c = captureReporter();
  c.reporter.log('Rollout update\r\n::notice::synthetic fixture');
  c.reporter.log('\t::error::embedded');
  c.reporter.log('Progress ##[error]embedded\u001b[2J');
  assert.deepEqual(c.lines, [
    'Rollout update  ::notice::synthetic fixture',
    'Text: ::error::embedded',
    'Progress # #[error]embedded [2J',
  ]);
});

test('mask emits a runner command for a nonempty secret', () => {
  const c = captureReporter();
  c.reporter.mask('s3cr3t');
  c.reporter.mask('');
  assert.deepEqual(c.lines, ['::add-mask::s3cr3t']);
});

test('fail annotates, prints guidance, writes false outputs and throws ActionFailure', () => {
  const c = captureReporter();
  assert.throws(() => c.reporter.fail('Missing required input: token', ["Set 'token' in the step's with: block."], ['success', 'deploy_success']),
    (error: unknown) => error instanceof ActionFailure && error.title === 'Missing required input: token' && error.lines.length === 1);
  assert.equal(c.lines[0], '::error::Missing required input: token');
  assert.ok(c.lines.includes("  Set 'token' in the step's with: block."));
  assert.deepEqual(c.outputs(), { success: 'false', deploy_success: 'false' });
});

test('public addresses exclude embedded credentials and query tokens', () => {
  assert.equal(publicAddress('https://staged.example/'), 'https://staged.example/');
  assert.equal(publicAddress('https://staged.example/?token=test'), '');
  assert.equal(publicAddress('https://user:secret@staged.example/'), '');
  assert.equal(publicAddress('http://staged.example/'), '');
});
