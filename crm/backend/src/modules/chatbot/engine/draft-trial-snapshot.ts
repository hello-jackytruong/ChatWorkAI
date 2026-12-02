import { rows, sql } from '../catalog/db.js';
import type { KnowledgeScope } from '../catalog/scope.js';
import type { AssistantFields } from '../catalog/service.js';
import type { BotConfig, PolicyContext } from '../policy.js';
import { loadBot, scopedSql } from '../store.js';
import type { RunRow } from './store.js';

export type DraftTrialSnapshot = {
  botId: string;
  botRevision: number;
  assistantId: string;
  draftRevision: number;
  draft: AssistantFields;
  config: BotConfig;
  documentVersions: string[];
  lessonVersions: { id: string; revision: number }[];
  context: Omit<PolicyContext, 'now'> & { now: string };
};

type TrialLocation = Pick<RunRow, 'orgId' | 'assistantId' | 'accountId' | 'threadId' | 'originalThreadId'>;
export function draftScope(run: TrialLocation, snapshot: DraftTrialSnapshot): KnowledgeScope {
  const { orgId, assistantId, accountId, threadId, originalThreadId } = run;
  return {
    orgId, assistantId, accountId, threadId, originalThreadId,
    documentIds: snapshot.config.documentIds, versionIds: snapshot.documentVersions,
    lessonVersions: snapshot.lessonVersions,
  };
}

export async function recordedDraftTrial(run: RunRow) {
  const [trial] = await rows<{ snapshot: DraftTrialSnapshot }>(sql`
    SELECT job.draft_snapshot snapshot FROM chatbot_replay_operations job
    JOIN chatbot_runs r ON r.org_id=job.org_id AND r.batch_id='async-replay/' || job.id
      AND r.principal_id=job.principal_id AND r.origin_id=job.origin_id
    WHERE job.kind='draft' AND r.kind='draft_trial' AND r.org_id=${run.orgId} AND r.id=${run.id}`);
  const snapshot = trial?.snapshot;
  if (!snapshot || snapshot.assistantId !== run.assistantId || snapshot.botId !== run.botId || snapshot.botRevision !== run.botRevision)
    return null;
  return snapshot;
}

export async function draftTrialSourcePolicy(run: RunRow) {
  const snapshot = await recordedDraftTrial(run);
  if (!snapshot || !run.accountId) return null;
  const bot = await loadBot(scopedSql, run.orgId, snapshot.botId, false, true);
  if (!bot || bot.assistantId !== snapshot.assistantId || !bot.accountIds.includes(run.accountId)) return null;
  return { scope: draftScope(run, snapshot) };
}
