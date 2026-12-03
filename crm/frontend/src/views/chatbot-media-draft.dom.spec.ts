// @vitest-environment jsdom
import { mount } from '@vue/test-utils';
import { it, expect } from 'vitest';
import DraftPlanEditor from '@/components/chatbot/DraftPlanEditor.vue';
import type { ReplyPlan } from '@/api/chatbot';

it('previews media-only drafts and approves the versioned selection', async () => {
  const item = { id: 'pub', assetId: 'asset', version: 'revision', kind: 'image' as const, name: 'Lịch HSK3' };
  const plan = { version: 2, messages: [], reaction: null, media: [item] } as ReplyPlan;
  const editor = mount(DraftPlanEditor, { props: { saved: plan, original: plan, targets: [], busy: false } });
  expect(editor.text()).toContain('Lịch HSK3');
  await editor.get('[data-test=approve]').trigger('click');
  expect(editor.emitted('approve')?.[0]?.[0]).toMatchObject({ version: 2, media: [item] });
  await editor.get('[data-test=remove-media]').trigger('click');
  expect(editor.find('[data-test=approve]').exists()).toBe(false);
  editor.unmount();
});

it('preserves v2 album order and removes a required pair together', async () => {
  const photos = ['Ảnh thứ hai', 'Ảnh thứ nhất'].map((name, index) => ({
    id: 'pub', assetId: 'asset-' + index, version: 'revision',
    kind: 'image' as const, name, group: 'album', requiredTogether: true,
  }));
  const saved: ReplyPlan = { version: 2, messages: [], reaction: null, media: photos };
  const editor = mount(DraftPlanEditor, { props: { saved, targets: [], busy: false } });
  expect(editor.findAll('[data-test=plan-preview] li').map(item => item.text())).toEqual([
    'Ảnh · Ảnh thứ hai', 'Ảnh · Ảnh thứ nhất',
  ]);
  await editor.get('[data-test=remove-media]').trigger('click');
  expect(editor.find('[data-test=approve]').exists()).toBe(false);
  editor.unmount();
});

it('requires words for an ordered album unless the customer asked for the attachment alone', async () => {
  const photos = ['Ảnh 1', 'Ảnh 2'].map((name, index) => ({
    id: 'pub', assetId: 'asset-' + index, version: 'revision', kind: 'image' as const, name,
  }));
  const saved: ReplyPlan = {
    version: 3, messages: ['Ảnh của lớp'], reaction: null, media: photos, actions: [
      { ref: 'caption', type: 'text', text: 'Ảnh của lớp', relatedMedia: ['album'] },
      { ref: 'album', type: 'album', items: photos },
    ],
  };
  const editor = mount(DraftPlanEditor, { props: { saved, targets: [], busy: false } });
  expect(editor.findAll('[data-step-ref=album] li').map(item => item.text())).toEqual(['Ảnh 1', 'Ảnh 2']);
  await editor.get('[data-test=remove-message]').trigger('click');
  expect(editor.get('[data-test=approve]').attributes('disabled')).toBeDefined();
  expect(editor.text()).toContain('Giữ ít nhất một lời nhắn đi kèm mỗi tư liệu');
  await editor.get('[data-step-ref=album] [data-test=remove-media]').trigger('click');
  expect(editor.find('[data-test=approve]').exists()).toBe(false);
  editor.unmount();

  const attachmentOnly: ReplyPlan = {
    ...saved, messages: [], actions: saved.actions.slice(1), attachmentOnly: true,
  };
  const only = mount(DraftPlanEditor, { props: { saved: attachmentOnly, targets: [], busy: false } });
  await only.get('[data-test=approve]').trigger('click');
  expect(only.emitted('approve')?.[0]?.[0]).toEqual({ version: 3, actions: [{ ref: 'album' }] });
  only.unmount();
});
