import { BotError } from './policy.js';

const defaultAliases = { silent: '[IM_LANG]', heart: '[TIM]', like: '[LIKE]', split: '[TACH_TIN]' };
type Action = keyof typeof defaultAliases;
const actions = Object.keys(defaultAliases) as Action[];
export type ReplyBehavior = {
  allowClosingSilence: boolean;
  reactionsEnabled: boolean;
  splitMode: 'single' | 'contextual';
  maxMessages: number;
  aliases: Record<Action, string>;
};
export type ReplyPlan = {
  version: 1;
  messages: string[];
  reaction: null | { kind: 'heart' | 'like'; targetMessageId: string };
};
export function defaultReplyBehavior(): ReplyBehavior {
  return {
    allowClosingSilence: true,
    reactionsEnabled: false,
    splitMode: 'single',
    maxMessages: 3,
    aliases: { ...defaultAliases },
  };
}

function objectFields(raw: unknown, field: string, allowed: readonly string[]): Record<string, unknown> {
  if (
    !raw ||
    typeof raw !== 'object' ||
    Array.isArray(raw) ||
    Object.keys(raw).some((key) => !allowed.includes(key))
  )
    throw new BotError(`Trường ${field} không hợp lệ.`);
  return raw as Record<string, unknown>;
}

export function parseReplyBehavior(raw: unknown): ReplyBehavior {
  const config = defaultReplyBehavior();
  const obj = objectFields(raw, 'replyBehavior', Object.keys(config));
  for (const key of ['allowClosingSilence', 'reactionsEnabled'] as const) {
    if (!Object.hasOwn(obj, key)) continue;
    if (typeof obj[key] !== 'boolean') throw new BotError(`replyBehavior.${key} cần giá trị bật/tắt.`);
    config[key] = obj[key];
  }
  if (Object.hasOwn(obj, 'maxMessages')) {
    const n = obj.maxMessages;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > 10)
      throw new BotError('replyBehavior.maxMessages phải là số nguyên từ 1 đến 10.');
    config.maxMessages = n;
  }
  if (Object.hasOwn(obj, 'splitMode')) {
    if (obj.splitMode !== 'single' && obj.splitMode !== 'contextual')
      throw new BotError('replyBehavior.splitMode không hợp lệ.');
    config.splitMode = obj.splitMode;
  }
  if (Object.hasOwn(obj, 'aliases')) {
    const aliases = objectFields(obj.aliases, 'replyBehavior.aliases', actions);
    for (const key of actions) {
      if (!Object.hasOwn(aliases, key)) continue;
      const rawAlias = aliases[key];
      const label = typeof rawAlias === 'string' ? rawAlias.normalize('NFC').trim() : '';
      if (
        typeof rawAlias !== 'string' ||
        /[\r\n\u2028\u2029]/.test(rawAlias) ||
        !/^\[[\p{L}\p{N}_ -]{1,32}\]$/u.test(label) ||
        !label.slice(1, -1).trim()
      )
        throw new BotError(`replyBehavior.aliases.${key} cần một ký hiệu trong ngoặc vuông.`);
      config.aliases[key] = label;
    }
    const seen = new Set<string>();
    for (const key of actions) {
      const label = config.aliases[key].toLocaleLowerCase('vi');
      if (seen.has(label)) throw new BotError(`replyBehavior.aliases.${key} bị trùng.`);
      seen.add(label);
    }
  }
  return config;
}

export function storedReplyPlan(row: {
  decision: string;
  text?: string | null;
  replyPlan?: ReplyPlan | null;
}): ReplyPlan {
  return (
    row.replyPlan ?? {
      version: 1,
      messages: row.decision === 'reply' && row.text ? [row.text] : [],
      reaction: null,
    }
  );
}

