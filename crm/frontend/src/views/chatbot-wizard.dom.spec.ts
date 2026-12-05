// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils';
import { beforeEach, it, expect, vi } from 'vitest';
import Wizard from '@/components/chatbot/BotWizard.vue';
import type { Bot } from '@/api/chatbot';

const { post, get, patch } = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn(), patch: vi.fn() }));
vi.mock('@/api/index', () => ({ api: { post, get, patch } }));

const options = { labels: [{ name: 'Đã chăm sóc' }] };
const bot: Bot = {
  id: 'b',
  name: 'Bot lớp tối',
  assistantId: 'a',
  enabled: false,
  mode: 'draft',
  accountIds: ['y'],
  revision: 2,
  config: {
    audience: 'all',
    replyWhen: 'mention',
    permission: 'suggest',
    documentIds: null,
    toolIds: null,
    people: [],
    groups: [],
    blocked: [],
    exceptions: [],
    skipLabels: [],
    startTime: null,
    endTime: null,
    waitSeconds: null,
    holdMinutes: null,
    bellGapMinutes: null,
    typing: true,
    acceptFriends: false,
    escalatePrivate: null,
    staffContact: null,
  },
};
const accounts = [
  { id: 'x', name: 'Hà', status: 'connected', boundBotId: 'other' },
  { id: 'y', name: 'Mai', status: 'connected', boundBotId: null },
  { id: 'z', name: 'Lan', status: 'connected', boundBotId: null },
];
const assistants = [
  { id: 'a', name: 'Tư vấn', publishedRevisionId: 'v1' },
  { id: 'a2', name: 'Hỗ trợ', publishedRevisionId: 'v2' },
];
function editor(existing?: Bot) {
  return mount(Wizard, {
    props: { bot: existing, accounts, assistants },
    global: { stubs: { RouterLink: true } },
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  get.mockResolvedValue({ data: options });
  post.mockResolvedValue({ data: { bot: { id: 'b' } } });
  patch.mockResolvedValue({ data: { bot } });
});

it('can share a bound nick and creates a bot with channel policy and a zero wait', async () => {
  const w = editor();
  expect((w.get('input[value=x]').element as HTMLInputElement).disabled).toBe(false);
  await w.get('input[value=x]').setValue(true);
  await w.get('[data-test=next]').trigger('click');
  await w.get('[name=name]').setValue('Ca tối');
  await w.get('[name=assistantId]').setValue('a');
  await w.get('[name=waitSeconds]').setValue('0');
  await w.get('[name=routingPriority]').setValue('20');
  await w.get('[name=defaultForNick]').setValue(false);
  await w.get('form').trigger('submit');
  await flushPromises();
  expect(post).toHaveBeenCalledWith(
    '/chatbot/bots',
    expect.objectContaining({
      accountIds: ['x'],
      name: 'Ca tối',
      config: expect.objectContaining({
        audience: 'nhom',
        replyWhen: 'mention',
        holdMinutes: null,
        waitSeconds: 0, routingPriority: 20, defaultForNick: false,
      }),
    }),
  );
});

it('shows peer pickers and saves labels without assistant permissions or resources', async () => {
  const w = editor();
  await w.get('input[value=y]').setValue(true);
  await w.get('[data-test=next]').trigger('click');
  await w.get('[name=name]').setValue('Ca tối');
  await w.get('[name=assistantId]').setValue('a');
  await flushPromises();
  expect(get).toHaveBeenLastCalledWith('/chatbot/bot-options', {
    params: { accounts: 'y' },
  });
  expect(w.text()).toContain('Nhóm được chọn');
  expect(w.text()).toContain('Người được chọn');
  await w.get('input[name=audience][value=chon]').setValue(true);
  expect(w.text()).toContain('Người được chọn');
  await w.get('input[name=replyWhen][value=always]').setValue(true);
  expect(w.find('input[name=permission]').exists()).toBe(false);
  expect(w.text()).not.toContain('Công cụ và kết nối MCP');
  await w.get('[aria-label="Nhãn Zalo đã đồng bộ"] input').setValue(true);
  await w.get('[name=skipLabels]').setValue('Đã chăm sóc, Bạn bè, Đối tác');
  await w.get('form').trigger('submit');
  await flushPromises();
  expect(post).toHaveBeenCalledWith(
    '/chatbot/bots',
    expect.objectContaining({
      config: expect.objectContaining({
        audience: 'chon',
        automateGroups: false,
        replyWhen: 'always',
        skipLabels: ['Đã chăm sóc', 'Bạn bè', 'Đối tác'],
      }),
    }),
  );
});

it('opens existing settings and requires confirmation to broaden audience', async () => {
  const w = editor(bot);
  await flushPromises();
  expect(w.get('[name=name]').element).toHaveProperty('value', 'Bot lớp tối');
  expect(w.get('input[name=audience][value=all]').element).toHaveProperty('checked', true);
  expect(get).toHaveBeenCalledWith('/chatbot/bot-options', {
    params: { accounts: 'y' },
  });
  await w.get('input[name=audience][value=automate]').setValue(true);
  expect(w.get('input[name=replyWhen][value=auto]').element).toHaveProperty('checked', true);
  expect(w.get('input[name=replyWhen][value=always]').element).toHaveProperty('disabled', true);
  await w.get('form').trigger('submit');
  expect(patch).not.toHaveBeenCalled();
  await w.get('input[type=checkbox][required]').setValue(true);
  await w.get('form').trigger('submit');
  await flushPromises();
  expect(patch).toHaveBeenCalledWith(
    '/chatbot/bots/b',
    expect.objectContaining({
      expectedRevision: 2,
      confirmRisk: true,
      config: expect.objectContaining({
        audience: 'all',
        automateGroups: true,
        replyWhen: 'auto',
      }),
    }),
  );
});

it('can enable and roll back ordered planning independently of media send permissions', async () => {
  const w = editor(bot);
  await flushPromises();
  await w.get('[name=actionPlanning]').setValue(true);
  await w.get('form').trigger('submit');
  await flushPromises();
  expect(patch).toHaveBeenLastCalledWith('/chatbot/bots/b', expect.objectContaining({
    config: expect.objectContaining({ actionPlanning: 'ordered', replyBehavior: expect.any(Object) }),
  }));
  expect(patch.mock.lastCall?.[1].config.mediaAutoPurposes).toBeUndefined();
  await w.get('[name=actionPlanning]').setValue(false);
  await w.get('form').trigger('submit');
  await flushPromises();
  expect(patch).toHaveBeenLastCalledWith('/chatbot/bots/b', expect.objectContaining({
    config: expect.objectContaining({ actionPlanning: 'legacy' }),
  }));
  w.unmount();
});

it('loads options for changed channels and ignores a stale response for the prior account', async () => {
  let resolvePrior: (response: { data: typeof options }) => void = () => {};
  get.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolvePrior = resolve;
      }),
  );
  const w = editor({ ...bot, config: { ...bot.config, documentIds: [], toolIds: [] } });
  const change = w.findAll('button').find((button) => button.text() === 'Đổi tài khoản')!;
  await change.trigger('click');
  await w.get('input[value=y]').setValue(false);
  await w.get('input[value=z]').setValue(true);
  await w.get('[data-test=next]').trigger('click');
  await w.get('[name=assistantId]').setValue('a2');
  await flushPromises();
  expect(get).toHaveBeenLastCalledWith('/chatbot/bot-options', {
    params: { accounts: 'z' },
  });
  resolvePrior({ data: { labels: [{ name: 'Nhãn cũ' }] } });
  await flushPromises();
  expect(w.text()).toContain('Đã chăm sóc');
  expect(w.text()).not.toContain('Nhãn cũ');
});

