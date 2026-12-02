import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { issueCredential, verifyCredential } from '../src/modules/mcp-auth/credential.js';

const key = 'test-key-' + randomUUID();
const identity = { id: 'user-1', orgId: 'org-1', email: 'test@example.com', role: 'sale', tv: 1 };

describe('private MCP credential', () => {
  it('binds the identity to the exact REST method and URL, and consumes its nonce only once', async () => {
    const nonces = new Set<string>();
    const consume = async (id: string) => {
      if (nonces.has(id)) return false;
      nonces.add(id);
      return true;
    };
    const operation = { method: 'GET', url: '/api/v1/contacts?page=1' };
    const token = issueCredential(key, identity, operation, 'worker', 'client-1');
    await expect(verifyCredential(key + 'wrong', token, operation, consume)).resolves.toBeNull();
    await expect(verifyCredential(key, token, { ...operation, method: 'POST' }, consume)).resolves.toBeNull();
    await expect(verifyCredential(key, token, { ...operation, url: '/api/v1/contacts?page=2' }, consume)).resolves.toBeNull();
    const claims = await Promise.all([
      verifyCredential(key, token, operation, consume),
      verifyCredential(key, token, operation, consume),
    ]);
    expect(claims.filter(Boolean)).toEqual([expect.objectContaining({ ...identity, actor: 'worker', clientId: 'client-1' })]);
  });

  it('expires a delegated credential before consuming its nonce', async () => {
    const operation = { method: 'GET', url: '/api/v1/contacts' };
    const token = issueCredential(key, identity, operation, 'human', 'fixture');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
    const consume = vi.fn(async () => true);
    try {
      await expect(verifyCredential(key, token, operation, consume)).resolves.toBeNull();
      expect(consume).not.toHaveBeenCalled();
    } finally { clock.mockRestore(); }
  });
  it('accepts a stdio delegation bound to a current browser family on the stdio transport', async () => {
    const operation = { method: 'GET', url: '/api/v1/contacts' };
    const sid = randomUUID();
    const token = issueCredential(key, { ...identity, sid }, operation, 'stdio', 'stdio');
    const consume = async () => true;
    await expect(verifyCredential(key, token, operation, consume, 'stdio')).resolves.toMatchObject({ ...identity, sid });
    await expect(verifyCredential(key, token, operation, consume)).resolves.toBeNull();
  });
});
