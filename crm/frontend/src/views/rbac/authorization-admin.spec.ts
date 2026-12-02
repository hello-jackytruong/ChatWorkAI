// @vitest-environment jsdom
import { createPinia } from 'pinia';
import { mount } from '@vue/test-utils';
import { describe, expect, it, vi } from 'vitest';
import UserEditPanel from '@/components/rbac/UserEditPanel.vue';
import type { RbacUser } from '@/stores/rbac';

vi.mock('@/api/index', () => ({ api: { get: vi.fn().mockResolvedValue({ data: [] }) } }));

function showProfile(currentUserRole: string, role: string, canEditProfile = false) {
  const user = {
    id: 'target-fixture',
    fullName: 'Fixture Employee',
    email: 'fixture@example.invalid',
    isActive: true,
    role,
  } as RbacUser;
  return mount(UserEditPanel, {
    props: { open: true, user, currentUserRole, currentUserId: 'actor-fixture', canEditProfile },
    global: { plugins: [createPinia()], stubs: { RouterLink: true, VIcon: true } },
  });
}

describe('employee administration controls', () => {
  it('keeps name editing available to an HR user with profile edit access', () => {
    const panel = showProfile('member', 'member', true);
    expect(panel.get('input:not([type])').attributes('disabled')).toBeUndefined();
    expect(panel.get('input[type=email]').attributes('disabled')).toBeDefined();
    expect(panel.text()).not.toContain('Đặt lại mật khẩu');
    expect(panel.find('[aria-label="Gán nhóm quyền"]').exists()).toBe(false);
  });

  it('disables identity changes and hides credential reset on an owner profile viewed by an admin', () => {
    const panel = showProfile('admin', 'owner');
    expect(panel.get('input[type=email]').attributes('disabled')).toBeDefined();
    expect(panel.text()).not.toContain('Đặt lại mật khẩu');
    expect(panel.find('[aria-label="Gán nhóm quyền"]').exists()).toBe(false);
  });

  it('shows assignment and reset controls to an owner managing an ordinary employee', () => {
    const panel = showProfile('owner', 'member');
    expect(panel.get('input[type=email]').attributes('disabled')).toBeUndefined();
    expect(panel.text()).toContain('Đặt lại mật khẩu');
    expect(panel.find('[aria-label="Gán nhóm quyền"]').exists()).toBe(true);
  });
});
