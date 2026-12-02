import { Prisma } from '@prisma/client';
import { prisma } from '../../shared/database/prisma-client.js';
import type { FastifyRequest, FastifyReply } from 'fastify';
import { zaloContentWhere } from './zalo-access-middleware.js';

export interface ZaloScope {
  /** Account IDs user được phép xem (read scope) — nick còn SỐNG (archivedAt=null). Dùng cho picker/gửi. */
  accessibleIds: string[];
  /**
   * 2026-06-20 (YC2): Account IDs user XEM được — gồm nick còn sống + nick ĐÃ XÓA-có-uid (đọc-only).
   * Loại nick-ma (zaloUid=null). Dùng cho list/detail chat (nick xóa vẫn hiện lịch sử).
   */
  displayableIds: string[];
  /** Only true for an explicit organization-wide management query. */
  isOrgAdmin: boolean;
  /** Set của account IDs mà user là owner (owns the nick) — dùng để gate Action buttons */
  ownedIds: Set<string>;
}

// ─────────────────────────────────────────────────────────────────────────────
// T4 (YC2 2026-06-20) — 2 predicate Prisma DÙNG CHUNG cho lọc nick theo tầng NICK.
// CHỈ chạm cột ZaloAccount (archivedAt, zaloUid, status). TUYỆT ĐỐI KHÔNG đụng tầng
// FRIEND (Friend.relationshipKind='ghost') — trộn vào = lộ Friend-ma. Cũng KHÔNG nhúng
// orgId/ownerUserId/scope vào đây — caller tự AND thêm để giữ privacy + tenant.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Predicate "HIỂN THỊ ĐƯỢC" (đọc-only): nick còn sống HOẶC nick đã xóa nhưng ĐÃ TỪNG login
 * (zaloUid != null). Loại nick-ma (archivedAt != null mà zaloUid = null = chưa từng login).
 * Dùng cho list/detail chat. Nhúng relation: `zaloAccount: DISPLAYABLE_NICK_WHERE`.
 * Filter trực tiếp bảng ZaloAccount: `{ ...DISPLAYABLE_NICK_WHERE, orgId }`.
 */
export const DISPLAYABLE_NICK_WHERE: Prisma.ZaloAccountWhereInput = {
  OR: [
    { archivedAt: null },
    { archivedAt: { not: null }, zaloUid: { not: null } },
  ],
};

/** Predicate "GỬI ĐƯỢC": nick còn sống VÀ đang kết nối. */
export const ACTIVE_SEND_NICK_WHERE: Prisma.ZaloAccountWhereInput = {
  archivedAt: null,
  status: 'connected',
};

export async function getZaloScope(
  userId: string, orgId: string, role: string, purpose: 'content' | 'management' = 'content',
): Promise<ZaloScope> {
  const isOrgAdmin = purpose === 'management' && ['owner', 'admin'].includes(role);
  const accounts = await prisma.zaloAccount.findMany({
    where: { orgId, AND: [DISPLAYABLE_NICK_WHERE, ...(isOrgAdmin ? [] : [zaloContentWhere(userId)])] },
    select: { id: true, ownerUserId: true, archivedAt: true },
  });
  const active = accounts.filter(account => account.archivedAt === null);
  return {
    displayableIds: accounts.map(account => account.id),
    accessibleIds: active.map(account => account.id),
    isOrgAdmin,
    ownedIds: new Set(active.filter(account => account.ownerUserId === userId).map(account => account.id)),
  };
}

/**
 * Quick check: user có quyền manage (edit/delete/disconnect) account này không?
 * Rule: owner-of-nick HOẶC org admin.
 */
export function canManageAccount(
  accountOwnerUserId: string | null,
  userId: string,
  legacyRole: string,
): boolean {
  if (legacyRole === 'owner' || legacyRole === 'admin') return true;
  return accountOwnerUserId === userId;
}

