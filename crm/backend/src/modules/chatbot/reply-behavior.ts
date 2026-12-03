import { BotError } from './policy.js';
import { foldMediaText } from './engine/media-scope.js';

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
export type ReplyMedia = {
  id: string;
  assetId: string;
  version: string;
  kind: 'image' | 'file';
  name: string;
  purpose: string;
  subject: string;
  scopeKey?: string;
  hash: string;
  group?: string;
  requiredTogether?: boolean;
  resend?: boolean;
};
export type ReplyPlan = {
  messages: string[];
  reaction: null | { kind: 'heart' | 'like'; targetMessageId: string };
} & ({ version: 1; media?: never } | { version: 2; media: ReplyMedia[] } |
  { version: 3; media: ReplyMedia[]; actions: ReplyAction[]; attachmentOnly?: true; priorReceipt?: true });

type TextAction = { ref: string; type: 'text'; text: string; relatedMedia?: string[]; afterDelivery?: true };
type MediaAction = { ref: string; type: 'image' | 'album' | 'file'; items: ReplyMedia[] };
type ReactionAction = { ref: string; type: 'reaction'; kind: 'heart' | 'like'; targetMessageId: string };
export type ReplyAction = TextAction | MediaAction | ReactionAction;

const mediaKey = (item: ReplyMedia) => JSON.stringify([item.id, item.assetId]);
const transportOrder = (media: ReplyMedia[]) =>
  [...media.filter(item => item.kind === 'image'), ...media.filter(item => item.kind === 'file')];
export function validMediaSelection(media: ReplyMedia[], offered: Iterable<ReplyMedia>) {
  const keys = new Set(media.map(mediaKey));
  const groups = new Set(media.filter(item => item.requiredTogether && item.group).map(item => item.group));
  return media.length <= 6 && keys.size === media.length &&
    new Set(media.map(item => item.hash)).size === media.length &&
    media.filter(item => item.kind === 'image').length <= 4 &&
    media.filter(item => item.kind === 'file').length <= 2 &&
    [...offered].every(item => !groups.has(item.group) || keys.has(mediaKey(item)));
}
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
  original?: ReplyPlan | null,
): ReplyPlan {
  if (original?.version === 3) {
    const input = objectFields(raw, 'replyPlan', ['version', 'actions']);
    if (input.version !== 3 || !Array.isArray(input.actions) || !input.actions.length ||
        input.actions.length > original.actions.length || !behavior)
      throw new BotError('Mở bản nháp trong Inbox để duyệt đúng thứ tự.', 409);
    let lastIndex = -1;
    const edited = input.actions.map((value): ReplyAction => {
      const edit = objectFields(value, 'action', ['ref', 'text']);
      const index = original.actions.findIndex(action => action.ref === edit.ref);
      if (index <= lastIndex) throw new BotError('Thứ tự thao tác không hợp lệ.');
      lastIndex = index;
      const action = original.actions[index];
      if (action.type === 'text') {
        const [text] = readMessages([edit.text ?? action.text], behavior, 10000);
        return { ...action, text };
      }
      if (Object.hasOwn(edit, 'text')) throw new BotError('Chỉ sửa nội dung tin chữ.');
      if (action.type === 'reaction' && (!behavior.reactionsEnabled || !allowedTargets.has(action.targetMessageId)))
        throw new BotError('Tin đích của cảm xúc không hợp lệ.');
      return action;
    });
    return orderedPlan(edited, behavior, original.attachmentOnly === true, original.media, 10000, original.priorReceipt === true);
  }
  const originalMedia = original?.version === 2 ? original.media : undefined;
  const obj = objectFields(raw, 'replyPlan', originalMedia ? ['version', 'messages', 'reaction', 'media'] : ['version', 'messages', 'reaction']);
  if (obj.version !== (originalMedia ? 2 : 1))
    throw new BotError('Mở bản nháp trong Inbox để duyệt theo phiên bản hiện tại.', 409);
  const media: ReplyMedia[] = [];
  if (originalMedia) {
    if (!Array.isArray(obj.media) || obj.media.length > originalMedia.length)
      throw new BotError('Danh sách tệp duyệt không hợp lệ.');
    for (const candidate of obj.media) {
      const ref = objectFields(candidate, 'media', ['id', 'assetId']);
      const matches = originalMedia.filter(item => item.id === ref.id && (ref.assetId === undefined || item.assetId === ref.assetId));
      if (matches.length !== 1) throw new BotError('Tư liệu không có trong bản nháp.');
      media.push(matches[0]);
    }
    if (!validMediaSelection(media, originalMedia)) throw new BotError('Danh sách tệp duyệt không hợp lệ.');
  }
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
  if (!messages.length && !reaction && !media.length) throw new BotError('Đề xuất không có thao tác gửi.');
  if (!messages.length && !media.length && !behavior?.allowClosingSilence)
    throw new BotError('Bot này cần ít nhất một tin nhắn khi kết lời.');
  return media.length ? { version: 2, messages, reaction, media: transportOrder(media) } : { version: 1, messages, reaction };
}

