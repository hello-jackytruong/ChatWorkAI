import { describe, it, expect } from 'vitest';
import { computeHmacHex } from '../../src/shared/security/hmac.js';
import { verifyWebhook } from '../../src/modules/integrations/facebook-leadads/fb-adapter.js';

const SECRET = 'test-secret';
const BODY = JSON.stringify({ event: 'order', id: 123 });

describe('FB verifyWebhook (refactor dùng util chung)', () => {
  it("'sha256=<hex>' đúng -> true", () => {
    const sig = 'sha256=' + computeHmacHex(BODY, SECRET);
    expect(verifyWebhook(BODY, sig, SECRET)).toBe(true);
  });
  it('thiếu prefix sha256= -> false', () => {
    expect(verifyWebhook(BODY, computeHmacHex(BODY, SECRET), SECRET)).toBe(false);
  });
});
