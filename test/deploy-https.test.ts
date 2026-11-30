import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isPublicAddress, probeAddress } from '../src/core/https.ts';

test('HTTPS checks exclude private, special and IPv4-mapped addresses', () => {
  for (const address of ['127.0.0.1', '10.0.0.2', '100.64.0.2', '169.254.1.1', '172.16.1.1', '192.168.1.1',
    '::1', '::ffff:127.0.0.1', 'fc00::1', 'fe80::1%en0', '64:ff9b::10.0.0.1', '2002:a00:1::', '2001:db8::1']) {
    assert.equal(isPublicAddress(address), false, address);
  }
  assert.equal(isPublicAddress('8.8.8.8'), true);
  assert.equal(isPublicAddress('2606:4700:4700::1111'), true);
});

test('the HTTPS probe never connects to a locally resolved host or after its deadline', async () => {
  assert.deepEqual(await probeAddress('localhost', AbortSignal.timeout(1000)), { status: 'not_checked' });
  assert.deepEqual(await probeAddress('unused.example.com', AbortSignal.abort()), { status: 'not_checked' });
});