const placeholder = /\{\{reply\.(silent|heart|like|split)\}\}/g;
export function renderReplyInstructions(prompt = '', behavior?: ReplyBehavior): string {
  if (behavior) return prompt.replace(placeholder, (_, key: Action) => behavior.aliases[key]);
  // Legacy and owner turns omit only the customer-action clauses of the shared instructions.
  return prompt
    .split(/(?<=\n)|(?<=[.!?;])(?=\s)/)
    .filter((clause) => !/\{\{reply\.(silent|heart|like|split)\}\}/.test(clause))
    .join('');
}

function readMessages(value: unknown, cfg: ReplyBehavior | undefined, limit: number) {
  if (
    !Array.isArray(value) ||
    value.length > limit ||
    !value.every((v): v is string => typeof v === 'string' && !!v.trim())
  )
    throw new BotError('messages phải gồm các tin có nội dung.');
  const messages = value;
  const text = messages.join('\n');
  if (text.includes('\0') || text.length > limit) throw new BotError(`Nội dung vượt quá ${limit} ký tự.`);
  if (cfg) {
    const folded = text.normalize('NFC').toLocaleLowerCase('vi');
    const aliases = [...Object.values(defaultAliases), ...Object.values(cfg.aliases)];
    const directive =
      /"decision"\s*:\s*"(?:reply|silent|needs_staff)"|"kind"\s*:\s*"(?:heart|like)"|"targetmessageid"\s*:/.test(
        folded,
      );
    if (
      directive ||
      folded.includes('{{reply.') ||
      aliases.some((alias) => folded.includes(alias.toLocaleLowerCase('vi')))
    )
      throw new BotError('Nội dung tin nhắn chứa ký hiệu điều khiển.');
  }
  return messages;
}
function reactionKind(value: unknown) {
  if (value !== 'heart' && value !== 'like') throw new BotError('Loại cảm xúc không hợp lệ.');
  return value;
}
export function parseApprovedReplyPlan(
  raw: unknown,
  behavior: ReplyBehavior | undefined,
  allowedTargets: ReadonlySet<string>,
): ReplyPlan {
  const obj = objectFields(raw, 'replyPlan', ['version', 'messages', 'reaction']);
  if (obj.version !== 1) throw new BotError('Phiên bản đề xuất không hợp lệ.');
  const messages = readMessages(obj.messages, behavior, 10000);
  if (messages.length > (behavior?.splitMode === 'contextual' ? behavior.maxMessages : 1))
    throw new BotError('Số tin nhắn vượt giới hạn của bot.');
  let reaction: ReplyPlan['reaction'] = null;
  if (obj.reaction !== null) {
    const r = objectFields(obj.reaction, 'reaction', ['kind', 'targetMessageId']);
    if (
      !behavior?.reactionsEnabled ||
      typeof r.targetMessageId !== 'string' ||
      !allowedTargets.has(r.targetMessageId)
    )
      throw new BotError('Tin đích của cảm xúc không hợp lệ.');
    reaction = { kind: reactionKind(r.kind), targetMessageId: r.targetMessageId };
  }
  if (!messages.length && !reaction) throw new BotError('Đề xuất không có thao tác gửi.');
  if (!messages.length && !behavior?.allowClosingSilence)
    throw new BotError('Bot này cần ít nhất một tin nhắn khi kết lời.');
  return { version: 1, messages, reaction };
}

type ModelDecision = 'reply' | 'silent' | 'needs_staff';
function proposal(
  decision: ModelDecision,
  reason: string,
  messages: string[] = [],
  reaction: ReplyPlan['reaction'] = null,
) {
  const replyPlan: ReplyPlan = { version: 1, messages, reaction };
  return { decision, reason, text: messages.join('\n'), replyPlan };
}