const deliveryConfirmation =
  /\b(?:(?:da|vua) gui (?:roi|xong|du|anh|album|tep|file|pdf|tai lieu)|(?:already sent|just sent))\b/;

export const mediaActionOrderError = 'Lời dẫn và tư liệu không cùng thứ tự.';
export const mediaActionCopyError = 'Cần lời dẫn cho tư liệu.';

function orderedPlan(
  actions: ReplyAction[],
  cfg: ReplyBehavior,
  attachmentOnly: boolean,
  offered: Iterable<ReplyMedia>,
  limit: number,
  priorReceipt = false,
): Extract<ReplyPlan, { version: 3 }> {
  const mediaActions = actions.filter((action): action is MediaAction => 'items' in action);
  const media = mediaActions.flatMap(action => action.items);
  const available = [...offered];
  const textActions = actions.filter((action): action is TextAction => action.type === 'text');
  const reactions = actions.filter((action): action is ReactionAction => action.type === 'reaction');
  const maxMessages = cfg.splitMode === 'contextual' ? cfg.maxMessages : 1;
  if (!validMediaSelection(media, available) || reactions.length > 1 || textActions.length > maxMessages)
    throw new BotError('Vượt giới hạn hoặc lặp thao tác.');
  const positions = new Map(actions.map((action, index) => [action.ref, index]));
  if (positions.size !== actions.length) throw new BotError('Mã thao tác bị trùng.');
  const canConfirmPriorDelivery = priorReceipt && !media.length;
  const linkedMediaRefs = new Set<string>();
  for (const [index, action] of actions.entries()) {
    if (action.type !== 'text') continue;
    if (!canConfirmPriorDelivery && !action.afterDelivery && deliveryConfirmation.test(foldMediaText(action.text)))
      throw new BotError('Chỉ xác nhận sau khi gửi tư liệu.');
    action.relatedMedia?.forEach(ref => {
      const mediaIndex = positions.get(ref);
      if (mediaIndex === undefined || !('items' in actions[mediaIndex]) ||
          (action.afterDelivery ? mediaIndex >= index : mediaIndex <= index))
        throw new BotError(mediaActionOrderError);
      linkedMediaRefs.add(ref);
    });
  }
  const allowsUnlinkedMedia = attachmentOnly && !textActions.length;
  if (mediaActions.some(action => !linkedMediaRefs.has(action.ref)) && !allowsUnlinkedMedia)
    throw new BotError(mediaActionCopyError);
  for (const action of mediaActions) {
    if (action.type === 'file') continue;
    const requiredItems = action.items.filter(item => item.requiredTogether && item.group);
    const groups = new Set(requiredItems.map(item => item.group));
    const expected = available.filter(item => item.kind === 'image' && groups.has(item.group) && item.requiredTogether);
    if (expected.length !== requiredItems.length ||
        expected.some((item, index) => mediaKey(item) !== mediaKey(requiredItems[index])))
      throw new BotError('Bộ tư liệu bắt buộc phải giữ nguyên thứ tự.');
  }
  const reaction = reactions[0];
  if (!textActions.length && !media.length && reaction && !cfg.allowClosingSilence)
    throw new BotError('Bot này cần ít nhất một tin nhắn khi kết lời.');
  return {
    version: 3,
    actions,
    messages: readMessages(textActions.map(action => action.text), cfg, limit),
    media,
    reaction: reaction ? { kind: reaction.kind, targetMessageId: reaction.targetMessageId } : null,
    ...(allowsUnlinkedMedia && media.length && { attachmentOnly: true as const }),
    ...(canConfirmPriorDelivery && { priorReceipt: true as const }),
  };
}

