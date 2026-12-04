type GroupHistoryEntry = {
  groupId: string;
  name?: string;
  groupName?: string;
  avt?: string;
  avatar?: string;
  totalMember?: number;
  memberCount?: number;
};

export function groupHistoryEntries(value: unknown): GroupHistoryEntry[] {
  if (!value || typeof value !== 'object') return [];
  const { gridInfoMap, gridVerMap } = value as {
    gridInfoMap?: Record<string, Partial<GroupHistoryEntry>>;
    gridVerMap?: Record<string, unknown>;
  };
  if (!gridInfoMap && !gridVerMap) {
    return Object.values(value).flatMap(group => {
      const id = group?.groupId ?? group?.id;
      return typeof id === 'string' && id ? [{ ...group, groupId: id }] : [];
    });
  }
  const groupIds = [...Object.keys(gridVerMap ?? {}), ...Object.keys(gridInfoMap ?? {})];
  return [...new Set(groupIds)]
    .filter(Boolean)
    .map(groupId => ({ ...gridInfoMap?.[groupId], groupId }));
}

type GroupHistoryPage<T> = {
  groupMsgs?: T[];
  hasMore?: boolean;
  nextCursor?: string | number;
  isFiltered?: boolean;
  isFilteredByPhase?: boolean;
  isFilteredByTimeJoin?: boolean;
  error?: number;
};

export async function scanGroupHistory<T>(
  fetchPage: (cursor: string) => Promise<GroupHistoryPage<T> | null>,
  visit: (messages: T[]) => Promise<void>,
  resume?: { cursor: string; save: (cursor: string) => Promise<void> },
) {
  let cursor = resume?.cursor ?? '0';
  let pages = 0;
  let restricted = false;
  const seen = new Set([cursor]);
  while (true) {
    const page = await fetchPage(cursor);
    pages++;
    if (!page || page.error || !Array.isArray(page.groupMsgs)) break;
    restricted ||= !!(page.isFiltered || page.isFilteredByTimeJoin || page.isFilteredByPhase);
    await visit(page.groupMsgs);
    if (page.hasMore === false) {
      if (!restricted) await resume?.save('done');
      return { pages, complete: true, restricted };
    }
    const next = page.nextCursor;
    if (page.hasMore !== true || (typeof next !== 'string' && !Number.isSafeInteger(next))) break;
    const nextCursor = String(next).trim();
    if (!/^\d+$/.test(nextCursor) || seen.has(nextCursor)) break;
    cursor = nextCursor;
    seen.add(cursor);
    if (!restricted) await resume?.save(cursor);
  }
  return { pages, complete: false, restricted };
}
