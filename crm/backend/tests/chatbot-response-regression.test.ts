import { expect, it } from 'vitest';
import { evaluateRegression } from '../src/modules/chatbot/engine/regression.js';

it('distinguishes reaction-only, wrong target and silent for the same empty answer', () => {
  const actual = { decision: 'reply' as const, reason: 'closing_ack', text: '', steps: [], evidenceAvailable: true,
    triggerIds: ['first', 'second'], replyPlan: { version: 1 as const, messages: [], reaction: { kind: 'heart' as const, targetMessageId: 'second' } } };
  expect(evaluateRegression({ expectedMessageCount: '0', expectedReaction: 'heart', expectedReactionTarget: '2' }, actual).status).toBe('pass');
  expect(evaluateRegression({ expectedReactionTarget: '1' }, actual).status).toBe('fail');
  expect(evaluateRegression({ expectedReaction: 'none' }, actual).status).toBe('fail');
  expect(evaluateRegression({ expectedReaction: 'heart' }, { ...actual, evidenceAvailable: false }).status).toBe('unverified');
});

it('resolves the simulated first message only for free-text previews and their replays', () => {
  const preview = {
    kind: 'replay' as const, input: 'Ok', decision: 'reply' as const, reason: 'closing_ack',
    text: '', steps: [], triggerIds: [], evidenceAvailable: true,
    replyPlan: { version: 1 as const, messages: [], reaction: { kind: 'like' as const, targetMessageId: 'simulation:m1' } },
  };
  const expected = { expectedReactionTarget: '1' };
  expect(evaluateRegression(expected, preview).status).toBe('pass');
  expect(evaluateRegression(expected, {...preview, kind:'simulation'}).status).toBe('pass');
  expect(evaluateRegression({expectedReactionTarget:'2'},preview).status).toBe('fail');
  expect(evaluateRegression(expected, {...preview, kind:'customer'}).status).toBe('fail');
  expect(evaluateRegression(expected, {...preview, input:null}).status).toBe('fail');
  expect(evaluateRegression(expected, {...preview, triggerIds:['actual-inbound']}).status).toBe('fail');
});
