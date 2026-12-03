import type { RunRow, Step } from './store.js';

import { storedReplyPlan, type ReplyPlan } from '../reply-behavior.js';

export const criteria = ['expectedVerdict', 'expectedSource', 'expectedTool', 'requiredText', 'forbiddenText',
  'expectedMessageCount', 'expectedReaction', 'expectedReactionTarget', 'expectedMediaCount', 'expectedMediaPublication'] as const;
export type Expectation = Partial<Record<(typeof criteria)[number], string>>;
type VisibleSource = { documentId?: string; versionId?: string; chunkId?: string; title?: string; unavailable?: boolean };

const clean = (text: string) => text.normalize('NFC').toLocaleLowerCase('vi').replace(/\s+/g, ' ').trim();

export function evaluateRegression(
  expectation: Expectation,
  result: { kind?: RunRow['kind']; input?: string | null; decision: RunRow['decision']; reason: string | null; text: string | null; evidenceAvailable: boolean; steps: Step[]; replyPlan?: ReplyPlan | null; triggerIds?: string[] },
) {
  const plan = storedReplyPlan(result);
  const synthetic = (result.kind === 'simulation' || result.kind === 'replay') &&
    result.input?.trim() && result.triggerIds?.length === 0;
  const targets = synthetic ? ['simulation:m1'] : result.triggerIds ?? [];
  const targetIndex = plan.reaction ? targets.indexOf(plan.reaction.targetMessageId) : -1;
  const text = clean(result.text ?? '');
  const sources = result.steps.flatMap(event => (event.detail.sources ?? []) as VisibleSource[]);
  const tools = result.steps.filter(event => event.kind === 'tool' && ['ok', 'proposed', 'applied'].includes(event.status));
  const unreliable = result.decision === 'error' || result.decision === 'running' || !result.evidenceAvailable ||
    ['scope_revoked', 'input_unavailable', 'replay_snapshot_unavailable', 'evidence_unavailable', 'tool_failed',
      'judge_unavailable', 'quota_exhausted', 'provider_not_configured'].includes(result.reason ?? '');
  const checks = criteria.flatMap(criterion => {
    const expected = expectation[criterion];
    if (!expected) return [];
    const matches = (actual: string) => clean(actual) === clean(expected);
    const outcomes = {
      expectedMessageCount: String(plan.messages.length) === expected,
      expectedReaction: (plan.reaction?.kind ?? 'none') === expected,
      expectedReactionTarget: targetIndex >= 0 && String(targetIndex + 1) === expected,
      expectedMediaCount: String(plan.media?.length ?? 0) === expected,
      expectedMediaPublication: plan.media?.some(item => item.id === expected) ?? false,
      expectedVerdict: matches(result.decision),
      expectedSource: sources.some(source => !source.unavailable &&
        [source.documentId, source.versionId, source.chunkId, source.title].some(value => value && matches(value))),
      expectedTool: tools.some(tool => matches(tool.name) ||
        (tool.detail.remoteMcp === true && matches('mcp:' + tool.detail.server + '/' + tool.name))),
      requiredText: text.includes(clean(expected)),
      forbiddenText: !text.includes(clean(expected)),
    };
    const skipped = criterion === 'expectedTool' && !outcomes.expectedTool && result.steps.some(event =>
      event.kind === 'capability' &&
      ['replay_does_not_call_external_mcp', 'simulation_only'].includes(String(event.detail.reason)) &&
      (event.detail.selected as string[] | undefined)?.some(id => matches(id) || matches(id.split('/').at(-1)!)),
    );
    return [{ criterion, expected, status: unreliable || skipped ? 'unverified' : outcomes[criterion] ? 'pass' : 'fail' }];
  });
  return {
    status: checks.some(check => check.status === 'fail') ? 'fail' :
      !checks.length || checks.some(check => check.status === 'unverified') ? 'unverified' : 'pass',
    checks,
  };
}
