// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { allowedAssistantPages } from './chatbot-access';
import { router } from './index';

const { canAccess } = vi.hoisted(() => ({ canAccess: vi.fn() }));
vi.mock('@/stores/auth', () => ({
  useAuthStore: () => ({ token: 'session', user: { passwordChangedAt: '2026-10-01' }, canAccess }),
}));

describe('assistant workspace permissions', () => {
  it('does not open the assistant workspace through generic settings or conversation access', () => {
    expect(allowedAssistantPages(resource => ['settings', 'conversation'].includes(resource))).toEqual([]);
  });

  it('shows documentation and history only with their own permissions', () => {
    const pages = allowedAssistantPages(resource => ['chatbot_knowledge', 'chatbot_history'].includes(resource));
    expect(pages.map(page => page.path)).toEqual(['documents', 'lessons', 'history']);
  });
});

describe('customer dossier permissions', () => {
  it('requires the same authenticated Contact access as the customer list', () => {
    expect(router.resolve('/contacts/customer-profiles').meta).toMatchObject({ requiresAuth: true, resource: 'contact' });
  });

  it('blocks direct navigation with settings permission and allows Contact access', async () => {
    await router.push('/login');
    canAccess.mockImplementation((resource: string) => resource === 'settings');
    await router.push('/contacts/customer-profiles');
    expect(router.currentRoute.value.path).toBe('/login');

    canAccess.mockImplementation((resource: string, action: string) => resource === 'contact' && action === 'access');
    await router.push('/contacts/customer-profiles');
    expect(router.currentRoute.value.name).toBe('CustomerProfiles');
  });
});
