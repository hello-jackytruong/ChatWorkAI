import { defaultReplyBehavior, parseReplyBehavior, type ReplyBehavior } from './reply-behavior.js';
export type Mode = 'human' | 'draft' | 'auto';
export type Permission = 'suggest' | 'read_docs' | 'write' | 'full';
export type ChatRef = { accountId: string; chatId: string; name?: string };
type Exception = ChatRef & { permission?: Permission; waitSeconds: number | null };
export type BotConfig = {
  replyBehavior?: ReplyBehavior;
  actionPlanning?: 'ordered' | 'legacy';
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
  groups: ChatRef[];
  people: ChatRef[];
  blocked: ChatRef[];
  exceptions: Exception[];
  skipLabels: string[];
  startTime: string | null;
  endTime: string | null;
  waitSeconds: number | null;
  holdMinutes: number | null;
  typing: boolean;
  acceptFriends: boolean;
  escalatePrivate: boolean | null;
  staffContact: ChatRef | null;
  bellGapMinutes: number | null;
};
export type PolicyContext = {
  accountId: string;
  chatId: string;
  group: boolean;
  mentioned: boolean;
  labels: string[] | null;
  now: Date;
  timezone: string;
  enabled: boolean;
  mode: Mode;
  hold: boolean;
};
export class BotError extends Error {
  constructor(
    message: string,
    public statusCode = 422,
  ) {
    super(message);
  }
}
export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new BotError('Dữ liệu phải là một đối tượng.');
  return value as Record<string, unknown>;
}
export function word(value: unknown, max = 160) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max)
    throw new BotError('Văn bản trống hoặc quá dài.');
  return value.trim();
}
export function integer(value: unknown, max: number): number | null {
  if (value == null) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > max)
    throw new BotError('Giá trị số ngoài giới hạn.');
  return value;
}
function bool(value: unknown, fallback: boolean) {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw new BotError('Giá trị bật/tắt không hợp lệ.');
  return value;
}
function oneOf<T extends string>(value: unknown, options: readonly T[], fallback: T): T {
  if (value === undefined) return fallback;
  if (!options.includes(value as T)) throw new BotError('Giá trị lựa chọn không hợp lệ.');
  return value as T;
}
export const parseMode = (value: unknown) => oneOf<Mode>(value, ['human', 'draft', 'auto'], 'human');
const levels: Permission[] = ['suggest', 'read_docs', 'write', 'full'];
const permission = (v: unknown) => oneOf(v, levels, 'suggest');
export const limitPermission = (requested: Permission, ceiling: Permission | null | undefined) =>
  levels[Math.min(levels.indexOf(requested), levels.indexOf(ceiling ?? 'full'))];
