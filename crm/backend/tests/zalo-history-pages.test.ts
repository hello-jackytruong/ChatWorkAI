import { describe, expect, it, vi } from 'vitest';
import { groupHistoryEntries, scanGroupHistory } from '../src/modules/zalo/zalo-history-pages.js';

describe('Zalo history pages', () => {
  it('uses gridVerMap keys and keeps metadata where present', () => {
    expect(groupHistoryEntries({ gridVerMap: { '101': '12', '102': '1' }, gridInfoMap: { '101': { name: 'Sales' } } }))
      .toEqual([{ groupId: '101', name: 'Sales' }, { groupId: '102' }]);
  });

  it('can read more than fifty pages without rounding provider ids', async () => {
    let page = 0;
    const start = 9_007_199_254_740_993n;
    const fetchPage = vi.fn(async () => ({ groupMsgs: [++page], hasMore: page < 52, nextCursor: String(start - BigInt(page)) }));
    const visit = vi.fn();
    expect(await scanGroupHistory(fetchPage, visit)).toEqual({ pages: 52, complete: true, restricted: false });
    expect(fetchPage).toHaveBeenNthCalledWith(2, String(start - 1n));
    expect(visit).toHaveBeenCalledTimes(52);
  });

  it('marks an unsafe repeated or unknown cursor as incomplete', async () => {
    const fetchPage = vi.fn(async () => ({ groupMsgs: [1], hasMore: true, nextCursor: '12' }));
    expect(await scanGroupHistory(fetchPage, vi.fn())).toEqual({ pages: 2, complete: false, restricted: false });
    expect(await scanGroupHistory(async () => ({ groupMsgs: [] }), vi.fn())).toEqual({ pages: 1, complete: false, restricted: false });
  });

  it('does not checkpoint past a known restriction', async () => {
    const save = vi.fn();
    const fetchPage = vi.fn()
      .mockResolvedValueOnce({ groupMsgs: [1], hasMore: true, nextCursor: '12' })
      .mockResolvedValueOnce({ groupMsgs: [], hasMore: true, nextCursor: '10', isFilteredByPhase: true })
      .mockResolvedValueOnce({ groupMsgs: [], hasMore: false });
    expect(await scanGroupHistory(fetchPage, vi.fn(), { cursor: '0', save }))
      .toMatchObject({ complete: true, restricted: true });
    expect(save.mock.calls).toEqual([['12']]);
  });

  it('distinguishes explicit provider restrictions', async () => {
    expect(await scanGroupHistory(async () => ({ groupMsgs: [1], hasMore: false, isFilteredByTimeJoin: true }), vi.fn()))
      .toEqual({ pages: 1, complete: true, restricted: true });
  });
});