it('omits legacy resource fields and exception permissions when saving a bot', async () => {
  const w = editor({
    ...bot,
    config: {
      ...bot.config, documentIds: ['prices'], toolIds: ['read_document'],
      exceptions: [{ accountId: 'y', chatId: 'peer', permission: 'write', waitSeconds: 5 }],
    },
  });
  await w.get('form').trigger('submit');
  await flushPromises();
  const saved = patch.mock.calls[0][1].config;
  expect(saved).not.toHaveProperty('documentIds');
  expect(saved).not.toHaveProperty('toolIds');
  expect(saved).not.toHaveProperty('permission');
  expect(saved.exceptions).toEqual([{ accountId: 'y', chatId: 'peer', waitSeconds: 5 }]);
});

it('keeps the legacy policy implicit and validates contextual limits and aliases per bot', async () => {
  const w = editor(bot);
  await w.get('form').trigger('submit');
  await flushPromises();
  expect(patch.mock.calls[0][1].config).not.toHaveProperty('replyBehavior');
  await w.get('[name=enableReplyBehavior]').trigger('click');
  expect(w.get('[name=allowClosingSilence]').element).toHaveProperty('checked', true);
  expect(w.get('[name=reactionsEnabled]').element).toHaveProperty('checked', false);
  expect(w.find('[name=maxMessages]').exists()).toBe(false);
  await w.get('[name=splitMode]').setValue('contextual');
  expect(w.get('[name=maxMessages]').element).toHaveProperty('value', '3');
  await w.get('[name=maxMessages]').setValue(4);
  await w.get('[name=splitMode]').setValue('single');
  await w.get('[name=splitMode]').setValue('contextual');
  expect(w.get('[name=maxMessages]').element).toHaveProperty('value', '4');
  await w.get('[name=alias-silent]').setValue('[tim]');
  expect(w.get('[name=alias-silent]').attributes('aria-invalid')).toBe('true');
  await w.get('form').trigger('submit');
  expect(patch).toHaveBeenCalledTimes(1);
  await w.get('[name=alias-silent]').setValue('[BÁO CHỦ]');
  await w.get('form').trigger('submit');
  await flushPromises();
  const policy = patch.mock.calls[1][1].config.replyBehavior;
  expect(policy).toEqual({
    allowClosingSilence: true,
    reactionsEnabled: false,
    splitMode: 'contextual',
    maxMessages: 4,
    aliases: { silent: '[BÁO CHỦ]', heart: '[TIM]', like: '[LIKE]', split: '[TACH_TIN]' },
  });
  expect(
    editor({ ...bot, config: { ...bot.config, replyBehavior: policy } }).get('[name=alias-silent]').element,
  ).toHaveProperty('value', '[BÁO CHỦ]');
});

it('can save single mode after clearing the contextual limit, retaining the last valid limit', async () => {
  const w = editor(bot);
  await w.get('[name=enableReplyBehavior]').trigger('click');
  await w.get('[name=splitMode]').setValue('contextual');
  await w.get('[name=maxMessages]').setValue('4');
  await w.get('[name=maxMessages]').setValue('');
  await w.get('[name=splitMode]').setValue('single');
  await w.get('form').trigger('submit');
  await flushPromises();
  expect(patch).toHaveBeenCalledWith(
    '/chatbot/bots/b',
    expect.objectContaining({
      config: expect.objectContaining({
        replyBehavior: expect.objectContaining({ splitMode: 'single', maxMessages: 4 }),
      }),
    }),
  );
});
