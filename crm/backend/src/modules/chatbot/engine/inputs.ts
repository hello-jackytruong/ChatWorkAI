import { createHash } from 'node:crypto';

export const maxRunInputs = 40;
export type InputRow = { id: string; content: string | null; senderType?: string; isDeleted: boolean };
export type Pin = { id: string; hash: string | null; senderType: string };
export function pinMessages(rows: InputRow[]): Pin[] {
  return rows.map((row) => ({
    id: row.id,
    hash: row.isDeleted || row.content === null ? null : digest(row.content),
    senderType: row.senderType ?? 'contact',
  }));
}
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
export function resolvePinned(pins: Pin[], rows: InputRow[]) {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const limit = Math.min(2200, Math.floor(24000 / Math.max(1, pins.length)));
  return pins.map((pin) => {
    const row = byId.get(pin.id);
    const content =
      row && !row.isDeleted && row.content !== null && digest(row.content) === pin.hash
        ? row.content.slice(0, limit)
        : null;
    return { id: pin.id, senderType: pin.senderType, content };
  });
}
