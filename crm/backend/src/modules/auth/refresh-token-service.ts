/**
 * refresh-token-service.ts — Phase 2 token hardening (Bảo mật xác thực 2026-06-08)
 *
 * Refresh token rotation + reuse-detection + grace window.
 *
 *   issue      -> sinh token opaque random, LƯU sha256 hash (không lưu plaintext)
 *   rotate     -> single-use: cấp token mới cùng family, đánh dấu token cũ usedAt
 *   reuse      -> token đã dùng/đã revoke (ngoài grace) bị gửi lại => đánh cắp
 *                 => revoke CẢ family (đá mọi thiết bị của session đó)
 *   grace      -> token vừa xoay trong refreshGraceMs bị gửi lại (race đa tab)
 *                 => cấp token mới, KHÔNG coi là reuse
 *
 *   login ──issue──▶ T1(family F)
 *   refresh(T1) ──rotate──▶ T2(F), T1.usedAt=now
 *   refresh(T1 lần 2, trong grace) ──▶ T3(F)  (benign race)
 *   refresh(T1 lần 2, ngoài grace) ──▶ REUSE => revoke family F
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { prisma, tenantTransaction, type TxClient } from '../../shared/database/prisma-client.js';
import { runSystemQuery } from '../../shared/tenant/tenant-context.js';
import { config } from '../../config/index.js';
import { auditSecurityCritical } from './security-audit.js';

export interface DeviceMeta {
  ip?: string | null;
  userAgent?: string | null;
}

/** Token cấp cho client (plaintext) + metadata. Plaintext CHỈ trả về một lần. */
export interface IssuedRefreshToken {
  id: string;
  token: string;
  familyId: string;
  expiresAt: Date;
  tokenVersion: number;
}

export class RefreshReuseError extends Error {
  code = 'refresh_reuse' as const;
  constructor() {
    super('Refresh token đã bị dùng lại — session bị thu hồi. Đăng nhập lại.');
  }
}
export class RefreshInvalidError extends Error {
  code = 'refresh_invalid' as const;
  constructor() {
    super('Refresh token không hợp lệ hoặc đã hết hạn.');
  }
}

function hashToken(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

/** Sinh token opaque 32 byte base64url. */
function newOpaqueToken(): string {
  return randomBytes(32).toString('base64url');
}

async function createRefreshToken(
  tx: TxClient, userId: string, tokenVersion: number, meta: DeviceMeta, familyId: string, expiresAt: Date,
): Promise<IssuedRefreshToken> {
  const token = newOpaqueToken();
  const { id } = await tx.refreshToken.create({
    data: {
      userId, tokenHash: hashToken(token), tokenVersion, familyId, expiresAt,
      createdIp: meta.ip ?? null, userAgent: meta.userAgent ?? null,
    },
    select: { id: true },
  });
  return { id, token, familyId, expiresAt, tokenVersion };
}

async function lockAccount(tx: TxClient, userId: string) {
  const [user] = await tx.$queryRaw<{ active: boolean; version: number }[]>`
    SELECT is_active AS active, jwt_token_version AS version FROM users WHERE id = ${userId} FOR UPDATE
  `;
  return user;
}

export async function issueRefreshToken(
  userId: string, meta: DeviceMeta = {}, expectedVersion?: number,
): Promise<IssuedRefreshToken> {
  return runSystemQuery(() => tenantTransaction(async tx => {
    const user = await lockAccount(tx, userId);
    if (!user?.active || (expectedVersion !== undefined && expectedVersion !== user.version)) {
      throw new RefreshInvalidError();
    }
    const expiresAt = new Date(Date.now() + Math.min(config.refreshTokenTtlMs, config.refreshFamilyMaxMs));
    return createRefreshToken(tx, userId, user.version, meta, randomUUID(), expiresAt);
  }));
}

function revokeFamily(tx: TxClient, userId: string, familyId: string) {
  return tx.refreshToken.updateMany({ where: { userId, familyId, revokedAt: null }, data: { revokedAt: new Date() } });
}

export async function logoutByToken(rawToken: string): Promise<{ userId: string } | null> {
  return runSystemQuery(() => tenantTransaction(async tx => {
    const rec = await tx.refreshToken.findUnique({
      where: { tokenHash: hashToken(rawToken) },
      select: { familyId: true, userId: true },
    });
    if (!rec || !await lockAccount(tx, rec.userId)) return null;
    await revokeFamily(tx, rec.userId, rec.familyId);
    return { userId: rec.userId };
  }));
}

export async function rotateRefreshToken(
  rawToken: string, meta: DeviceMeta = {},
): Promise<IssuedRefreshToken & { userId: string }> {
  const tokenHash = hashToken(rawToken);
  const identity = await runSystemQuery(() => prisma.refreshToken.findUnique({
    where: { tokenHash }, select: { userId: true },
  }));
  if (!identity) throw new RefreshInvalidError();

  const result = await runSystemQuery(() => tenantTransaction(async tx => {
    const user = await lockAccount(tx, identity.userId);
    const rec = await tx.refreshToken.findUnique({ where: { tokenHash } });
    if (!user?.active || !rec || rec.userId !== identity.userId || rec.tokenVersion !== user.version) {
      throw new RefreshInvalidError();
    }
    const { userId, familyId } = rec;
    const now = Date.now();
    const inGrace = rec.usedAt && config.refreshGraceMs > 0 &&
      now - rec.usedAt.getTime() <= config.refreshGraceMs && rec.expiresAt.getTime() > now;
    if (rec.revokedAt || (rec.usedAt && !inGrace)) {
      await revokeFamily(tx, userId, familyId);
      return { kind: 'reuse' as const, userId, familyId, reason: rec.revokedAt ? 'revoked_token_presented' : 'used_token_replayed' };
    }

    if (rec.expiresAt.getTime() <= now) throw new RefreshInvalidError();
    const oldest = await tx.refreshToken.findFirst({
      where: { userId, familyId }, orderBy: { createdAt: 'asc' }, select: { createdAt: true },
    });
    const deadline = (oldest?.createdAt ?? rec.createdAt).getTime() + config.refreshFamilyMaxMs;
    if (deadline <= now) {
      await revokeFamily(tx, userId, familyId);
      return { kind: 'expired' as const };
    }
    const expiresAt = new Date(Math.min(inGrace ? rec.expiresAt.getTime() : now + config.refreshTokenTtlMs, deadline));
    const issued = await createRefreshToken(tx, userId, user.version, meta, familyId, expiresAt);
    if (!inGrace) {
      await tx.refreshToken.update({
        where: { id: rec.id }, data: { usedAt: new Date(now), replacedById: issued.id },
      });
    }
    return { kind: 'issued' as const, issued: { ...issued, userId } };
  }));

  // Report rejection only after the transaction commits the revocation.
  if (result.kind === 'reuse') {
    await auditSecurityCritical({
      action: 'refresh_reuse', userId: result.userId,
      details: { familyId: result.familyId, reason: result.reason, ip: meta.ip ?? null },
    });
    throw new RefreshReuseError();
  }
  if (result.kind !== 'issued') throw new RefreshInvalidError();
  return result.issued;
}
