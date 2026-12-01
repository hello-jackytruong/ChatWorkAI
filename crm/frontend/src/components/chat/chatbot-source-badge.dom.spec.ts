// @vitest-environment jsdom
import { mount } from '@vue/test-utils';
import { describe, it, expect } from 'vitest';
import MessageSourceBadge from './MessageSourceBadge.vue';
import type { Message } from '@/composables/use-chat';
const mountBadge = (data: Partial<Message>) =>
  mount(MessageSourceBadge, {
    props: { message: { senderType: 'self', sentAt: '2026-03-14T12:00:00Z', ...data } as Message },
    global: {
      stubs: {
        RouterLink: {
          props: ['to'],
          template: '<a :href="to.path + \'?runId=\' + to.query.runId"><slot/></a>',
        },
      },
    },
  });
describe('chatbot sender identity', () => {
  it('links an employee-approved AI reply to its exact run', () => {
    const el = mountBadge({
      sentVia: 'automation',
      metadata: {
        sender: { kind: 'bot_ai', name: 'Tuyển sinh' },
        chatbot: { runId: 'r1', approvedBy: 'sale' },
      },
    });
    expect(el.text()).toContain('nhân viên duyệt');
    expect(el.get('a').attributes('href')).toBe('/assistants/history?runId=r1');
  });
  it.each(['pending', 'unattributed_self'])(
    'keeps an uncertain self receipt distinct from a salesperson',
    (via) => {
      expect(mountBadge({ sentVia: via }).text()).toMatch(/đối soát|chưa rõ người gửi/i);
    },
  );
});
