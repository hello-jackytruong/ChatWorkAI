import { randomUUID } from 'node:crypto';
import type { McpOAuthConnection, Prisma } from '@prisma/client';
import { prisma, tenantTransaction, type TxClient } from '../../shared/database/prisma-client.js';
import { runSystemQuery, withTenant } from '../../shared/tenant/tenant-context.js';
import { logger } from '../../shared/utils/logger.js';
import type { JwtPayload } from '../auth/auth-service.js';
import { writeWorkspaceMcpAudit } from './workspace-audit.js';
import { lockMcpWorkspace } from './workspace-policy.js';

type OAuthLineage = { connectionId: string; generation: number };
type Scope = { orgId: string; userId?: string };
type Target = Scope & { actorId: string };
type FindIdentity = (userId: string) => Promise<JwtPayload | null>;
export type OAuthConnectionStatus = 'consented' | 'active' | 'paused' | 'access_lost' | 'expired' | 'unknown' | 'revoked';
export type OAuthGrantObservation = {
  issuer: string;
  grantId: string;
  orgId: string;
  userId: string;
  clientId: string;
  scopes: string[];
  stage: 'consent' | 'issued' | 'used' | 'backfill';
  status: 'consented' | 'active';
  expiresAt: Date | null;
};

export type OAuthConnectionLifecycle = {
  allowConsent(identity: JwtPayload): Promise<boolean>;
  observe(observation: OAuthGrantObservation): Promise<OAuthLineage | null>;
  isRevoked(issuer: string, grantId: string): Promise<boolean>;
  revokeGrant(issuer: string, grantId: string, observation?: OAuthGrantObservation): Promise<void>;
};

export type OAuthConnectionSource = {
  inspectGrant(grantId: string, findIdentity?: FindIdentity): Promise<{
    status: 'active' | 'consented' | 'access_lost' | 'unknown';
    observation?: OAuthGrantObservation;
  }>;
  revokeGrant(grantId: string): Promise<void>;
};

type Options = {
  findIdentity: FindIdentity;
  isEnabled(orgId: string): Promise<boolean>;
  canUseMcp(identity: JwtPayload): Promise<boolean>;
  getSource(issuer: string): OAuthConnectionSource | undefined;
};

const usageInterval = 5 * 60_000;
const projectionBatch = 64;
const concurrentProjections = 8;
const cleanupBatch = 32;

function ownership(scope: Scope) {
  return { orgId: scope.orgId, ...(scope.userId !== undefined ? { userId: scope.userId } : {}) };
}

function lineage(connection: McpOAuthConnection) {
  return { connectionId: connection.id, generation: connection.generation };
}

function sameOwner(row: McpOAuthConnection, observation: OAuthGrantObservation) {
  return row.orgId === observation.orgId && row.userId === observation.userId && row.clientId === observation.clientId;
}

function needsObservation(row: McpOAuthConnection, observation: OAuthGrantObservation, now: Date) {
  const { stage, expiresAt, scopes } = observation;
  if (stage === 'backfill') {
    if (observation.status === 'consented') return row.status === 'consented' && !!expiresAt && !row.expiresAt;
    return row.status === 'consented' || !!(expiresAt && (!row.expiresAt || expiresAt > row.expiresAt));
  }
  if (stage === 'consent') return !row.consentedAt || scopes.some((scope) => !row.scopes.includes(scope));
  if (stage === 'used') return !row.lastUsedAt || now.getTime() - row.lastUsedAt.getTime() >= usageInterval;
  return row.status === 'consented' || !!(row.consentedAt && !row.connectedAt) ||
    !!(expiresAt && (!row.expiresAt || expiresAt > row.expiresAt));
}

async function lifecycleAudit(tx: TxClient, row: McpOAuthConnection, operation: string, actorId: string, source: 'oauth' | 'settings' = 'oauth') {
  await writeWorkspaceMcpAudit({
    source, orgId: row.orgId, actorId, connectionId: row.id, clientId: row.clientId,
    operation, outcome: 'success', traceId: randomUUID(),
    ...(operation === 'oauth_backfill' && { reason: 'legacy_grant' }),
    ...(source === 'settings' && { details: { changedFields: ['revokedAt'] } }),
  }, tx);
}

