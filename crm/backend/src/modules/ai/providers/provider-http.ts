import { lookup } from 'node:dns';
import { request, type RequestOptions } from 'node:https';
import { isIP } from 'node:net';
import { assertSafeOutboundUrl } from '../../../shared/utils/ssrf-guard.js';
import { AiError } from '../ai-errors.js';

function parseProviderBaseUrl(raw: string): URL {
  try {
    const url = new URL(raw);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new AiError('AI_ENDPOINT_INVALID');
    }
    url.hostname = url.hostname.replace(/\.$/, '');
    return url;
  } catch {
    throw new AiError('AI_ENDPOINT_INVALID');
  }
}

function normalize(url: URL) {
  return url.toString().replace(/\/+$/, '');
}

export function validateProviderBaseUrl(raw: string, deploymentBaseUrl?: string): string {
  const url = parseProviderBaseUrl(raw);
  const normalized = normalize(url);
  // Environment values are deployment-controlled, including intentionally private proxy endpoints.
  if (deploymentBaseUrl && normalized === normalize(parseProviderBaseUrl(deploymentBaseUrl))) return normalized;
  const hostname = url.hostname;
  try {
    assertSafeOutboundUrl(normalized);
  } catch {
    throw new AiError('AI_ENDPOINT_INVALID');
  }
  if (url.port || isIP(hostname.replace(/^\[|\]$/g, '')) || !hostname.includes('.') ||
      /(?:^|\.)(localhost|local|internal|lan|home\.arpa)$/.test(hostname)) {
    throw new AiError('AI_ENDPOINT_INVALID');
  }
  return normalized;
}

function deploymentTarget(url: URL, baseUrl: string | undefined) {
  if (!baseUrl) return false;
  const candidate = parseProviderBaseUrl(baseUrl);
  return candidate.origin === url.origin && url.pathname.startsWith(candidate.pathname.replace(/\/+$/, '') + '/');
}

function publicAddress(address: string, family: number): boolean {
  if (family === 6) {
    // Globally routed unicast, excluding embedded IPv4 and special-purpose prefixes.
    return /^[23]/i.test(address) && !/^(2001:|2002:|3fff:)/i.test(address);
  }
  if (family !== 4) return false;
  const [a, b, c] = address.split('.').map(Number);
  return a > 0 && a < 224 && a !== 10 && a !== 127 &&
    !(a === 100 && b >= 64 && b <= 127) && !(a === 169 && b === 254) &&
    !(a === 172 && b >= 16 && b <= 31) &&
    !(a === 192 && (b === 168 || b === 0 && (c === 0 || c === 2) || b === 88 && c === 99)) &&
    !(a === 198 && (b === 18 || b === 19 || b === 51 && c === 100)) &&
    !(a === 203 && b === 0 && c === 113);
}

/** Custom endpoints are DNS-checked in the actual socket lookup. Redirects are never followed. */
export async function providerFetch(raw: string, input: { method?: string; headers: Record<string, string>; body?: string; signal: AbortSignal }, deploymentBaseUrl?: string): Promise<Response> {
  const url = new URL(raw);
  if (url.username || url.password || url.hash) throw new AiError('AI_ENDPOINT_INVALID');
  if (deploymentTarget(url, deploymentBaseUrl)) return fetch(raw, { ...input, redirect: 'error' });
  validateProviderBaseUrl(url.origin);

  return new Promise((resolve, reject) => {
    const headers = input.body === undefined ? input.headers : { ...input.headers, 'Content-Length': Buffer.byteLength(input.body) };
    const options: RequestOptions & { autoSelectFamily: boolean } = {
      method: input.method, headers, signal: input.signal, agent: false, autoSelectFamily: false,
      lookup(hostname, options, callback) {
        lookup(hostname, { all: true, family: options.family }, (error, addresses) => {
          if (error || !addresses.length || addresses.some(({ address, family }) => !publicAddress(address, family))) {
            callback(Object.assign(new Error('Unsafe provider address'), { code: 'AI_ENDPOINT_INVALID' }), '', 0);
            return;
          }
          const [address] = addresses;
          callback(null, address.address, address.family);
        });
      },
    };
    const req = request(url, options, (res) => {
      const status = res.statusCode ?? 502;
      if (status < 200 || status >= 300) {
        res.destroy();
        reject(new AiError('AI_PROVIDER_UNAVAILABLE'));
        return;
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      res.on('error', reject);
      res.on('data', (chunk: Buffer) => {
        bytes += chunk.byteLength;
        if (bytes > 4 * 1024 * 1024) {
          res.destroy(new AiError('AI_PROVIDER_UNAVAILABLE'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => resolve(new Response(Buffer.concat(chunks), { status: 200 })));
    });
    req.on('error', reject);
    req.end(input.body);
  });
}