export function normalizeOrderedModelReply(
  raw: unknown,
  cfg: ReplyBehavior,
  targets: ReadonlyMap<string, string>,
  candidates: ReadonlyMap<string, ReplyMedia> = new Map(),
  allowAttachmentOnly = false,
  priorReceipt = false,
) {
  try {
    const obj = objectFields(raw, 'answer', ['decision', 'reason', 'actions', 'attachmentOnly', 'mediaIntent']);
    const { decision, reason } = obj;
    if ((decision !== 'reply' && decision !== 'silent' && decision !== 'needs_staff') ||
        typeof reason !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(reason) ||
        !Array.isArray(obj.actions) || obj.actions.length > 17 ||
        (obj.attachmentOnly !== undefined && typeof obj.attachmentOnly !== 'boolean'))
      throw new BotError('Kế hoạch phản hồi không hợp lệ.');
    if ((decision === 'reply') !== (obj.actions.length > 0) ||
        (decision === 'silent' && (!cfg.allowClosingSilence || reason !== 'closing_ack')))
      throw new BotError('Quyết định phản hồi không hợp lệ.');
    const actions = obj.actions.map((rawAction): ReplyAction => {
      const action = objectFields(rawAction, 'action', ['ref', 'type', 'text', 'relatedMedia', 'afterDelivery',
        'items', 'kind', 'target']);
      const { ref, type } = action;
      if (typeof ref !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(ref))
        throw new BotError('Mã thao tác không hợp lệ.');
      if (type === 'text') {
        objectFields(action, 'text', ['ref', 'type', 'text', 'relatedMedia', 'afterDelivery']);
        const [text] = readMessages([action.text], cfg, 5000);
        const relatedMedia = action.relatedMedia ?? [];
        const { afterDelivery } = action;
        if (!Array.isArray(relatedMedia) || relatedMedia.length > 6 || new Set(relatedMedia).size !== relatedMedia.length ||
            !relatedMedia.every(value => typeof value === 'string') ||
            (afterDelivery !== undefined && (typeof afterDelivery !== 'boolean' || !relatedMedia.length)))
          throw new BotError('Tham chiếu lời dẫn không hợp lệ.');
        return { ref, type, text, ...(relatedMedia.length && { relatedMedia }),
          ...(afterDelivery === true && { afterDelivery: true as const }) };
      }
      if (type === 'reaction') {
        objectFields(action, 'reaction', ['ref', 'type', 'kind', 'target']);
        const targetMessageId = typeof action.target === 'string' ? targets.get(action.target) : undefined;
        if (!cfg.reactionsEnabled || !targetMessageId) throw new BotError('Tin đích của cảm xúc không hợp lệ.');
        return { ref, type, kind: reactionKind(action.kind), targetMessageId };
      }
      if (type !== 'album' && type !== 'image' && type !== 'file') throw new BotError('Loại thao tác không hợp lệ.');
      objectFields(action, 'attachment', ['ref', 'type', 'items']);
      const { items: rawItems } = action;
      if (!Array.isArray(rawItems) || (type === 'album' ? rawItems.length < 2 || rawItems.length > 4 : rawItems.length !== 1))
        throw new BotError('Số mục tư liệu không hợp lệ.');
      const candidateKind = type === 'file' ? 'file' : 'image';
      const items = rawItems.map(value => {
        const item = objectFields(value, 'media', ['id', 'resend']);
        const candidate = typeof item.id === 'string' ? candidates.get(item.id) : undefined;
        if (!candidate || candidate.kind !== candidateKind ||
          (item.resend !== undefined && typeof item.resend !== 'boolean') ||
          (item.resend === true && candidate.resend !== true))
          throw new BotError('Tư liệu không đủ điều kiện.');
        const { resend, ...pinned } = candidate;
        return { ...pinned, ...(resend && item.resend === true && { resend: true }) };
      });
      return { ref, type, items };
    });
    if (actions.length && actions.every(action => action.type === 'reaction') && reason !== 'closing_ack')
      throw new BotError('Cần trả lời phần câu hỏi còn mở.');
    const attachmentOnly = obj.attachmentOnly === true && allowAttachmentOnly;
    const replyPlan = orderedPlan(actions, cfg, attachmentOnly, candidates.values(), 5000, priorReceipt);
    return { decision: decision as ModelDecision, reason, replyPlan, text: replyPlan.messages.join('\n') };
  } catch (error) {
    if (!(error instanceof BotError)) throw error;
    return { ...proposal('needs_staff', 'invalid_reply_plan'), invalidField: error.message };
  }
}

