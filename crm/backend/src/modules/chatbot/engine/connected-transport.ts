import { lookup } from 'node:dns';
import { request, type RequestOptions } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { Readable } from 'node:stream';
import { assertSafeOutboundUrl } from '../../../shared/utils/ssrf-guard.js';

export function validateConnectedEndpoint(raw: string) {
  try {
    const url = assertSafeOutboundUrl(raw);
    url.hostname = url.hostname.replace(/\.$/, '');
    if (url.port || url.username || url.password || url.search || url.hash || isIP(url.hostname) ||
      !/^[a-z0-9][a-z0-9.-]*\.[a-z0-9-]+$/i.test(url.hostname) ||
      /\.(localhost|local|internal|lan|home\.arpa)$/.test(url.hostname)) throw new Error();
    return url.href;
  } catch {
    throw new Error('mcp_target_not_public');
  }
}

const nonpublicIpv6 = new BlockList();
for (const [network, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const)
  nonpublicIpv6.addSubnet(network, prefix, 'ipv6');

export function publicConnectedAddress(address: string, family: number) {
  if (isIP(address) !== family) return false;
  if (family === 6) return /^[23]/i.test(address) && !nonpublicIpv6.check(address, 'ipv6');
  if (family !== 4) return false;
  const [a, b, c] = address.split('.').map(Number);
  return a > 0 && a < 224 && a !== 10 && a !== 127 &&
    !(a === 100 && b >= 64 && b <= 127) && !(a === 169 && b === 254) &&
    !(a === 172 && b >= 16 && b <= 31) &&
    !(a === 192 && (b === 168 || b === 0 && (c === 0 || c === 2) || b === 88 && c === 99)) &&
    !(a === 198 && (b === 18 || b === 19 || b === 51 && c === 100)) &&
    !(a === 203 && b === 0 && c === 113);
}

/** Check DNS inside the socket lookup, keep normal TLS validation, and reject redirects. */
export function connectedRequest(raw: string, input: {
  method: string; headers: Record<string, string>; body?: string; signal: AbortSignal;
}): Promise<Response> {
  const url = new URL(validateConnectedEndpoint(raw));
  return new Promise((resolve, reject) => {
    const options: RequestOptions & { autoSelectFamily: boolean } = {
      method: input.method, signal: input.signal, agent: false, autoSelectFamily: false,
      headers: input.body === undefined ? input.headers : { ...input.headers, 'Content-Length': Buffer.byteLength(input.body) },
      lookup(hostname, options, callback) {
        lookup(hostname, { all: true, family: options.family }, (error, addresses) => {
          if (error || !addresses.length || addresses.some(({ address, family }) => !publicConnectedAddress(address, family))) {
            callback(new Error('mcp_target_not_public'), '', 0);
            return;
          }
          const [address] = addresses;
          callback(null, address.address, address.family);
        });
      },
    };
    const outbound = request(url, options, incoming => {
      const status = incoming.statusCode ?? 502;
      if (status < 200 || status >= 300) {
        incoming.destroy();
        reject(new Error('mcp_connection_unavailable'));
        return;
      }
      const headers = new Headers();
      for (const key of ['content-type', 'mcp-session-id']) {
        const value = incoming.headers[key];
        if (typeof value === 'string') headers.set(key, value);
      }
      const body = [204, 205].includes(status) ? null : Readable.toWeb(incoming) as ReadableStream<Uint8Array>;
      if (!body) incoming.resume();
      resolve(new Response(body, { status, headers }));
    });
    outbound.on('error', reject);
    outbound.end(input.body);
  });
}
