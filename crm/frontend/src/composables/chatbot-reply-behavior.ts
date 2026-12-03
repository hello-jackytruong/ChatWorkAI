import type { ReplyBehavior, ReplyAction } from '@/api/chatbot';

export const replyActionLabels: Record<ReplyAction, string> = {
  silent: 'Im lặng khi kết lời',
  heart: 'Thả tim ❤️',
  like: 'Thả thích 👍',
  split: 'Tách sang tin mới',
};
export function defaultReplyBehavior(): ReplyBehavior {
  return {
    allowClosingSilence: true,
    reactionsEnabled: false,
    splitMode: 'single',
    maxMessages: 3,
    aliases: { silent: '[IM_LANG]', heart: '[TIM]', like: '[LIKE]', split: '[TACH_TIN]' },
  };
}

type Aliases = ReplyBehavior['aliases'];
const normalized = (value: string) => value.trim().normalize('NFC');
const folded = (value: string) => normalized(value).toLocaleLowerCase('vi');

export function aliasErrors(aliases: Aliases) {
  const errors: Partial<Record<ReplyAction, string>> = {};
  for (const action of Object.keys(aliases) as ReplyAction[]) {
    const value = normalized(aliases[action]);
    if (
      /[\r\n\u2028\u2029]/u.test(aliases[action]) ||
      !/^\[[\p{L}\p{N} _-]{1,32}\]$/u.test(value) ||
      !value.slice(1, -1).trim()
    )
      errors[action] = 'Dùng 1–32 chữ, số, khoảng trắng, dấu gạch ngang hoặc gạch dưới trong ngoặc vuông.';
    else if (
      Object.entries(aliases).some(([other, label]) => other !== action && folded(label) === folded(value))
    )
      errors[action] = 'Ký hiệu trùng với một hành vi khác.';
  }
  return errors;
}

const reference = /\{\{reply\.(silent|heart|like|split)\}\}/g;
export function displayPrompt(prompt: string, aliases: Aliases) {
  return prompt.replace(reference, (_, action: ReplyAction) => aliases[action]);
}

// Preserve literal labels in untouched parts of old prompts. Only newly edited tokens
// and existing stable references participate when switching between bots.
export function editPrompt(
  original: string,
  edited: string,
  aliases: Aliases,
  selection?: { start: number; end: number },
) {
  const rendered = displayPrompt(original, aliases);
  if (rendered === edited && (!selection || selection.start === selection.end)) return original;
  let prefix = 0;
  while (prefix < rendered.length && prefix < edited.length && rendered[prefix] === edited[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < rendered.length - prefix &&
    suffix < edited.length - prefix &&
    rendered[rendered.length - suffix - 1] === edited[edited.length - suffix - 1]
  )
    suffix++;
  // Repeated labels on either side of a paste are indistinguishable by string diff alone.
  // Use the textarea selection whenever it describes the actual edit.
  if (
    selection &&
    selection.start <= prefix &&
    edited.endsWith(rendered.slice(selection.end)) &&
    edited.length >= selection.start + rendered.length - selection.end
  ) {
    prefix = selection.start;
    suffix = rendered.length - selection.end;
  }
  const sourceOffsets = new Map<number, number>();
  let at = 0,
    displayAt = 0;
  for (const match of original.matchAll(reference)) {
    for (; at <= match.index!; at++, displayAt++) sourceOffsets.set(displayAt, at);
    at = match.index! + match[0].length;
    displayAt += aliases[match[1] as ReplyAction].length - 1;
  }
  for (; at <= original.length; at++, displayAt++) sourceOffsets.set(displayAt, at);
  // Expand the changed range to include any alias that was just completed by typing.
  for (const match of edited.matchAll(/\[[^\[\]\r\n]*\]/g)) {
    const end = match.index! + match[0].length;
    if (match.index! < edited.length - suffix && end > prefix) {
      prefix = Math.min(prefix, match.index!);
      suffix = Math.min(suffix, edited.length - end);
    }
  }
  while (!sourceOffsets.has(prefix)) prefix--;
  while (!sourceOffsets.has(rendered.length - suffix)) suffix--;
  const changed = edited.slice(prefix, edited.length - suffix).replace(/\[[^\[\]\r\n]*\]/g, (label) => {
    const action = (Object.keys(aliases) as ReplyAction[]).find(
      (key) => folded(aliases[key]) === folded(label),
    );
    return action ? '{{reply.' + action + '}}' : label;
  });
  return (
    original.slice(0, sourceOffsets.get(prefix)) +
    changed +
    original.slice(sourceOffsets.get(rendered.length - suffix))
  );
}
