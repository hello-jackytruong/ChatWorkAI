import Fastify from 'fastify';
import { afterAll, beforeEach, expect, it, vi } from 'vitest';

const { db, contactVisible, nickAccess } = vi.hoisted(() => ({
  db: {
    contact: { findFirst: vi.fn() },
    appointment: { findFirst: vi.fn(), create: vi.fn(), update: vi.fn() },
    conversation: { findFirst: vi.fn(), updateMany: vi.fn() },
  },
  contactVisible: vi.fn(),
  nickAccess: vi.fn(),
}));
vi.mock('../src/shared/database/prisma-client.js', () => ({ prisma: db, tenantTransaction: vi.fn() }));
vi.mock('../src/modules/auth/auth-middleware.js', () => ({
  authMiddleware: async (req: any) => { req.user = { id: 'user', orgId: 'org', role: 'member' }; },
}));
vi.mock('../src/modules/rbac/permission-group-service.js', () => ({ userHasGrant: async () => true }));
vi.mock('../src/modules/zalo/zalo-access-middleware.js', () => ({
  requireZaloAccess: () => async () => {}, checkZaloAccess: nickAccess,
}));
vi.mock('../src/modules/contacts/contact-scope.js', async (original) => ({
  ...await original<typeof import('../src/modules/contacts/contact-scope.js')>(),
  assertContactVisible: contactVisible, attachContactCollaboratorByUser: vi.fn(), getContactScope: vi.fn(),
}));

import { appointmentRoutes } from '../src/modules/contacts/appointment-routes.js';
import { chatRoutes } from '../src/modules/chat/chat-routes.js';

const app = Fastify();
await app.register(appointmentRoutes);
await app.register(chatRoutes);
afterAll(() => app.close());

beforeEach(() => {
  vi.resetAllMocks();
  db.contact.findFirst.mockResolvedValue(null);
  db.appointment.findFirst.mockResolvedValue(null);
  db.conversation.findFirst.mockResolvedValue({ zaloAccountId: 'nick', isVirtual: false, contactId: null });
  contactVisible.mockResolvedValue(false);
  nickAccess.mockResolvedValue('no_grant');
});

it('blocks appointment creation, rescheduling and completion for a contact outside the caller scope', async () => {
  expect((await app.inject({
    method: 'POST', url: '/api/v1/appointments', payload: { contactId: 'contact', appointmentDate: '2026-12-01' },
  })).statusCode).toBe(404);
  expect((await app.inject({
    method: 'PUT', url: '/api/v1/appointments/appointment', payload: { appointmentTime: '09:00' },
  })).statusCode).toBe(404);
  expect((await app.inject({
    method: 'PATCH', url: '/api/v1/appointments/appointment/status', payload: { status: 'completed' },
  })).statusCode).toBe(404);
  expect(db.appointment.create).not.toHaveBeenCalled();
  expect(db.appointment.update).not.toHaveBeenCalled();
});

it('clears unread only on a conversation accessible to the caller', async () => {
  const markRead = () => app.inject({ method: 'POST', url: '/api/v1/conversations/conversation/mark-read' });
  expect((await markRead()).statusCode).toBe(403);
  expect(db.conversation.updateMany).not.toHaveBeenCalled();
  nickAccess.mockResolvedValue('ok');
  expect((await markRead()).json()).toEqual({ success: true });
  expect(db.conversation.updateMany).toHaveBeenCalledWith({
    where: { id: 'conversation', orgId: 'org' }, data: { unreadCount: 0 },
  });
});
