import { describe, expect, it } from 'vitest';
import {
  evaluatePolicy,
  parseConfig,
  validateChange,
  type PolicyContext,
} from '../src/modules/chatbot/policy.js';

const dm: PolicyContext = {
  accountId: 'nick',
  chatId: '42',
  group: false,
  mentioned: false,
  labels: [],
  now: new Date('2026-12-01T17:05:00Z'),
  timezone: '+07:00',
  enabled: true,
  mode: 'draft',
  hold: false,
};
const policy = (config: unknown = {}, ctx: Partial<PolicyContext> = {}) =>
  evaluatePolicy(parseConfig(config), { ...dm, ...ctx });
const ref = { accountId: 'nick', chatId: '42' };
describe('channel reply policy', () => {
  it('provides contextual defaults when an existing bot enables ordered replies through the API', () => {
    expect(parseConfig({ actionPlanning: 'ordered' })).toMatchObject({
      actionPlanning: 'ordered', replyBehavior: { splitMode: 'single' },
    });
    expect(parseConfig({ actionPlanning: 'legacy' }).replyBehavior).toBeUndefined();
  });
  it('defaults to DM plus selected groups, requires a real mention in selected groups', () => {
    expect(policy().decision).toBe('reply');
    expect(policy({}, { group: true, mentioned: true }).decision).toBe('silent');
    expect(policy({ groups: [ref] }, { group: true }).reason).toBe('not_mentioned');
    expect(policy({ groups: [ref] }, { group: true, mentioned: true }).decision).toBe('reply');
    expect(policy({ groups: [ref], replyWhen: 'auto' }, { group: true }).decision).toBe('judge');
    expect(policy({ groups: [ref] }, { group: true, mentioned: true, accountId: 'other' }).decision).toBe(
      'silent',
    );
  });
  it('enforces human takeover, scope and blocked chats above exceptions', () => {
    const config = {
      audience: 'chon',
      exceptions: [{ ...ref, permission: 'read_docs', waitSeconds: 0 }],
      skipLabels: ['Gia đình'],
    };
    expect(policy(config, { labels: ['Gia dinh'] })).toMatchObject({
      decision: 'reply',
      permission: 'read_docs',
      waitSeconds: 0,
    });
    expect(policy(config, { mode: 'human' }).decision).toBe('silent');
    expect(policy(config, { hold: true }).decision).toBe('silent');
    expect(policy({ ...config, blocked: [ref] }).decision).toBe('silent');
    expect(policy({ ...config, permission: 'full' }).decision).toBe('silent');
    expect(policy({ skipLabels: ['Gia đình'] }, { labels: ['GIA DINH'] }).decision).toBe('silent');
    expect(policy({ skipLabels: ['a'] }, { labels: null }).decision).toBe('silent');
  });
  it('evaluates overnight shifts in the organization timezone, excludes the end', () => {
    const hours = { startTime: '22:00', endTime: '02:00' };
    expect(policy(hours).decision).toBe('reply');
    expect(policy(hours, { now: new Date('2026-12-01T19:00:00Z') }).decision).toBe('silent');
    expect(policy(hours, { timezone: 'Asia/Ho_Chi_Minh' }).decision).toBe('reply');
  });
  it('rejects malformed settings and widening scope without acknowledgement', () => {
    for (const bad of [
      { audience: '*' },
      { waitSeconds: 61 },
      { holdMinutes: -1 },
      { startTime: '18:00' },
      { mode: 'oops' },
      {
        exceptions: [
          { ...ref, permission: 'full' },
          { ...ref, permission: 'write' },
        ],
      },
    ]) {
      expect(() => parseConfig(bad)).toThrow();
    }
    const before = parseConfig({}),
      after = parseConfig({ audience: 'all' });
    expect(() => validateChange(before, after, false, false)).toThrow();
    expect(() => validateChange(after, after, false, false)).not.toThrow();
    const higher = parseConfig({ exceptions: [{ ...ref, permission: 'write' }] });
    expect(() => validateChange(before, higher, true, false)).toThrow();
  });
});
