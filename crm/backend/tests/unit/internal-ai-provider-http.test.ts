import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { providerFetch, validateProviderBaseUrl } from '../../src/modules/ai/providers/provider-http.js';

const mocks = vi.hoisted(() => ({ lookup: vi.fn(), request: vi.fn(), connect: vi.fn(), fetch: vi.fn() }));
vi.mock('node:dns', () => ({ lookup: mocks.lookup }));
vi.mock('node:https', () => ({ request: mocks.request }));
const input = { headers: { Authorization: 'Bearer unit-fixture' }, signal: AbortSignal.timeout(1_000) };

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal('fetch', mocks.fetch);
  mocks.request.mockImplementation((url, options, receive) => {
    const req = Object.assign(new EventEmitter(), {
      end() {
        options.lookup(url.hostname, { family: 0 }, (err: Error | null, address: string, family: number) => {
          if (err) { req.emit('error', err); return; }
          mocks.connect(address, family);
          const res = Object.assign(new PassThrough(), { statusCode: 200 });
          receive(res);
          res.end('{"models":[]}');
        });
      },
    });
    return req;
  });
});

afterEach(() => vi.unstubAllGlobals());

it('rejects a custom endpoint when any DNS result is private, before opening the connection', async () => {
  mocks.lookup.mockImplementation((_host, _options, cb) => cb(null, [
    { address: '93.184.215.7', family: 4 }, { address: '::ffff:a9fe:a9fe', family: 6 },
  ]));
  await expect(providerFetch('https://provider.example.test/v1/models', input)).rejects.toMatchObject({ code: 'AI_ENDPOINT_INVALID' });
  expect(mocks.connect).not.toHaveBeenCalled();
  expect(mocks.fetch).not.toHaveBeenCalled();
});

it('connects custom public endpoints with the checked address and preserves trusted deployment proxies', async () => {
  mocks.lookup.mockImplementation((_host, _options, cb) => cb(null, [{ address: '93.184.215.7', family: 4 }]));
  const models = await providerFetch('https://provider.example.test/v1/models', input);
  expect(await models.json()).toEqual({ models: [] });
  expect(mocks.connect).toHaveBeenCalledWith('93.184.215.7', 4);
  const configured = 'http://127.0.0.1:5617/company-proxy';
  expect(validateProviderBaseUrl(configured, configured)).toBe(configured);
  expect(() => validateProviderBaseUrl(configured)).toThrow();
  mocks.fetch.mockResolvedValue(new Response('{}'));
  await providerFetch(`${configured}/v1/models`, input, configured);
  expect(mocks.fetch).toHaveBeenCalledWith(`${configured}/v1/models`, { ...input, redirect: 'error' });
  await expect(providerFetch('http://127.0.0.1:5617/another-prefix/v1/models', input, configured)).rejects.toMatchObject({ code: 'AI_ENDPOINT_INVALID' });
  expect(mocks.fetch).toHaveBeenCalledTimes(1);
});
