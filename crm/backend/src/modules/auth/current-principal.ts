import { prisma, type TxClient } from '../../shared/database/prisma-client.js';
import { withTenant } from '../../shared/tenant/tenant-context.js';

export interface PrincipalClaim {
  id: string;
  orgId: string;
  tv?: number;
  sid?: string;
}

/** Re-read authorization state for the verified organization and credential. */
export async function loadCurrentPrincipal(claim: PrincipalClaim, requireSession = true, tx?: TxClient) {
  if (!claim.id || !claim.orgId || !Number.isSafeInteger(claim.tv) ||
      (requireSession && (typeof claim.sid !== 'string' || !claim.sid))) return null;

  const query = (db: Pick<TxClient, 'user'>) => db.user.findFirst({
    where: {
      id: claim.id, orgId: claim.orgId, isActive: true, jwtTokenVersion: claim.tv,
      ...(requireSession && {
        refreshTokens: {
          some: { familyId: claim.sid, tokenVersion: claim.tv, revokedAt: null, expiresAt: { gt: new Date() } },
        },
      }),
    },
    select: { id: true, orgId: true, role: true, email: true, phone: true, jwtTokenVersion: true },
  });
  const user = tx ? await query(tx) : await withTenant(claim.orgId, () => query(prisma));
  return user && {
    id: user.id,
    orgId: user.orgId,
    role: user.role,
    email: user.email ?? user.phone ?? user.id,
    tv: user.jwtTokenVersion,
  };
}
