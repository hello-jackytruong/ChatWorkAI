import { randomUUID } from 'node:crypto';
import fastifyJwt from '@fastify/jwt';
import Fastify from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { signFixtureAccess } from './auth-session-fixture.js';
import { createChatbotDb } from './chatbot-db-fixture.js';

describe.runIf(process.env.CHATBOT_DB_TEST === '1')('concurrent workspace tag assignments on PostgreSQL', () => {
  const orgId = randomUUID();
  const userId = randomUUID();
  const accountId = randomUUID();
  const contactId = randomUUID();
  const friendId = randomUUID();
  const app = Fastify();
  let ownerAuthorization: string;
  let database: Awaited<ReturnType<typeof createChatbotDb>>;
  let prisma: typeof import('../src/shared/database/prisma-client.js').prisma;
  let tags: typeof import('../src/modules/tags/tag-service.js');

  beforeAll(async () => {
    database = await createChatbotDb();
    vi.stubEnv('DATABASE_URL', database.url);
    ({ prisma } = await import('../src/shared/database/prisma-client.js'));
    tags = await import('../src/modules/tags/tag-service.js');
    await prisma.organization.create({ data: { id: orgId, name: 'Workspace' } });
    await prisma.user.create({
      data: { id: userId, orgId, email: 'owner@example.test', fullName: 'Owner', passwordHash: 'fixture', role: 'owner' },
    });
    await prisma.zaloAccount.create({ data: { id: accountId, orgId, ownerUserId: userId } });
    await prisma.contact.create({ data: { id: contactId, orgId, tags: ['legacy'] } });
    await prisma.friend.create({
      data: { id: friendId, orgId, contactId, zaloAccountId: accountId, zaloUidInNick: 'fixture', crmTagsPerNick: ['legacy'] },
    });
    const { crmTagRoutes } = await import('../src/modules/contacts/crm-tag-routes.js');
    await app.register(fastifyJwt, { secret: 'workspace-tag-concurrency-test-secret' });
    await app.register(crmTagRoutes);
    await app.ready();
    ownerAuthorization = 'Bearer ' + await signFixtureAccess(app, database.pool, userId, orgId);
  }, 60_000);

  afterAll(async () => {
    try {
      await app.close();
      await prisma?.$disconnect();
    } finally {
      await database?.close();
      vi.unstubAllEnvs();
    }
  });

  async function waitForBlockedWrites(count: number) {
    await vi.waitFor(async () => {
      const blocked = await database.pool.query(`
        SELECT pid FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'
      `);
      expect(blocked.rowCount).toBe(count);
    }, { timeout: 3000 });
  }

  async function race(
    scope: 'friend' | 'crm', ownerId: string, first: () => Promise<unknown>, second: () => Promise<unknown>,
  ) {
    const lock = await database.pool.connect();
    try {
      await lock.query('BEGIN');
      if (scope === 'friend') {
        await lock.query('SELECT id FROM friends WHERE id=$1 FOR NO KEY UPDATE', [ownerId]);
      } else {
        await lock.query('SELECT id FROM contacts WHERE id=$1 FOR NO KEY UPDATE', [ownerId]);
      }
      const pending = [Promise.allSettled([first()])];
      try {
        // Queue the first operation before starting the second. A stale JSON read in the
        // second operation sees the old row even though its write runs after the first.
        await waitForBlockedWrites(1);
        pending.push(Promise.allSettled([second()]));
        await waitForBlockedWrites(2);
      } finally {
        await lock.query('ROLLBACK');
        for (const outcome of (await Promise.all(pending)).flat()) {
          if (outcome.status === 'rejected') throw outcome.reason;
        }
      }
    } finally {
      lock.release();
    }
  }

  it.each(['friend', 'crm'] as const)('keeps %s junctions and legacy slugs consistent when assignments overlap', async (scope) => {
    const source = scope === 'friend' ? 'manual_per_nick' : 'manual_crm';
    const [firstId, secondId, thirdId] = [randomUUID(), randomUUID(), randomUUID()];
    await prisma.tag.createMany({ data: [
      { id: firstId, orgId, name: 'First', slug: 'first', scope, source },
      { id: secondId, orgId, name: 'Second', slug: 'second', scope, source },
      { id: thirdId, orgId, name: 'Third', slug: 'third', scope, source },
    ] });

    const add = (tagId: string) => scope === 'friend'
      ? tags.addFriendTag({ friendId, tagId, addedBy: userId, source, manualOnly: true })
      : tags.addCrmTag({ contactId, tagId, addedBy: userId, source, manualOnly: true });
    const remove = (tagId: string) => scope === 'friend'
      ? tags.removeFriendTag({ friendId, tagId, removedBy: userId })
      : tags.removeCrmTag({ contactId, tagId, removedBy: userId });
    const activeSlugs = async () => (scope === 'friend'
      ? await tags.getFriendTags(friendId)
      : await tags.getCrmTags(contactId)).map(({ tag }) => tag.slug);
    const legacySlugs = async () => scope === 'friend'
      ? (await prisma.friend.findUniqueOrThrow({ where: { id: friendId } })).crmTagsPerNick
      : (await prisma.contact.findUniqueOrThrow({ where: { id: contactId } })).tags;

    const ownerId = scope === 'friend' ? friendId : contactId;
    await race(scope, ownerId, () => add(firstId), () => add(secondId));
    expect(await activeSlugs()).toEqual(expect.arrayContaining(['first', 'second']));
    expect(await legacySlugs()).toEqual(expect.arrayContaining(['legacy', 'first', 'second']));

    await race(scope, ownerId, () => remove(firstId), () => add(thirdId));
    expect((await activeSlugs()).sort()).toEqual(['second', 'third']);
    expect([...(await legacySlugs() as string[])].sort()).toEqual(['legacy', 'second', 'third']);
  }, 15_000);

  it('preserves a manual Friend assignment during Zalo label sync', async () => {
    const { syncLabelsForAccount } = await import('../src/modules/zalo/zalo-labels-routes.js');
    const { zaloPool } = await import('../src/modules/zalo/zalo-pool.js');
    const getLabels = vi.fn();
    const api = vi.spyOn(zaloPool, 'getApi').mockReturnValue({ getLabels } as ReturnType<typeof zaloPool.getApi>);
    try {
      const friend = await prisma.friend.create({
        data: { orgId, contactId, zaloAccountId: accountId, zaloUidInNick: 'synced', crmTagsPerNick: ['keep', '🔵 Old'] },
      });
      const tag = await prisma.tag.create({
        data: { orgId, name: 'Manual', slug: 'manual', scope: 'friend', source: 'manual_per_nick' },
      });

      await race('friend', friend.id, () => tags.addFriendTag({
        friendId: friend.id, tagId: tag.id, addedBy: userId, source: 'manual_per_nick', manualOnly: true,
      }), async () => {
        const synced = await syncLabelsForAccount(accountId, orgId, {
          affectedUidsOnly: ['synced'],
          seedLabelData: [{ id: 42, text: 'Current', textKey: 'Current', color: '#112233', conversations: ['synced'] }],
        });
        expect(synced.friendsUpdated).toBe(1);
      });

      expect(getLabels).not.toHaveBeenCalled();
      const refreshed = await prisma.friend.findUniqueOrThrow({ where: { id: friend.id } });
      expect(refreshed.zaloLabels).toEqual([{ id: 42, name: 'Current', color: '#112233', emoji: null }]);
      expect(refreshed.crmTagsPerNick).toEqual(['keep', 'manual', '🔵 Current']);
    } finally {
      api.mockRestore();
    }
  }, 15_000);

  it.each(['PATCH', 'DELETE'] as const)('preserves a manual Contact assignment during legacy CRM tag %s', async (method) => {
    const original = `old-${method.toLowerCase()}`;
    const contact = await prisma.contact.create({ data: { orgId, tags: ['keep', original, original] } });
    const legacyTag = await prisma.crmTag.create({ data: { orgId, name: original } });
    const tag = await prisma.tag.create({
      data: { orgId, name: `Manual ${method}`, slug: `manual-${method.toLowerCase()}`, scope: 'crm', source: 'manual_crm' },
    });

    await race('crm', contact.id, () => tags.addCrmTag({
      contactId: contact.id, tagId: tag.id, addedBy: userId, source: 'manual_crm', manualOnly: true,
    }), async () => {
      const response = await app.inject({
        method, url: `/api/v1/crm-tags/${legacyTag.id}`, headers: { authorization: ownerAuthorization },
        payload: method === 'PATCH' ? { name: 'Renamed' } : { removeFromContacts: true },
      });
      expect(response.statusCode, response.body).toBe(200);
    });

    const refreshed = await prisma.contact.findUniqueOrThrow({ where: { id: contact.id } });
    // Assignment deduplicates legacy slugs before the settings write resumes.
    expect(refreshed.tags).toEqual(method === 'PATCH' ? ['keep', 'Renamed', tag.slug] : ['keep', tag.slug]);
  }, 15_000);
});
