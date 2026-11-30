import { lookup } from 'node:dns/promises';
import { get } from 'node:https';
import { BlockList, isIP } from 'node:net';

const privateV4 = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) privateV4.addSubnet(address, prefix, 'ipv4');

const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
const specialV6 = new BlockList();
for (const [address, prefix] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20],
] as const) specialV6.addSubnet(address, prefix, 'ipv6');

export function isPublicAddress(address: string): boolean {
  if (address.includes('%')) return false;
  if (isIP(address) === 4) return !privateV4.check(address, 'ipv4');
  return isIP(address) === 6 && globalV6.check(address, 'ipv6') && !specialV6.check(address, 'ipv6');
}

export type ProbeResult =
  | { status: 'live' | 'https_redirect' | 'https_error'; httpStatus: number }
  | { status: 'dns_unavailable' | 'https_unavailable' | 'not_checked' };

export type ProbeAddress = (hostname: string, signal: AbortSignal) => Promise<ProbeResult>;

/** Probe the public root without credentials or redirects. Connect to a vetted DNS answer,
 * keeping the domain name for HTTP and TLS verification. */
export const probeAddress: ProbeAddress = (hostname, signal) => new Promise((resolve) => {
  if (signal.aborted) { resolve({ status: 'not_checked' }); return; }
  const onAbort = () => finish({ status: 'https_unavailable' });
  const finish = (result: ProbeResult) => {
    signal.removeEventListener('abort', onAbort);
    resolve(result);
  };
  signal.addEventListener('abort', onAbort, { once: true });
  void lookup(hostname, { all: true }).then((answers) => {
    if (signal.aborted) return;
    if (answers.length === 0) { finish({ status: 'dns_unavailable' }); return; }
    if (answers.some(({ address }) => !isPublicAddress(address))) { finish({ status: 'not_checked' }); return; }
    const answer = answers.find(({ family }) => family === 4) ?? answers[0]!;
    const request = get({
      hostname: answer.address, servername: hostname, port: 443, path: '/',
      headers: { Host: hostname }, agent: false, rejectUnauthorized: true, signal,
    }, (response) => {
      const httpStatus = response.statusCode ?? 0;
      response.destroy();
      if (httpStatus >= 200 && httpStatus < 300) finish({ status: 'live', httpStatus });
      else if (httpStatus >= 300 && httpStatus < 400) finish({ status: 'https_redirect', httpStatus });
      else if (httpStatus > 0) finish({ status: 'https_error', httpStatus });
      else finish({ status: 'https_unavailable' });
    });
    request.once('error', () => finish({ status: 'https_unavailable' }));
  }, () => finish({ status: 'dns_unavailable' })).catch(() => finish({ status: 'https_unavailable' }));
});