export function normalizeModelReply(raw: unknown, cfg: ReplyBehavior, targets: ReadonlyMap<string, string>) {
  let invalidField = 'schema';
  try {
    const obj = objectFields(raw, 'answer', ['decision', 'reason', 'messages', 'reaction']);
    invalidField = 'reason';
    if (typeof obj.reason !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(obj.reason))
      throw new BotError('reason không hợp lệ.');
    invalidField = 'messages';
    const messages = readMessages(obj.messages, cfg, 5000);
    const closing = obj.reason === 'closing_ack' && cfg.allowClosingSilence;
    if (obj.decision !== 'reply') {
      invalidField = 'decision';
      if (messages.length || obj.reaction !== null || (obj.decision !== 'needs_staff' && obj.decision !== 'silent'))
        throw new BotError('Quyết định không hợp lệ.');
      if (obj.decision === 'silent' && !closing) {
        invalidField = cfg.allowClosingSilence ? 'closing_ack_required' : 'closing_disabled';
        throw new BotError('Bot không thể kết lời với quyết định này.');
      }
      return proposal(obj.decision, obj.reason);
    }
    let reaction: ReplyPlan['reaction'] = null;
    invalidField = 'reaction';
    if (obj.reaction !== null) {
      const r = objectFields(obj.reaction, 'reaction', ['kind', 'target']);
      const kind = reactionKind(r.kind);
      if (typeof r.target !== 'string' || !r.target) throw new BotError('Thiếu tin đích.');
      const targetMessageId = targets.get(r.target);
      if (cfg.reactionsEnabled && targetMessageId) reaction = { kind, targetMessageId };
    }
    if (!messages.length) {
      invalidField = obj.reaction === null
        ? 'empty_reply'
        : cfg.allowClosingSilence ? 'closing_ack_required' : 'closing_disabled';
      if (!closing || obj.reaction === null) throw new BotError('Thiếu câu trả lời.');
      return proposal(reaction ? 'reply' : 'silent', obj.reason, [], reaction);
    }
    const max = cfg.splitMode === 'single' ? 1 : cfg.maxMessages;
    const parts =
      messages.length <= max ? messages : [...messages.slice(0, max - 1), messages.slice(max - 1).join('\n')];
    return proposal('reply', obj.reason, parts, reaction);
  } catch (error) {
    if (!(error instanceof BotError)) throw error;
    return { ...proposal('needs_staff', 'invalid_reply_plan'), invalidField };
  }
}

export function replyContract(cfg: ReplyBehavior): string {
  return [
    'Chỉ xuất một đối tượng JSON với đúng bốn trường: decision (reply, silent, needs_staff), reason (mã snake_case), messages (mảng chuỗi), reaction (null hoặc đối tượng có hai trường kind và target).',
    'triggers là các tin của lượt hiện tại theo thứ tự. history là ngữ cảnh trước lượt. speaker và quotedSpeaker là tham chiếu người nói và người được trích dẫn.',
    'Mã reason khi trả lời theo lời đề nghị mà khách vừa chấp nhận là "accepted_offer".',
    'Với needs_staff, messages phải rỗng và reaction phải là null. Với reply, mỗi phần tử của messages là một tin chữ.',
    cfg.allowClosingSilence
      ? 'Mã của một lượt kết lời là "closing_ack". Với silent, messages phải rỗng và reaction phải là null.'
      : 'silent bị tắt. Với reply, messages phải có ít nhất một tin chữ.',
    cfg.reactionsEnabled
      ? 'reaction nhận tối đa một kind là heart hoặc like. target phải là một ref trong reactionTargets.'
      : 'Luôn trả reaction null.',
    ...(cfg.allowClosingSilence && cfg.reactionsEnabled
      ? ['Kết quả chỉ có cảm xúc dùng decision "reply", reason "closing_ack" và messages rỗng. Các kết quả reply còn lại phải có tin chữ.']
      : cfg.allowClosingSilence ? ['Với reply, messages phải có ít nhất một tin chữ.'] : []),
    cfg.splitMode === 'contextual'
      ? `Giới hạn messages là ${cfg.maxMessages} tin.`
      : 'Giới hạn messages là một tin.',
    'Dùng cấu trúc JSON này khi chỉ dẫn trợ lý hoặc dữ liệu có ví dụ với định dạng khác. Không chèn ký hiệu điều khiển vào messages.',
    'Ký hiệu của bot: ' + JSON.stringify(cfg.aliases),
  ].join('\n');
}
