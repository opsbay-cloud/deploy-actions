import { isIP } from 'node:net';
import { dataOf, record, requestIdOf, supportIdLine, type ApiClient } from './api.ts';
import type { Reporter } from './output.ts';
import type { ProbeAddress, ProbeResult } from './https.ts';

type AddressStatus = ProbeResult['status'] | 'waiting_for_dns' | 'waiting_for_certificate' |
  'ready_for_cutover' | 'certificate_error' | 'route_pending' | 'staged';
type Address = { url: string; status: AddressStatus; http_status?: number };

type AddressReport = { summary: string[]; liveAddress?: { url: string; httpStatus: number } };

const statusLabels: Record<AddressStatus, string> = {
  live: 'Live',
  waiting_for_dns: 'Waiting for DNS',
  waiting_for_certificate: 'Waiting for certificate or DNS cutover · check Network → Domains',
  ready_for_cutover: 'Certificate issued · waiting for DNS cutover',
  certificate_error: 'Certificate needs attention',
  route_pending: 'Route pending or unconfirmed',
  staged: 'Staged address',
  dns_unavailable: 'DNS lookup failed',
  https_unavailable: 'HTTPS check failed',
  https_redirect: 'HTTPS redirect',
  https_error: 'HTTPS returned an error',
  not_checked: 'HTTPS not checked',
};

function hostnameOf(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 253) return;
  const name = value.toLowerCase();
  if (isIP(name) || /\.(local|localhost|internal|test|invalid|example|onion|svc)$/.test(name)) return;
  const labels = name.split('.');
  if (labels.length < 2 || !/^[a-z]/.test(labels.at(-1)!) ||
    labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return;
  return name;
}

export async function deploymentAddresses(
  api: ApiClient, r: Reporter, appId: unknown, environment: string, checkHttps: boolean, probe: ProbeAddress,
  { omitLiveAddressFromLog = false, access = '' as '' | 'private' | 'vpn' } = {},
): Promise<AddressReport> {
  if (access) {
    r.out('default_url', '');
    r.out('default_url_status', '');
    r.out('domains', '[]');
    const message = access === 'vpn' ? 'VPN-only access. See Network → Access in Opsbay.'
      : 'Private access. For an enabled private service, see Resources → Service endpoint in Opsbay.';
    r.log(message);
    return { summary: [`- **Access** ${message}`] };
  }
  let unavailable = false;
  const entries: { address: Address; hostname: string; isDefault: boolean; check: boolean }[] = [];
  if (typeof appId === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(appId)) {
    const response = await api.request('GET', `/api/v1/apps/${appId}/environments/${encodeURIComponent(environment)}/routes?redirectLimit=0`,
      undefined, { timeoutMs: 8000, soft: true });
    const routes = dataOf(response).routes;
    if (response.status === 200 && Array.isArray(routes)) {
      const seen = new Set<string>();
      for (const row of routes) {
        if (!record(row) || row.access !== 'public' || row.path !== '/' || !record(row.target)) continue;
        const kind = row.addressKind ?? row.kind;
        const isDefault = kind === 'platform' || ((kind === 'pr' || kind === 'pr_preview') && row.target.service === 'stable');
        if (!isDefault && kind !== 'domain' && kind !== 'custom_domain') continue;
        const hostname = hostnameOf(row.host);
        if (!hostname || seen.has(hostname)) continue;
        seen.add(hostname);
        const cert = record(row.certificate) ? row.certificate.state : undefined;
        let status: AddressStatus = 'not_checked';
        if (cert === 'awaiting_dns') {
          const issued = record(row.certificate) && typeof row.certificate.readyAt === 'string' && Number.isFinite(Date.parse(row.certificate.readyAt));
          status = issued ? 'ready_for_cutover' : 'waiting_for_dns';
        }
        else if (cert === 'pending') status = 'waiting_for_certificate';
        else if (cert === 'error') status = 'certificate_error';
        else if (row.served !== 'committed' || (!isDefault && cert !== 'active')) status = 'route_pending';
        else if (row.target.service === 'staged') status = 'staged';
        entries.push({
          address: { url: `https://${hostname}/`, status }, hostname, isDefault,
          check: checkHttps && status === 'not_checked' && row.target.type === 'app' && row.target.service === 'stable',
        });
      }
    } else {
      unavailable = true;
      r.log('Could not load environment addresses. Check Domains in Opsbay.');
      const requestId = requestIdOf(response);
      if (requestId) r.log(supportIdLine(requestId));
    }
  }

  const checks = entries.filter((entry) => entry.check);
  if (checks.length) {
    r.log('Checking HTTPS for the environment addresses');
    const deadline = AbortSignal.timeout(8000);
    for (let start = 0; start < checks.length && !deadline.aborted; start += 6) {
      await Promise.all(checks.slice(start, start + 6).map(async ({ address, hostname }) => {
        const result = await probe(hostname, deadline).catch((): ProbeResult => ({ status: 'https_unavailable' }));
        address.status = result.status;
        if ('httpStatus' in result) address.http_status = result.httpStatus;
      }));
    }
  }

  const primary = entries.find((entry) => entry.isDefault)?.address;
  const domains = entries.filter((entry) => !entry.isDefault).map((entry) => entry.address);
  r.out('default_url', primary?.url ?? '');
  r.out('default_url_status', primary?.status ?? '');
  r.out('domains', JSON.stringify(domains));

  if (unavailable) return { summary: ['- **Addresses** Could not load them. Check **Domains** in Opsbay.'] };

  const live = primary?.status === 'live' ? primary : domains.find((address) => address.status === 'live');
  const liveAddress = live?.http_status === undefined ? undefined : { url: live.url, httpStatus: live.http_status };
  const omittedUrl = omitLiveAddressFromLog ? liveAddress?.url : undefined;
  const summary: string[] = [];
  const status = (address: Address) => statusLabels[address.status] + (address.http_status ? ` (HTTP ${address.http_status})` : '');
  const link = (address: Address) => `[${address.url}](<${address.url}>) · ${status(address)}`;
  if (primary) {
    if (primary.url !== omittedUrl) r.log(`Default address  ${primary.url} · ${status(primary)}`);
    summary.push(`- **Default address** ${link(primary)}`);
  }
  if (domains.length) {
    if (domains.some((address) => address.url !== omittedUrl)) r.log('Your domains');
    summary.push('- **Your domains**');
    for (const address of domains) {
      if (address.url !== omittedUrl) r.log(`  ${address.url} · ${status(address)}`);
      summary.push(`  - ${link(address)}`);
    }
  }
  return liveAddress ? { summary, liveAddress } : { summary };
}
