/**
 * group-moderation-routes.ts — Group moderation, links, lifecycle, and polls.
 * Routes: /api/v1/zalo-accounts/:accountId/groups/:groupId/...
 */
import type { FastifyInstance } from 'fastify';
import { authMiddleware } from '../auth/auth-middleware.js';
import { zaloOps } from '../../shared/zalo-operations.js';
import { resolveAccount, checkAccess, handleError, requirePatGroupMembership } from './zalo-route-helpers.js';

const POLL_BOARD_TYPE = 3; // zca-js BoardType.Poll

async function hasGroupPoll(accountId: string, groupId: string, pollId: string): Promise<boolean> {
  const numericPollId = Number(pollId);
  if (!/^\d+$/.test(pollId) || !Number.isSafeInteger(numericPollId) || numericPollId < 1) return false;
  const count = 20;
  for (let page = 1; page <= 20; page++) {
    const board = await zaloOps.getGroupBoard(accountId, groupId, page, count);
    if (board.items.some(item => item.boardType === POLL_BOARD_TYPE && item.data.poll_id === numericPollId)) return true;
    if (board.items.length < count) return false;
  }
  return false;
}

export async function groupModerationRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authMiddleware);

  const BASE = '/api/v1/zalo-accounts/:accountId/groups';

  // ── Moderation ──────────────────────────────────────────────────────────────

  app.post<{ Params: { accountId: string; groupId: string }; Body: { userId: string } }>(`${BASE}/:groupId/block`, async (request, reply) => {
    const { accountId, groupId } = request.params;
    const { userId } = request.body ?? {};
    if (!userId) return reply.status(400).send({ error: 'userId is required' });
    try {
      await resolveAccount(accountId, request.user!.orgId);
      if (!(await checkAccess(request, reply, accountId, 'admin'))) return;
      return { result: await zaloOps.blockGroupMember(accountId, userId, groupId) };
    } catch (err) { return handleError(reply, err, 'blockGroupMember'); }
  });

  app.delete<{ Params: { accountId: string; groupId: string; userId: string } }>(`${BASE}/:groupId/block/:userId`, async (request, reply) => {
    const { accountId, groupId, userId } = request.params;
    try {
      await resolveAccount(accountId, request.user!.orgId);
      if (!(await checkAccess(request, reply, accountId, 'admin'))) return;
      return { result: await zaloOps.unblockGroupMember(accountId, userId, groupId) };
    } catch (err) { return handleError(reply, err, 'unblockGroupMember'); }
  });

  app.get<{ Params: { accountId: string; groupId: string } }>(`${BASE}/:groupId/blocked`, async (request, reply) => {
    const { accountId, groupId } = request.params;
    try {
      await resolveAccount(accountId, request.user!.orgId);
      if (!(await checkAccess(request, reply, accountId, 'read'))) return;
      if (request.mcpProvenance?.source === 'pat' && !await requirePatGroupMembership(reply, accountId, groupId)) return;
      return { blocked: await zaloOps.getGroupBlockedMembers(accountId, groupId) };
    } catch (err) { return handleError(reply, err, 'getGroupBlockedMembers'); }
  });

  app.get<{ Params: { accountId: string; groupId: string } }>(`${BASE}/:groupId/pending`, async (request, reply) => {
    const { accountId, groupId } = request.params;
    try {
      await resolveAccount(accountId, request.user!.orgId);
      if (!(await checkAccess(request, reply, accountId, 'read'))) return;
      if (request.mcpProvenance?.source === 'pat' && !await requirePatGroupMembership(reply, accountId, groupId)) return;
      return { pending: await zaloOps.getPendingGroupMembers(accountId, groupId) };
    } catch (err) { return handleError(reply, err, 'getPendingGroupMembers'); }
  });

  app.post<{
    Params: { accountId: string; groupId: string };
    Body: { userIds?: string[]; approve?: boolean };
  }>(`${BASE}/:groupId/pending/review`, async (request, reply) => {
    const { accountId, groupId } = request.params;
    const { userIds, approve } = request.body ?? {};
    if (!Array.isArray(userIds) || !userIds.length || userIds.length > 100
      || userIds.some(uid => typeof uid !== 'string' || !/^\d{1,30}$/.test(uid)) || typeof approve !== 'boolean') {
      return reply.status(400).send({ error: 'Valid userIds and approve are required' });
    }
    try {
      await resolveAccount(accountId, request.user!.orgId);
      if (!(await checkAccess(request, reply, accountId, 'admin'))) return;
      return { result: await zaloOps.reviewPendingGroupMembers(accountId, groupId, [...new Set(userIds)], approve) };
    } catch (err) { return handleError(reply, err, 'reviewPendingMemberRequest'); }
  });

  // ── Links ───────────────────────────────────────────────────────────────────

  app.get<{ Params: { accountId: string; groupId: string } }>(`${BASE}/:groupId/link`, async (request, reply) => {
    const { accountId, groupId } = request.params;
    try {
      await resolveAccount(accountId, request.user!.orgId);
      if (!(await checkAccess(request, reply, accountId, 'read'))) return;
      if (request.mcpProvenance?.source === 'pat' && !await requirePatGroupMembership(reply, accountId, groupId)) return;
      return { link: await zaloOps.getGroupLinkDetail(accountId, groupId) };
    } catch (err) { return handleError(reply, err, 'getGroupLinkDetail'); }
  });

  app.post<{ Params: { accountId: string; groupId: string } }>(`${BASE}/:groupId/link/enable`, async (request, reply) => {
    const { accountId, groupId } = request.params;
    try {
      await resolveAccount(accountId, request.user!.orgId);
      if (!(await checkAccess(request, reply, accountId, 'admin'))) return;
      return { result: await zaloOps.enableGroupLink(accountId, groupId) };
    } catch (err) { return handleError(reply, err, 'enableGroupLink'); }
  });

  app.post<{ Params: { accountId: string; groupId: string } }>(`${BASE}/:groupId/link/disable`, async (request, reply) => {
    const { accountId, groupId } = request.params;
    try {
      await resolveAccount(accountId, request.user!.orgId);
      if (!(await checkAccess(request, reply, accountId, 'admin'))) return;
      return { result: await zaloOps.disableGroupLink(accountId, groupId) };
    } catch (err) { return handleError(reply, err, 'disableGroupLink'); }
  });

  app.post<{ Params: { accountId: string }; Body: { linkId: string } }>(`/api/v1/zalo-accounts/:accountId/groups/join-link`, async (request, reply) => {
    const { accountId } = request.params;
    const { linkId } = request.body ?? {};
    if (!linkId) return reply.status(400).send({ error: 'linkId is required' });
    try {
      await resolveAccount(accountId, request.user!.orgId);
      if (!(await checkAccess(request, reply, accountId, 'chat'))) return;
      return { result: await zaloOps.joinGroupByLink(accountId, linkId) };
    } catch (err) { return handleError(reply, err, 'joinGroupByLink'); }
  });

  // ── Lifecycle ───────────────────────────────────────────────────────────────

  app.post<{ Params: { accountId: string; groupId: string } }>(`${BASE}/:groupId/leave`, async (request, reply) => {
    const { accountId, groupId } = request.params;
    try {
      await resolveAccount(accountId, request.user!.orgId);
      if (!(await checkAccess(request, reply, accountId, 'admin'))) return;
      return { result: await zaloOps.leaveGroup(accountId, groupId) };
    } catch (err) { return handleError(reply, err, 'leaveGroup'); }
  });

  app.post<{ Params: { accountId: string; groupId: string } }>(`${BASE}/:groupId/disperse`, async (request, reply) => {
    const { accountId, groupId } = request.params;
    try {
      await resolveAccount(accountId, request.user!.orgId);
      if (!(await checkAccess(request, reply, accountId, 'admin'))) return;
      return { result: await zaloOps.disperseGroup(accountId, groupId) };
    } catch (err) { return handleError(reply, err, 'disperseGroup'); }
  });

  // ── Polls ───────────────────────────────────────────────────────────────────

  app.get<{
    Params: { accountId: string; groupId: string };
    Querystring: { page?: string; limit?: string };
  }>(`${BASE}/:groupId/polls`, async (request, reply) => {
    const { accountId, groupId } = request.params;
    const page = Math.max(1, Number.parseInt(request.query.page ?? '', 10) || 1);
    const limit = Math.min(20, Math.max(1, Number.parseInt(request.query.limit ?? '', 10) || 20));
    try {
      await resolveAccount(accountId, request.user!.orgId);
      if (!(await checkAccess(request, reply, accountId, 'read'))) return;
      if (request.mcpProvenance?.source === 'pat' && !await requirePatGroupMembership(reply, accountId, groupId)) return;
      const board = await zaloOps.getGroupBoard(accountId, groupId, page, limit);
      return {
        polls: board.items.filter(item => item.boardType === POLL_BOARD_TYPE).map(item => item.data),
        page, limit, hasMore: board.items.length === limit,
      };
    } catch (err) { return handleError(reply, err, 'getListBoard'); }
  });

  app.post<{
    Params: { accountId: string; groupId: string };
    Body: { question: string; options: string[]; multi?: boolean; anonymous?: boolean; expireMs?: number };
  }>(`${BASE}/:groupId/polls`, async (request, reply) => {
    const { accountId, groupId } = request.params;
    const { question, options, multi, anonymous, expireMs } = request.body ?? {};
    if (!question || !Array.isArray(options) || options.length < 2) {
      return reply.status(400).send({ error: 'question and at least 2 options are required' });
    }
    try {
      await resolveAccount(accountId, request.user!.orgId);
      if (!(await checkAccess(request, reply, accountId, 'admin'))) return;
      const pollOptions = { question, options, multi: multi ?? false, anonymous: anonymous ?? false, expireMs };
      return reply.status(201).send({ poll: await zaloOps.createPoll(accountId, pollOptions, groupId) });
    } catch (err) { return handleError(reply, err, 'createPoll'); }
  });

  app.get<{ Params: { accountId: string; groupId: string; pollId: string } }>(`${BASE}/:groupId/polls/:pollId`, async (request, reply) => {
    const { accountId, groupId, pollId } = request.params;
    try {
      await resolveAccount(accountId, request.user!.orgId);
      if (!(await checkAccess(request, reply, accountId, 'read'))) return;
      if (request.mcpProvenance?.source === 'pat' && !await requirePatGroupMembership(reply, accountId, groupId)) return;
      if (!(await hasGroupPoll(accountId, groupId, pollId))) {
        return reply.status(404).send({ error: 'Poll was not found on this group board' });
      }
      return { poll: await zaloOps.getPollDetail(accountId, pollId) };
    } catch (err) { return handleError(reply, err, 'getPollDetail'); }
  });

  app.post<{
    Params: { accountId: string; groupId: string; pollId: string };
    Body: { optionIds: number[] };
  }>(`${BASE}/:groupId/polls/:pollId/vote`, async (request, reply) => {
    const { accountId, groupId, pollId } = request.params;
    const { optionIds } = request.body ?? {};
    if (!Array.isArray(optionIds) || optionIds.length === 0) {
      return reply.status(400).send({ error: 'optionIds array is required' });
    }
    try {
      await resolveAccount(accountId, request.user!.orgId);
      if (!(await checkAccess(request, reply, accountId, 'chat'))) return;
      if (!(await hasGroupPoll(accountId, groupId, pollId))) {
        return reply.status(404).send({ error: 'Poll was not found on this group board' });
      }
      return { result: await zaloOps.votePoll(accountId, pollId, optionIds, groupId) };
    } catch (err) { return handleError(reply, err, 'votePoll'); }
  });

  app.post<{ Params: { accountId: string; groupId: string; pollId: string } }>(`${BASE}/:groupId/polls/:pollId/lock`, async (request, reply) => {
    const { accountId, groupId, pollId } = request.params;
    try {
      await resolveAccount(accountId, request.user!.orgId);
      if (!(await checkAccess(request, reply, accountId, 'admin'))) return;
      if (!(await hasGroupPoll(accountId, groupId, pollId))) {
        return reply.status(404).send({ error: 'Poll was not found on this group board' });
      }
      return { result: await zaloOps.lockPoll(accountId, pollId) };
    } catch (err) { return handleError(reply, err, 'lockPoll'); }
  });

  app.post<{ Params: { accountId: string; groupId: string; pollId: string } }>(`${BASE}/:groupId/polls/:pollId/share`, async (request, reply) => {
    const { accountId, groupId, pollId } = request.params;
    try {
      await resolveAccount(accountId, request.user!.orgId);
      if (!(await checkAccess(request, reply, accountId, 'chat'))) return;
      if (!(await hasGroupPoll(accountId, groupId, pollId))) {
        return reply.status(404).send({ error: 'Poll was not found on this group board' });
      }
      return { result: await zaloOps.sharePoll(accountId, pollId) };
    } catch (err) { return handleError(reply, err, 'sharePoll'); }
  });
}