export type AssistantResources = {
  permission?: Permission | null;
  documentIds?: string[] | null;
  mcpToolIds?: string[] | null;
  toolAllowlist?: string[];
};
export function assistantPolicy(config: BotConfig, resources: AssistantResources = {}): BotConfig {
  return {
    ...config,
    permission: resources.permission ?? config.permission,
    exceptions: resources.permission == null ? config.exceptions : config.exceptions.map(({ permission: _, ...exception }) => exception),
    documentIds: resources.documentIds ?? config.documentIds,
    toolIds: resources.mcpToolIds == null ? config.toolIds : [...(resources.toolAllowlist ?? []), ...resources.mcpToolIds],
  };
}
function ref(value: unknown): ChatRef {
  const r = object(value);
  return { accountId: word(r.accountId), chatId: word(r.chatId), ...(r.name ? { name:word(r.name, 160) } : {}) };
}
function list<T>(raw: unknown, max: number, parse: (v: unknown) => T): T[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > max)
    throw new BotError('Danh sách vượt giới hạn hoặc không hợp lệ.');
  return raw.map(parse);
}
function clock(v: unknown) {
  if (v == null || v === '') return null;
  if (typeof v !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(v))
    throw new BotError('Giờ trực không hợp lệ.');
  return v;
}
const equalRef = (a: ChatRef, b: ChatRef) => a.accountId === b.accountId && a.chatId === b.chatId;
export function parseConfig(value: unknown): BotConfig {
  const raw = object(value);
  const startTime = clock(raw.startTime),
    endTime = clock(raw.endTime);
  if (Boolean(startTime) !== Boolean(endTime) || (startTime && startTime === endTime))
    throw new BotError('Nhập đủ hai giờ trực khác nhau.');
  const exceptions = list(raw.exceptions, 20, (v) => {
    const e = object(v);
    return { ...ref(e), ...(e.permission === undefined ? {} : { permission: permission(e.permission) }), waitSeconds: integer(e.waitSeconds, 60) };
  });
  if (exceptions.some((e, i) => exceptions.slice(0, i).some((other) => equalRef(e, other))))
    throw new BotError('Ngoại lệ bị trùng.');
  const result: BotConfig = {
    ...(Object.hasOwn(raw, 'replyBehavior') ? { replyBehavior: parseReplyBehavior(raw.replyBehavior) } :
      raw.actionPlanning === 'ordered' ? { replyBehavior: defaultReplyBehavior() } : {}),
    ...(raw.actionPlanning !== undefined ? { actionPlanning: oneOf(raw.actionPlanning, ['ordered', 'legacy'] as const, 'legacy') } : {}),
    ...(raw.mediaSuggestions !== undefined ? { mediaSuggestions: bool(raw.mediaSuggestions, true) } : {}),
    ...(raw.mediaAutoPurposes !== undefined ? { mediaAutoPurposes: [...new Set(list(raw.mediaAutoPurposes, 7,
      value => oneOf(value, ['overview', 'product', 'schedule', 'price', 'program', 'review', 'file'] as const, 'overview')))] } : {}),
    audience: oneOf(raw.audience, ['all', 'nhom', 'chon'] as const, 'nhom'),
    automateGroups: bool(raw.automateGroups, false),
    ...(raw.routingPriority !== undefined && { routingPriority: integer(raw.routingPriority, 999) ?? 0 }),
    ...(raw.defaultForNick !== undefined && { defaultForNick: bool(raw.defaultForNick, true) }),
    documentIds: raw.documentIds == null ? null : [...new Set(list(raw.documentIds, 300, v => word(v)))],
    toolIds: raw.toolIds == null ? null : [...new Set(list(raw.toolIds, 32, v => word(v, 181)))],
    replyWhen: oneOf(raw.replyWhen, ['mention', 'auto', 'always'] as const, 'mention'),
    permission: permission(raw.permission),
    groups: list(raw.groups, 2000, ref),
    people: list(raw.people, 2000, ref),
    blocked: list(raw.blocked, 2000, ref),
    exceptions,
    skipLabels: list(raw.skipLabels, 30, (v) => word(v, 60)),
    startTime,
    endTime,
    waitSeconds: integer(raw.waitSeconds, 60),
    holdMinutes: integer(raw.holdMinutes, 240),
    typing: bool(raw.typing, true),
    acceptFriends: bool(raw.acceptFriends, false),
    escalatePrivate: raw.escalatePrivate == null ? null : bool(raw.escalatePrivate, false),
    staffContact: raw.staffContact == null ? null : ref(raw.staffContact),
    bellGapMinutes: integer(raw.bellGapMinutes, 240),
  };
  if (result.automateGroups && (result.audience !== 'all' || result.replyWhen !== 'auto'))
    throw new BotError('Tự động hóa tất cả cần cho phép mọi hội thoại và tự đánh giá trong nhóm.');
  if (Object.keys(raw).some((k) => !Object.hasOwn(result, k))) throw new BotError('Trường cấu hình không được hỗ trợ.');
  return result;
}
export function validateChange(
  before: BotConfig,
  after: BotConfig,
  confirmRisk: boolean,
  confirmException: boolean,
) {
  if (
    !confirmRisk &&
    ((after.audience === 'all' && before.audience !== 'all') ||
      (!!after.automateGroups && !before.automateGroups) ||
      (levels.indexOf(after.permission) >= 2 &&
        levels.indexOf(after.permission) > levels.indexOf(before.permission)))
  )
    throw new BotError('Cần xác nhận mở rộng phạm vi hoặc quyền của bot.');
  if (
    !confirmException &&
    after.exceptions.some(
      (e) =>
        levels.indexOf(e.permission ?? 'suggest') >= 2 &&
        levels.indexOf(e.permission ?? 'suggest') >
          levels.indexOf(before.exceptions.find((old) => equalRef(old, e))?.permission ?? 'suggest'),
    )
  )
    throw new BotError('Cần xác nhận riêng cho ngoại lệ nâng quyền.');
}
const fold = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/đ/g, 'd').trim();
export function inShift(config: BotConfig, date: Date, timezone: string): boolean {
  if (!config.startTime || !config.endTime) return true;
  let h: string;
  try {
    h = new Intl.DateTimeFormat('en-GB', {
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
      timeZone: timezone,
    }).format(date);
  } catch {
    return false;
  }
  return config.startTime < config.endTime
    ? h >= config.startTime && h < config.endTime
    : h >= config.startTime || h < config.endTime;
}
export function evaluatePolicy(config: BotConfig, ctx: PolicyContext, customerProfiles = false) {
  const has = (values: ChatRef[]) => values.some((r) => equalRef(r, ctx));
  const exception = ctx.group ? undefined : config.exceptions.find((r) => equalRef(r, ctx));
  const base = {
    permission: exception?.permission ?? config.permission,
    waitSeconds: ctx.group ? 0 : (exception?.waitSeconds ?? config.waitSeconds ?? 5),
  };
  const silent = (reason: string) => ({ ...base, decision: 'silent' as const, reason });
  if (!ctx.enabled) return silent('disabled');
  if (ctx.mode === 'human' || ctx.hold) return silent('human_control');
  if (has(config.blocked)) return silent('blocked');
  if (ctx.group && config.audience !== 'all' && !has(config.groups)) return silent('group_not_allowed');
  const raised = exception?.permission && levels.indexOf(exception.permission) > levels.indexOf(config.permission);
  if (!ctx.group && config.audience === 'chon' && !has(config.people) && !raised)
    return silent('person_not_allowed');
  if (
    !exception?.permission &&
    config.skipLabels.length &&
    (!ctx.labels || config.skipLabels.some((l) => ctx.labels!.some((v) => fold(v) === fold(l))))
  )
    return silent('excluded_label');
  if (!inShift(config, ctx.now, ctx.timezone)) return silent('off_hours');
  if (ctx.group && !ctx.mentioned && !(customerProfiles && has(config.groups))) {
    if (config.replyWhen === 'mention') return silent('not_mentioned');
    if (config.replyWhen === 'auto') return { ...base, decision: 'judge' as const, reason: 'group_judge' };
  }
  return { ...base, decision: 'reply' as const, reason: ctx.mentioned ? 'mentioned' : 'eligible' };
}
