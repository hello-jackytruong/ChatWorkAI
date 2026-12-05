import { ref } from 'vue';
import { api } from './index';

export const chatbot = '/chatbot';
export const pathId = encodeURIComponent;
export function errorText(error: unknown) {
  const e = error as { response?: { status?: number; data?: { error?: string; message?: string } } };
  return (
    e.response?.data?.message ||
    e.response?.data?.error ||
    (e.response?.status === 409
      ? 'Dữ liệu đã thay đổi. Hãy tải lại phiên bản mới.'
      : 'Không thể hoàn tất. Vui lòng thử lại.')
  );
}
export function useOperation() {
  const busy = ref(false),
    error = ref(''),
    notice = ref('');
  async function run(action: () => Promise<void>) {
    if (busy.value) return;
    busy.value = true;
    error.value = notice.value = '';
    try {
      await action();
    } catch (err) {
      error.value = errorText(err);
    } finally {
      busy.value = false;
    }
  }
  return { busy, error, notice, run };
}
export async function items<T>(resource: string, params?: Record<string, string>) {
  return (await api.get<{ items: T[] }>(chatbot + resource, { params })).data.items;
}
/** PostgreSQL catalog collections expose bounded pages. Editors need all available IDs for pinned selections. */
export async function catalogItems<T>(resource: string, params?: Record<string, string>) {
  const result: T[] = [];
  const limit = 100;
  for (let offset = 0; ; offset += limit) {
    const page = await items<T>(resource, { ...params, offset: String(offset), limit: String(limit) });
    result.push(...page);
    if (page.length < limit) return result;
  }
}
export interface Assistant {
  id: string;
  name: string;
  role: string;
  prompt: string;
  avatar: string;
  provider: string;
  model: string;
  reasoning: string;
  skillRevisionIds: string[];
  toolAllowlist: string[];
  customerProfiles?: boolean;
  maxModelCalls?: number | null;
  maxToolCalls?: number | null;
  permission?: Permission | null;
  documentIds?: string[] | null;
  mcpToolIds?: string[] | null;
  revision: number;
  publishedRevisionId?: string | null;
  archived?: boolean;
}
export interface Skill {
  id: string;
  name: string;
  description: string;
  instructions: string;
  enabled: boolean;
  revision: number;
  revisionId: string;
}
export interface Provider {
  id: string;
  name: string;
  hasKey: boolean;
  models: { id: string; reasoning: string[]; tools: string[] }[];
}
export interface Account {
  id: string;
  name: string;
  status: string;
  boundBotId: string | null;
}
export type Mode = 'human' | 'draft' | 'auto';
export const modes: Record<Mode, string> = {
  human: 'Nhân viên',
  draft: 'Bot soạn nháp',
  auto: 'Bot tự trả lời',
};
export type Permission = 'suggest' | 'read_docs' | 'write' | 'full';
export const permissions: Record<Permission, string> = {
  suggest: 'Chỉ gợi ý',
  read_docs: 'Đọc tài liệu',
  write: 'Ghi CRM',
  full: 'Đầy đủ nghiệp vụ CRM',
};
export type Peer = { accountId: string; chatId: string; name?: string };
export type Exception = Peer & { permission?: Permission; waitSeconds?: number | null };
export type ReplyAction = 'silent' | 'heart' | 'like' | 'split';
export interface ReplyBehavior {
  allowClosingSilence: boolean;
  reactionsEnabled: boolean;
  splitMode: 'single' | 'contextual';
  maxMessages: number;
  aliases: Record<ReplyAction, string>;
}
type PlanProjection = {
  messages: string[];
  reaction: { kind: 'heart' | 'like'; targetMessageId: string } | null;
  media?: ReplyMedia[];
};
export interface LegacyReplyPlan extends PlanProjection {
  version: 1 | 2;
}
export type OrderedReplyAction = { ref: string } & (
  | { type: 'text'; text: string; relatedMedia?: string[]; afterDelivery?: boolean }
  | { type: 'image' | 'album' | 'file'; items: ReplyMedia[] }
  | { type: 'reaction'; kind: 'heart' | 'like'; targetMessageId: string }
);
export interface OrderedReplyPlan extends PlanProjection {
  version: 3;
  actions: OrderedReplyAction[];
  attachmentOnly?: true;
}
export type ReplyPlan = LegacyReplyPlan | OrderedReplyPlan;
export type DraftReplyApproval = LegacyReplyPlan | {
  version: 3;
  actions: { ref: string; text?: string }[];
};
export interface ReplyMedia {
  id: string;
  assetId: string;
  version: string;
  kind: 'image' | 'file';
  name: string;
  group?: string;
  requiredTogether?: boolean;
  previewPath?: string;
}
export interface ReplyTarget { id: string; text: string | null }
export interface Policy {
  replyBehavior?: ReplyBehavior;
  actionPlanning?: 'legacy' | 'ordered';
  mediaSuggestions?: boolean;
  mediaAutoPurposes?: string[];
  audience: 'all' | 'nhom' | 'chon';
  automateGroups?: boolean;
  routingPriority?: number;
  defaultForNick?: boolean;
  documentIds?: string[] | null;
  toolIds?: string[] | null;
  replyWhen: 'mention' | 'auto' | 'always';
  permission: Permission;
  people: Peer[];
  groups: Peer[];
  blocked: Peer[];
  exceptions: Exception[];
  skipLabels: string[];
  startTime: string | null;
  endTime: string | null;
  holdMinutes: number | null;
  waitSeconds: number | null;
  typing: boolean;
  acceptFriends: boolean;
  escalatePrivate: boolean | null;
  staffContact: Peer | null;
  bellGapMinutes: number | null;
}
export interface Bot {
  id: string;
  name: string;
  avatar?: string;
  assistantId: string;
  accountIds: string[];
  enabled: boolean;
  revision: number;
  mode: Mode;
  config: Policy;
}
export interface Source {
  id: string;
  title: string;
  assistantId?: string;
  accountId?: string;
  threadId?: string;
  versionId: string;
  revision: number;
  state: string;
  error?: string;
}
export interface Chunk {
  chunkId: string;
  locator: unknown;
  text: string;
}
export interface Lesson {
  id: string;
  kind: 'fact' | 'method' | 'policy';
  text: string;
  state: string;
  revision: number;
  assistantId?: string;
  accountId?: string;
  threadId?: string;
  runId?: string;
  draftId?: string;
}
export interface RunStep {
  kind: string;
  name: string;
  status: string;
  detail: unknown;
  createdAt?: string;
}
export interface HistoryConversation {
  id: string;
  key: string;
  title: string;
  kind: string;
  threadId: string | null;
  accountName: string | null;
  createdAt: string;
  runCount: number;
  decision: string;
}
export interface Run {
  id: string;
  kind: string;
  assistantId?: string;
  revisionId?: string;
  botId?: string;
  accountId?: string;
  threadId?: string;
  sessionId?: string;
  mode?: Mode;
  permission?: Permission;
  deliveryStatus?: string | null;
  replyPlan?: ReplyPlan | null;
  decision: string;
  reason?: string;
  createdAt?: string;
  text?: string;
  input?: string;
  steps?: RunStep[];
  model?: string;
  provider?: string;
  reasoning?: string;
  triggerIds?: string[];
  inputs?: { id: string; senderType: string; content: string | null }[];
  evidenceAvailable?: boolean;
  botRevision?: number;
  draft?: {
    id: string;
    originalText: string | null;
    originalPlan?: ReplyPlan | null;
    replyPlan?: ReplyPlan | null;
    text: string | null;
    status: string;
    revision: number;
    approvedBy?: string | null;
  } | null;
  deliveries?: {
    kind?: string;
    position?: number;
    actionType?: 'text' | 'reaction' | 'image_album' | 'file';
    media?: { expected: number; confirmed: number; missing: number; delivered: number; read: number; names?: string[] };
    reactionKind?: 'like' | 'heart' | null;
    targetMessageId?: string | null;
    targetText?: string | null;
    status: string;
    text: string | null;
    remoteId: string | null;
    deliveredAt?: string;
    readAt?: string;
    messageId: string | null;
    approvedBy?: string | null;
  }[];
  operations?: { id: string; tool: string; status: string; detail: unknown }[];
}
export function details(value: unknown): string {
  if (value == null) return '';
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}
export function dateLabel(value?: string) {
  return value
    ? new Intl.DateTimeFormat('vi-VN', { dateStyle: 'short', timeStyle: 'short' }).format(new Date(value))
    : '';
}
export const stateNames: Record<string, string> = {
  draft: 'Bản nháp',
  ready: 'Sẵn sàng',
  published: 'Đã xuất bản',
  active: 'Đang dùng',
  processing: 'Đang xử lý',
  failed: 'Thất bại',
  error: 'Lỗi',
  revoked: 'Đã thu hồi',
  archived: 'Đã lưu trữ',
  reply: 'Trả lời',
  silent: 'Giữ im lặng',
  needs_staff: 'Cần nhân viên',
  running: 'Đang xử lý',
  delivered: 'Đã giao',
  accepted: 'Zalo đã nhận',
  unknown: 'Chưa rõ kết quả',
  pending: 'Đang chờ',
  proposed: 'Chờ duyệt',
  notice: 'Chờ người phụ trách',
  answered: 'Đã trả lời',
  expired: 'Hết hạn',
  cancelled: 'Đã hủy',
  approved: 'Đã duyệt',
  dismissed: 'Đã bỏ',
  dispatching: 'Đang chuyển đến Zalo',
  queued: 'Đang chờ gửi',
  read: 'Đã đọc',
  stale: 'Đã hết hiệu lực',
  superseded: 'Hết hiệu lực',
};

export function runTargets(run: Run): ReplyTarget[] {
  if (run.evidenceAvailable === false) return [];
  if ((run.kind === 'simulation' || run.kind === 'replay') && run.input && run.replyPlan?.reaction?.targetMessageId === 'simulation:m1')
    return [{id:'simulation:m1',text:run.input}];
  return (run.inputs ?? []).filter(input => input.senderType === 'contact').map(input => ({id:input.id, text:input.content}));
}