export function createWorkspaceConnections(options: Options) {
  async function allowConsent(identity: JwtPayload) {
    return await options.isEnabled(identity.orgId) && await options.canUseMcp(identity);
  }

  // At token lookup the grant identifier is issuer-owned and the tenant may not
  // have been authenticated yet. Only the exact issuer/grant tuple is queried.
  async function isRevoked(issuer: string, grantId: string) {
    const row = await runSystemQuery(() => prisma.mcpOAuthConnection.findUnique({
      where: { issuer_grantId: { issuer, grantId } }, select: { revokedAt: true },
    }));
    return !!row?.revokedAt;
  }

  async function observe(observation: OAuthGrantObservation): Promise<OAuthLineage | null> {
    const { orgId, userId, issuer, grantId, clientId, stage, expiresAt, scopes } = observation;
    const where = { orgId, issuer, grantId };
    return withTenant(orgId, async () => {
      const now = new Date();
      const initial = await prisma.mcpOAuthConnection.findFirst({ where });
      if (initial) {
        if (initial.revokedAt || !sameOwner(initial, observation)) return null;
        if (!needsObservation(initial, observation, now)) return lineage(initial);
      }
      return tenantTransaction(async (tx) => {
        await lockMcpWorkspace(tx, orgId);
        const current = await tx.mcpOAuthConnection.findFirst({ where });
        if (current?.revokedAt || (current && !sameOwner(current, observation))) return null;
        if (current && !needsObservation(current, observation, now)) return lineage(current);
        const status = observation.status === 'active' ? 'active' : current?.status ?? 'consented';
        const connectedAt = current?.connectedAt ?? (stage === 'issued' && current?.consentedAt ? now : null);
        const consentedAt = current?.consentedAt ?? (stage === 'consent' ? now : null);
        const lastUsedAt = stage === 'used' ? now : current?.lastUsedAt ?? null;
        let latestExpiry = expiresAt;
        if (current?.status === 'active' &&
          (observation.status === 'consented' || (current.expiresAt && (!expiresAt || current.expiresAt > expiresAt)))) {
          latestExpiry = current.expiresAt;
        }
        const nextScopes = stage === 'consent' ? [...new Set([...(current?.scopes ?? []), ...scopes])] : current?.scopes ?? scopes;
        const data = { status, connectedAt, consentedAt, lastUsedAt, expiresAt: latestExpiry, scopes: nextScopes };
        if (!current) {
          const inserted = await tx.mcpOAuthConnection.createMany({
            data: [{ orgId, issuer, grantId, userId, clientId, ...data }], skipDuplicates: true,
          });
          // A tenant cannot claim an issuer grant that is indexed to another tenant.
          if (!inserted.count) return null;
          const created = await tx.mcpOAuthConnection.findFirstOrThrow({ where });
          const operation = stage === 'consent' ? 'oauth_consent' : 'oauth_backfill';
          await lifecycleAudit(tx, created, operation, userId);
          return lineage(created);
        }
        const updated = await tx.mcpOAuthConnection.updateMany({ where: { ...where, id: current.id, revokedAt: null }, data });
        if (!updated.count) return null;
        if (stage === 'consent') await lifecycleAudit(tx, current, 'oauth_consent', userId);
        else if (stage === 'issued' && connectedAt && !current.connectedAt) await lifecycleAudit(tx, current, 'oauth_connect', userId);
        else if (stage === 'backfill' && !current.consentedAt && current.status === 'consented' && status === 'active') {
          await lifecycleAudit(tx, current, 'oauth_backfill', userId);
        }
        return lineage(current);
      });
    }, { userId });
  }

  async function validateLineage(input: Required<Scope> & OAuthLineage) {
    return withTenant(input.orgId, async () => !!await prisma.mcpOAuthConnection.findFirst({
      where: { ...ownership(input), id: input.connectionId, generation: input.generation, revokedAt: null },
      select: { id: true },
    }));
  }

  function projectionRequest(orgId: string) {
    const identities = new Map<string, Promise<JwtPayload | null>>();
    const permissions = new Map<string, Promise<boolean>>();
    let enabled: Promise<boolean> | undefined;
    return {
      findIdentity(userId: string) {
        const pending = identities.get(userId) ?? options.findIdentity(userId);
        identities.set(userId, pending);
        return pending;
      },
      canUseMcp(identity: JwtPayload) {
        const pending = permissions.get(identity.id) ?? options.canUseMcp(identity);
        permissions.set(identity.id, pending);
        return pending;
      },
      isEnabled: () => enabled ??= options.isEnabled(orgId),
    };
  }

  async function projection(row: McpOAuthConnection, request: ReturnType<typeof projectionRequest>) {
    const view = {
      id: row.id, source: 'oauth' as const, userId: row.userId, clientId: row.clientId, scopes: row.scopes,
      consentedAt: row.consentedAt, connectedAt: row.connectedAt, lastUsedAt: row.lastUsedAt,
      expiresAt: row.expiresAt, revokedAt: row.revokedAt, cleanupPending: !!row.revokedAt && !row.cleanedAt,
    };
    if (row.revokedAt) return { ...view, status: 'revoked' as const };
    const fallback: OAuthConnectionStatus = row.expiresAt && row.expiresAt.getTime() <= Date.now() ? 'expired' : 'unknown';
    try {
      const state = await options.getSource(row.issuer)?.inspectGrant(row.grantId, request.findIdentity);
      if (!state || state.status === 'unknown') return { ...view, status: fallback };
      if (state.status === 'access_lost' || !state.observation || !sameOwner(row, state.observation)) {
        return { ...view, status: 'access_lost' as const };
      }
      const identity = await request.findIdentity(row.userId);
      if (!identity || identity.orgId !== row.orgId || !await request.canUseMcp(identity)) {
        return { ...view, status: 'access_lost' as const };
      }
      if (!await request.isEnabled()) return { ...view, status: 'paused' as const };
      if (state.status === 'consented' && row.status !== 'consented') return { ...view, status: fallback };
      return { ...view, expiresAt: state.observation.expiresAt ?? row.expiresAt, status: state.status };
    } catch (error) {
      logger.warn('[mcp-oauth] Connection state unavailable', { type: error instanceof Error ? error.name : 'UnknownError' });
      return { ...view, status: 'unknown' as const };
    }
  }

  async function list(input: Scope & {
    clientId?: string; connectionId?: string; status?: OAuthConnectionStatus; cursor?: string; limit?: number;
  }) {
    const where = {
      ...ownership(input),
      ...(input.clientId ? { clientId: input.clientId } : {}),
      ...(input.connectionId ? { id: input.connectionId } : {}),
    };
    return withTenant(input.orgId, async () => {
      const limit = Math.max(1, Math.min(50, Math.trunc(Number.isFinite(input.limit) ? input.limit! : 25)));
      const cursor = input.cursor ? await prisma.mcpOAuthConnection.findFirst({
        where: { ...where, AND: { id: input.cursor } }, select: { id: true, createdAt: true },
      }) : null;
      const items: Awaited<ReturnType<typeof projection>>[] = [];
      if (input.cursor && !cursor) return { items, nextCursor: null };
      const take = input.status ? projectionBatch : limit;
      const rows = await prisma.mcpOAuthConnection.findMany({
        where: {
          ...where,
          ...(cursor ? { OR: [
            { createdAt: { lt: cursor.createdAt } },
            { createdAt: cursor.createdAt, id: { lt: cursor.id } },
          ] } : {}),
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: take + 1,
      });
      const request = projectionRequest(input.orgId);
      let index = 0;
      const candidateCount = Math.min(take, rows.length);
      while (index < candidateCount && items.length < limit) {
        const candidates = rows.slice(index, Math.min(index + concurrentProjections, candidateCount));
        const projected = await Promise.all(candidates.map((row) => projection(row, request)));
        for (const item of projected) {
          index++;
          if (!input.status || item.status === input.status) items.push(item);
          if (items.length === limit) break;
        }
      }
      return { items, nextCursor: index < rows.length ? rows[index - 1]!.id : null };
    });
  }

  async function detail(scope: Scope, id: string) {
    return withTenant(scope.orgId, async () => {
      const row = await prisma.mcpOAuthConnection.findFirst({ where: { ...ownership(scope), id } });
      return row && projection(row, projectionRequest(scope.orgId));
    });
  }

  async function persistRevoke(
    orgId: string,
    where: Prisma.McpOAuthConnectionWhereInput,
    actorId: string,
    reason: 'settings' | 'issuer',
    { observation, authorize }: { observation?: OAuthGrantObservation; authorize?: () => Promise<void> } = {},
  ) {
    return withTenant(orgId, () => tenantTransaction(async (tx) => {
      // RBAC administration locks precede the MCP workspace lock.
      if (authorize) await authorize();
      await lockMcpWorkspace(tx, orgId);
      let row = await tx.mcpOAuthConnection.findFirst({ where: { ...where, orgId } });
      if (row?.revokedAt) return row;
      if (!row && observation) {
        const { issuer, grantId, userId, clientId, scopes, expiresAt } = observation;
        await tx.mcpOAuthConnection.createMany({
          data: [{ issuer, grantId, userId, orgId, clientId, scopes, expiresAt, status: 'consented' }], skipDuplicates: true,
        });
        row = await tx.mcpOAuthConnection.findFirst({ where: { ...where, orgId } });
      }
      if (!row) return null;
      const revoked = await tx.mcpOAuthConnection.update({
        where: { id: row.id, orgId, userId: row.userId, revokedAt: null },
        data: { status: 'revoked', revokedAt: new Date(), generation: { increment: 1 } },
      });
      await lifecycleAudit(tx, revoked, 'oauth_revoke', actorId, reason === 'settings' ? 'settings' : 'oauth');
      return revoked;
    }), { userId: actorId });
  }

  async function cleanup(row: McpOAuthConnection) {
    if (!row.revokedAt || row.cleanedAt) return row;
    try {
      const source = options.getSource(row.issuer);
      if (!source) return row;
      await source.revokeGrant(row.grantId);
      const cleanedAt = new Date();
      const query = { where: { id: row.id, orgId: row.orgId, revokedAt: { not: null }, cleanedAt: null }, data: { cleanedAt } };
      await withTenant(row.orgId, () => prisma.mcpOAuthConnection.updateMany(query));
      return { ...row, cleanedAt };
    } catch (error) {
      logger.warn('[mcp-oauth] Connection cleanup pending', { connectionId: row.id, type: error instanceof Error ? error.name : 'UnknownError' });
      return row;
    }
  }

  async function revoke(scope: Target, id: string, authorize?: () => Promise<void>) {
    const row = await persistRevoke(scope.orgId, { ...ownership(scope), id }, scope.actorId, 'settings', { authorize });
    return row && projection(await cleanup(row), projectionRequest(scope.orgId));
  }

  async function revokeGrant(issuer: string, grantId: string, observation?: OAuthGrantObservation) {
    const target = await runSystemQuery(() => prisma.mcpOAuthConnection.findUnique({
      where: { issuer_grantId: { issuer, grantId } }, select: { orgId: true, userId: true },
    })) ?? observation;
    if (!target) return;
    const row = await persistRevoke(target.orgId, { issuer, grantId }, target.userId, 'issuer', { observation });
    if (row) await cleanup(row);
  }

  async function retryCleanup(issuer: string) {
    const rows = await runSystemQuery(() => prisma.mcpOAuthConnection.findMany({
      where: { issuer, revokedAt: { not: null }, cleanedAt: null },
      orderBy: { revokedAt: 'asc' },
      take: cleanupBatch,
    }));
    for (const row of rows) await cleanup(row);
  }

  return { allowConsent, observe, isRevoked, validateLineage, list, detail, revoke, revokeGrant, retryCleanup };
}
