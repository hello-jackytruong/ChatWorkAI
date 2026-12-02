import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import jwt from '@fastify/jwt';
import bcrypt from 'bcryptjs';
import { changePassword } from '../../src/modules/auth/onboarding-service.js';
import { randomUUID } from 'node:crypto';
import { authMiddleware } from '../../src/modules/auth/auth-middleware.js';
import { issueRefreshToken, logoutByToken, rotateRefreshToken } from '../../src/modules/auth/refresh-token-service.js';
import { prisma } from '../../src/shared/database/prisma-client.js';

describe('current user and access session authorization', () => {
  const orgId = randomUUID();
  const id = randomUUID();
  const app = Fastify();
  beforeAll(async () => {
    await prisma.organization.create({ data: { id: orgId, name: 'Session fixture' } });
    await prisma.user.create({ data: { id, orgId, fullName: 'Fixture', role: 'member', passwordHash: 'fixture' } });
    await app.register(jwt, { secret: randomUUID() });
    app.get('/profile', { preHandler: authMiddleware }, req => ({ role: req.user.role }));
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
    await prisma.organization.deleteMany({ where: { id: orgId } });
    await prisma.$disconnect();
  });
  const get = (sid: string, tv = 0) => app.inject({
    url: '/profile',
    headers: { authorization: 'Bearer ' + app.jwt.sign({ id, orgId, role: 'admin', tv, sid, typ: 'access' }, { expiresIn: '15m' }) },
  });

  it('uses current privileges and keeps other sessions after single-session logout', async () => {
    const first = await issueRefreshToken(id);
    const second = await issueRefreshToken(id);
    expect((await get(first.familyId)).json()).toEqual({ role: 'member' });
    await logoutByToken(first.token);
    expect((await get(first.familyId)).statusCode).toBe(401);
    expect((await get(second.familyId)).statusCode).toBe(200);
  });

  it('denies credentials after a password version change or while the account is locked', async () => {
    const old = await issueRefreshToken(id);
    await prisma.user.update({ where: { id }, data: { jwtTokenVersion: { increment: 1 } } });
    try {
      expect((await get(old.familyId)).statusCode).toBe(401);
      await expect(rotateRefreshToken(old.token)).rejects.toMatchObject({ code: 'refresh_invalid' });
      const current = await issueRefreshToken(id);
      expect((await get(current.familyId, 1)).statusCode).toBe(200);
      await prisma.user.update({ where: { id }, data: { isActive: false } });
      expect((await get(current.familyId, 1)).statusCode).toBe(401);
    } finally {
      await prisma.user.update({ where: { id }, data: { isActive: true } });
    }
  });

  it('serializes concurrent password changes against the account version used to verify credentials', async () => {
    const currentPassword = `Fixture-password-${randomUUID()}`;
    const before = await prisma.user.update({
      where: { id }, data: { passwordHash: await bcrypt.hash(currentPassword, 4) },
      select: { jwtTokenVersion: true },
    });
    const first = 'FirstFixture42', second = 'SecondFixture42';
    const results = await Promise.allSettled([first, second].map(newPassword =>
      changePassword({ userId: id, currentPassword, newPassword }),
    ));
    expect(results.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    const current = await prisma.user.findUniqueOrThrow({ where: { id }, select: { jwtTokenVersion: true, passwordHash: true } });
    expect(current.jwtTokenVersion).toBe(before.jwtTokenVersion + 1);
    expect(await bcrypt.compare(results[0].status === 'fulfilled' ? first : second, current.passwordHash)).toBe(true);
  });
});