export function orderedReplyContract(cfg: ReplyBehavior, media: boolean) {
  return [
    'Chỉ xuất JSON {decision,reason,actions,attachmentOnly?,mediaIntent?}. decision: reply, silent, needs_staff; reason: snake_case. Với silent hoặc needs_staff dùng actions rỗng.',
    'actions là danh sách theo thứ tự gửi, mỗi mục có ref ngắn duy nhất. Tin chữ: {ref,type:"text",text,relatedMedia?,afterDelivery?}.',
    'relatedMedia chỉ chứa ref của thao tác ảnh, album hoặc tệp, không phải ID của các mục trong items. Tin chữ nằm TRƯỚC tư liệu mình nhắc tới thì bỏ afterDelivery. Tin chữ nằm SAU tất cả tư liệu mình nhắc tới thì bắt buộc dùng afterDelivery:true. Ví dụ: album ref "anh" ở trước, rồi tin chữ {ref:"mo_ta",type:"text",text:"Ảnh đầu là phần giới thiệu.",relatedMedia:["anh"],afterDelivery:true}.',
    media ? 'Ảnh, album, PDF: {ref,type:"image"|"album"|"file",items:[{id,resend?}]}. Chỉ dùng ứng viên từ mediaContext, giữ đủ các mục bắt buộc và gom ảnh bắt buộc cùng album theo thứ tự. Khi gửi tư liệu, mặc định kèm một tin chữ ngắn giải thích nội dung dựa trên mô tả đã duyệt. Liên kết mỗi thao tác tư liệu bằng relatedMedia trong tin chữ. Chỉ đặt attachmentOnly:true khi khách nói rõ muốn bỏ lời nhắn kèm. Một yêu cầu xin ảnh, album hoặc PDF thông thường vẫn cần lời nhắn.' :
      'Lượt này chỉ hỗ trợ tin chữ và cảm xúc đã bật.',
    cfg.reactionsEnabled ? 'Cảm xúc: {ref,type:"reaction",kind:"heart"|"like",target}; một target trong reactionTargets.' :
      'Không dùng thao tác reaction.',
    cfg.allowClosingSilence ? 'Dùng reason "closing_ack" khi khách kết lời. Khi còn câu hỏi, ưu tiên trả lời.' : 'Không trả decision silent.',
    `Tối đa ${cfg.splitMode === 'single' ? 1 : cfg.maxMessages} tin chữ, 4 ảnh và 2 tệp mỗi lượt.`,
    'Không đặt mã thao tác hoặc ký hiệu điều khiển trong tin gửi khách.',
  ].join('\n');
}

type ModelDecision = 'reply' | 'silent' | 'needs_staff';
function proposal(
  decision: ModelDecision,
  reason: string,
  messages: string[] = [],
  reaction: ReplyPlan['reaction'] = null,
  media: ReplyMedia[] = [],
) {
  const replyPlan: ReplyPlan = media.length ? { version: 2, messages, reaction, media: transportOrder(media) } : { version: 1, messages, reaction };
  return { decision, reason, text: messages.join('\n'), replyPlan };
}