/**
 * Phase Zalo Account Mutation Gate 2026-05-27 — gate cho mọi mutation
 * (POST/PUT/PATCH/DELETE) trên `:id` của ZaloAccount.
 *
 * Quy tắc: chỉ OWNER của nick hoặc ORG admin/owner mới được mutate.
 * Trưởng phòng KHÔNG được delete/login/proxy nick cấp dưới (đọc OK qua
 * requireAccountVisible).
 *
 * Sử dụng trong Fastify route preHandler hoặc đầu handler:
 *   const account = await requireAccountManagement(request, reply, accountId);
 *   if (!account) return;  // reply đã send 401/403/404
 *
 * Trả về account row { id, ownerUserId, orgId, status, ... } nếu pass,
 * hoặc null nếu đã reply error (caller phải return ngay).
 */
export async function requireAccountManagement(
  request: FastifyRequest,
  reply: FastifyReply,
  accountId: string,
  activeOnly = false,
): Promise<{ id: string; ownerUserId: string | null; orgId: string; status: string } | null> {
  const user = (request as any).user;
  if (!user) {
    reply.status(401).send({ error: 'Unauthorized' });
    return null;
  }
  // NOTE: KHÔNG lọc archivedAt ở đây — gate này dùng cho cả route /restore (cần tìm
  // được nick đã archived để khôi phục). Việc "ẩn nick đã xóa khỏi list/picker" do
  // getZaloScope + các endpoint LIST lo (đã lọc archivedAt 2026-06-10).
  const account = await prisma.zaloAccount.findFirst({
    where: { id: accountId, orgId: user.orgId, ...(activeOnly && { archivedAt: null }) },
    select: { id: true, ownerUserId: true, orgId: true, status: true },
  });
  if (!account) {
    reply.status(404).send({ error: 'Account not found' });
    return null;
  }
  if (!canManageAccount(account.ownerUserId, user.id, user.role)) {
    reply.status(403).send({
      error: 'Bạn không có quyền thao tác trên nick này',
      code: 'not_account_owner',
    });
    return null;
  }
  return account;
}

/**
 * Phase Zalo Account Mutation Gate 2026-05-27 — gate cho mọi READ endpoint
 * trên `:id` (uptime, status, labels-overview, friends-db nick-id, ...).
 *
 * Quy tắc: id PHẢI thuộc `getZaloScope().accessibleIds` (owner + ACL grant +
 * dept-subtree cascade nếu leader/deputy). Khác với requireAccountManagement,
 * trưởng phòng ĐƯỢC đọc nick cấp dưới.
 */
export async function requireAccountVisible(
  request: FastifyRequest,
  reply: FastifyReply,
  accountId: string,
): Promise<{ id: string; ownerUserId: string | null; orgId: string } | null> {
  const user = (request as any).user;
  if (!user) {
    reply.status(401).send({ error: 'Unauthorized' });
    return null;
  }
  const account = await prisma.zaloAccount.findFirst({
    where: { id: accountId, orgId: user.orgId },
    select: { id: true, ownerUserId: true, orgId: true },
  });
  if (!account) {
    reply.status(404).send({ error: 'Account not found' });
    return null;
  }
  const scope = await getZaloScope(user.id, user.orgId, user.role);
  // T6 (YC2): dùng displayableIds để XEM (gồm nick xóa-có-uid đọc-only). Gửi vẫn gate riêng (T7/T7b).
  if (!scope.isOrgAdmin && !scope.displayableIds.includes(accountId)) {
    reply.status(403).send({
      error: 'Bạn không có quyền xem nick này',
      code: 'not_in_scope',
    });
    return null;
  }
  return account;
}

/**
 * T7b (YC2 2026-06-20) — lý do CHẶN GỬI qua 1 nick, dùng chung mọi cửa gửi (chat/attachment/
 * media/public-api/automation) để thông điệp + mã lỗi nhất quán. Thứ tự ưu tiên: nick đã XÓA
 * (archivedAt) trước → chưa kết nối sau. null = gửi được.
 */
export function nickSendBlockReason(
  acc: { archivedAt: Date | null; status: string },
): { code: string; message: string } | null {
  if (acc.archivedAt) {
    return { code: 'NICK_ARCHIVED', message: 'Nick này đã bị xóa — chỉ xem lại lịch sử, không gửi được. Kết nối lại nick để tiếp tục.' };
  }
  if (acc.status !== 'connected') {
    return { code: 'NICK_NOT_CONNECTED', message: 'Nick Zalo chưa kết nối.' };
  }
  return null;
}
