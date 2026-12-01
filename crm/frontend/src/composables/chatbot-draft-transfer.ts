import { getAuthSessionVersion } from '@/api/index';

let pending: {
  target: 'lesson' | 'correction';
  id: string;
  text: string;
  session: number;
  expires: number;
} | null = null;

/** Carry unsent private text across a router navigation without storing it in URLs or browser storage. */
export function stageChatbotText(target: 'lesson' | 'correction', id: string, text: string) {
  pending = { target, id, text, session: getAuthSessionVersion(), expires: Date.now() + 60000 };
}
export function takeChatbotText(target: 'lesson' | 'correction', id: string) {
  if (!pending || pending.target !== target || pending.id !== id) return;
  const item = pending;
  pending = null;
  return item.session === getAuthSessionVersion() && Date.now() < item.expires ? item.text : undefined;
}