export function normalizeModelReply(raw: unknown, cfg: ReplyBehavior, targets: ReadonlyMap<string, string>,
  candidates?: ReadonlyMap<string, ReplyMedia>) {
  let invalidField = 'schema';
  try {
    const obj = objectFields(raw, 'answer', candidates ? ['decision', 'reason', 'messages', 'reaction', 'media'] :
      ['decision', 'reason', 'messages', 'reaction']);
    invalidField = 'media';
    const media: ReplyMedia[] = [];
    if (obj.media !== undefined) {
      if (!Array.isArray(obj.media) || obj.media.length > 6) throw new BotError('Danh sách tư liệu không hợp lệ.');
      for (const candidate of obj.media) {
        const ref = objectFields(candidate, 'media', ['id', 'resend']);
        const item = typeof ref.id === 'string' ? candidates?.get(ref.id) : undefined;
        if (!item || (ref.resend !== undefined && typeof ref.resend !== 'boolean') ||
          (ref.resend === true && item.resend !== true)) throw new BotError('Tư liệu không đủ điều kiện.');
        const { resend: _allowed, ...snapshot } = item;
        media.push(ref.resend ? { ...snapshot, resend: true } : snapshot);
      }
      if (!validMediaSelection(media, candidates?.values() ?? [])) throw new BotError('Danh sách tư liệu không hợp lệ.');
    }
    invalidField = 'reason';
    if (typeof obj.reason !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(obj.reason))
      throw new BotError('reason không hợp lệ.');
    invalidField = 'messages';
    const messages = readMessages(obj.messages, cfg, 5000);
    const closing = obj.reason === 'closing_ack' && cfg.allowClosingSilence;
    if (obj.decision !== 'reply') {
      invalidField = 'decision';
      if (messages.length || media.length || obj.reaction !== null || (obj.decision !== 'needs_staff' && obj.decision !== 'silent'))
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
    if (!messages.length && !media.length) {
      invalidField = obj.reaction === null
        ? 'empty_reply'
        : cfg.allowClosingSilence ? 'closing_ack_required' : 'closing_disabled';
      if (!closing || obj.reaction === null) throw new BotError('Thiếu câu trả lời.');
      return proposal(reaction ? 'reply' : 'silent', obj.reason, [], reaction);
    }
    const max = cfg.splitMode === 'single' ? 1 : cfg.maxMessages;
    const parts =
      messages.length <= max ? messages : [...messages.slice(0, max - 1), messages.slice(max - 1).join('\n')];
    return proposal('reply', obj.reason, parts, reaction, media);
  } catch (error) {
    if (!(error instanceof BotError)) throw error;
    return { ...proposal('needs_staff', 'invalid_reply_plan'), invalidField };
  }
}

export function replyContract(cfg: ReplyBehavior, media = false): string {
  return [
    'Chỉ xuất một đối tượng JSON với decision (reply, silent, needs_staff), reason (mã snake_case), messages (mảng chuỗi), reaction (null hoặc đối tượng có hai trường kind và target).' +
      (media ? ' Trường media là tùy chọn, gồm các đối tượng {id, resend?}.' : ' Chỉ dùng bốn trường này.'),
    'triggers là các tin của lượt hiện tại theo thứ tự. history là ngữ cảnh trước lượt. speaker và quotedSpeaker là tham chiếu người nói và người được trích dẫn.',
    'Mã reason khi trả lời theo lời đề nghị mà khách vừa chấp nhận là "accepted_offer".',
    'Với needs_staff, messages phải rỗng và reaction phải là null. Với reply, mỗi phần tử của messages là một tin chữ.',
    cfg.allowClosingSilence
      ? 'Mã của một lượt kết lời là "closing_ack". Với silent, messages phải rỗng và reaction phải là null.'
      : 'silent bị tắt.',
    cfg.reactionsEnabled
      ? 'reaction nhận tối đa một kind là heart hoặc like. target phải là một ref trong reactionTargets.'
      : 'Luôn trả reaction null.',
    ...(cfg.allowClosingSilence && cfg.reactionsEnabled
      ? ['Kết quả chỉ có cảm xúc dùng decision "reply", reason "closing_ack" và messages rỗng.']
      : []),
    media
      ? 'Với reply, cần tin chữ hoặc tư liệu đáp ứng yêu cầu. Với silent hoặc needs_staff, media phải rỗng.'
      : 'Với reply cần ít nhất một tin chữ, trừ lượt chỉ có cảm xúc theo quy tắc kết lời.',
    cfg.splitMode === 'contextual'
      ? `Giới hạn messages là ${cfg.maxMessages} tin.`
      : 'Giới hạn messages là một tin.',
    'Dùng cấu trúc JSON này khi chỉ dẫn trợ lý hoặc dữ liệu có ví dụ với định dạng khác. Không chèn ký hiệu điều khiển vào messages.',
    'Ký hiệu của bot: ' + JSON.stringify(cfg.aliases),
  ].join('\n');
}
