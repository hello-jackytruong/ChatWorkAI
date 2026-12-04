import { lookup } from 'node:dns';
import { request, type RequestOptions } from 'node:https';
import { isIP } from 'node:net';
import { assertSafeOutboundUrl } from './ssrf-guard.js';

export function validatePublicHttpsUrl(input: string): URL {
  const url = assertSafeOutboundUrl(input);
  url.hostname = url.hostname.replace(/\.$/, '');
  if (url.username || url.password || url.port || url.hash ||
      isIP(url.hostname.replace(/^\[|\]$/g, '')) || !url.hostname.includes('.') ||
      /(?:^|\.)(localhost|local|internal|lan|home\.arpa)$/.test(url.hostname)) {
    throw new Error('Invalid public HTTPS destination');
  }
  return url;
}

function isPublicAddress(address: string, family: number): boolean {
  if (family === 6) return /^[23]/i.test(address) && !/^(2001:|2002:|3fff:)/i.test(address);
  if (family !== 4) return false;
  const [a, b, c] = address.split('.').map(Number);
  return a > 0 && a < 224 && a !== 10 && a !== 127 &&
    !(a === 100 && b >= 64 && b <= 127) && !(a === 169 && b === 254) &&
    !(a === 172 && b >= 16 && b <= 31) &&
    !(a === 192 && (b === 168 || b === 0 && (c === 0 || c === 2) || b === 88 && c === 99)) &&
    !(a === 198 && (b === 18 || b === 19 || b === 51 && c === 100)) &&
    !(a === 203 && b === 0 && c === 113);
}

export const lookupPublicAddress: NonNullable<RequestOptions['lookup']> = (hostname, options, callback) => {
  lookup(hostname, { all: true, family: options.family }, (error, addresses) => {
    if (error || !addresses.length) return callback(error ?? new Error('No destination address'), '', 0);
    if (addresses.some(({ address, family }) => !isPublicAddress(address, family))) {
      return callback(Object.assign(new Error('Invalid destination address'), { code: 'ECONNECTBLOCKED' }), '', 0);
    }
    callback(null, addresses[0].address, addresses[0].family);
  });
};

export async function postPublicHttps(
  destination: string,
  headers: Record<string, string>,
  body: string,
): Promise<{ status: 'blocked' | 'accepted' | 'delivered' | 'failed' }> {
  let url: URL;
  try {
    url = validatePublicHttpsUrl(destination);
  } catch {
    return { status: 'blocked' };
  }
  return new Promise((resolve) => {
    const options: RequestOptions & { autoSelectFamily: boolean } = {
      agent: false, autoSelectFamily: false, method: 'POST',
      headers: { ...headers, 'Content-Length': Buffer.byteLength(body) },
      signal: AbortSignal.timeout(10_000),
      lookup: lookupPublicAddress,
    };
    const req = request(url, options, (response) => {
      const status = response.statusCode ?? 0;
      resolve({ status: status === 202 ? 'accepted' : status >= 200 && status < 300 ? 'delivered' : 'failed' });
      response.destroy();
    });
    req.on('error', (error: NodeJS.ErrnoException) => resolve({ status: error.code === 'ECONNECTBLOCKED' ? 'blocked' : 'failed' }));
    req.end(body);
  });
}
