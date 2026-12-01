// @vitest-environment jsdom
import { createPinia } from 'pinia';
import { createMemoryHistory, createRouter } from 'vue-router';
import { flushPromises, mount, shallowMount } from '@vue/test-utils';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import type { Message } from '@/composables/use-chat';
import MessageThread from './MessageThread.vue';
import RichTextEditor from './rich-text-editor.vue';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/api/index', () => ({ api: { get, post: async () => ({ data: { users: {} } }) }, getAuthSessionVersion: () => 1 }));

vi.mock('@/api/socket', () => ({
  subscribeAppSocket: () => ({ on: vi.fn(), release: vi.fn(), socket: { connected: true } }),
}));

const roster = (members: Array<{ uid: string; displayName: string }>) => ({
  data: { status: 'complete', members },
});
const ada = { uid: '903', displayName: 'Ánh' };
const memberUrl = (account: string, group: string) => `/zalo-accounts/${account}/groups/${group}/members`;

const vuetifyStubs = {
  VAvatar: true, VImg: true, VBtn: true, VDivider: true, VMenu: true, VSpacer: true, VProgressCircular: true,
  VDialog: true, VIcon: true, VList: true, VListItem: true, VProgressLinear: true,
};

function openEditor(isGroup = true) {
  return mount(RichTextEditor, {
    attachTo: document.body,
    props: { modelValue: '', isGroup, accountId: 'nick-a', groupId: 'group-a' },
    global: { stubs: vuetifyStubs },
  });
}
const buttons = () => Array.from(document.querySelectorAll<HTMLButtonElement>('.mention-popup button'));
const buttonText = (button: HTMLButtonElement) => `${button.textContent} ${button.title} ${button.getAttribute('aria-label') ?? ''}`;
function choose(button: HTMLButtonElement | undefined) {
  expect(button, 'expected an actionable popup option').toBeDefined();
  button!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
  button!.click();
}
async function type(editor: ReturnType<typeof openEditor>, text: string) {
  await flushPromises();
  editor.get<HTMLElement>('[contenteditable=true]').element.focus();
  editor.vm.insertText(text);
  await flushPromises();
}
const findAllOption = () => buttons().find(button => /\bAll\b|Tất cả thành viên/i.test(buttonText(button)));

// JSDOM does not measure text ranges. Tiptap measures the caret on the frame after focus.
beforeAll(() => {
  Object.defineProperties(Range.prototype, {
    getClientRects: { configurable: true, value: () => [] },
    getBoundingClientRect: { configurable: true, value: () => new DOMRect() },
  });
});
afterAll(() => {
  Reflect.deleteProperty(Range.prototype, 'getClientRects');
  Reflect.deleteProperty(Range.prototype, 'getBoundingClientRect');
});
afterEach(() => { get.mockReset(); vi.unstubAllGlobals(); });

it('searches the full roster, disambiguates duplicate names and serializes both UTF-16 spans', async () => {
  const others = Array.from({ length: 9 }, (_, i) => ({ uid: `${100 + i}`, displayName: `Bạn ${i}` }));
  get.mockResolvedValue(roster([...others, { ...ada, uid: '902' }, ada]));
  const editor = openEditor();
  try {
    await type(editor, '👋 Chào @Ánh');
    const duplicates = buttons().filter(button => buttonText(button).includes('Ánh'));
    expect(duplicates).toHaveLength(2);
    choose(duplicates.find(button => buttonText(button).includes(ada.uid)));
    await flushPromises();
    await type(editor, 'và @All');
    choose(findAllOption());
    await flushPromises();
    const { text, mentions } = editor.vm.getRichPayload();
    expect(text.trimEnd()).toBe('👋 Chào @Ánh và @All');
    expect(mentions).toEqual([
      { uid: ada.uid, pos: '👋 Chào '.length, len: '@Ánh'.length },
      { uid: '-1', pos: '👋 Chào @Ánh và '.length, len: '@All'.length },
    ]);
  } finally { editor.unmount(); }
});

it('retries a failed first roster read from the open picker', async () => {
  get.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(roster([ada]));
  const editor = openEditor();
  try {
    await type(editor, '@');
    choose(buttons().find(button => /Thử lại/i.test(buttonText(button))));
    await flushPromises();
    expect(buttons().some(button => buttonText(button).includes(ada.displayName))).toBe(true);
    expect(get.mock.calls.map(([url]) => url)).toEqual(Array(2).fill(memberUrl('nick-a', 'group-a')));
  } finally { editor.unmount(); }
});

it.each([
  { accountId: 'nick-b', groupId: 'group-a' },
  { accountId: 'nick-a', groupId: 'group-b' },
])('ignores late roster results after switching to $accountId/$groupId', async current => {
  let finishOld!: (result: ReturnType<typeof roster>) => void;
  const old = new Promise(resolve => { finishOld = resolve; });
  get.mockImplementation((url: string) => url === memberUrl('nick-a', 'group-a') ? old : Promise.resolve(roster([ada])));
  const editor = openEditor();
  try {
    await type(editor, '@');
    expect(get.mock.calls[0]?.[0]).toBe(memberUrl('nick-a', 'group-a'));
    await editor.setProps(current);
    editor.vm.clear();
    await type(editor, '@');
    expect(get.mock.calls.some(([url]) => url === memberUrl(current.accountId, current.groupId))).toBe(true);
    finishOld(roster([{ uid: '901', displayName: 'Previous member' }]));
    await flushPromises();
    editor.vm.clear();
    await type(editor, '@');
    expect(buttons().some(button => buttonText(button).includes(ada.displayName))).toBe(true);
    expect(buttons().some(button => buttonText(button).includes('Previous member'))).toBe(false);
  } finally { editor.unmount(); }
});

it('offers @All during a pending roster read and requires explicit selection', async () => {
  let finish!: (result: ReturnType<typeof roster>) => void;
  get.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const editor = openEditor();
  try {
    await type(editor, '@');
    expect(get.mock.calls[0]?.[0]).toBe(memberUrl('nick-a', 'group-a'));
    await type(editor, 'All');
    expect(findAllOption()).toBeDefined();
    await editor.get('[contenteditable=true]').trigger('keydown', { key: 'Enter' });
    expect(editor.vm.getRichPayload()).toMatchObject({ text: '@All', mentions: [] });
    editor.vm.clear();
    await type(editor, '@All');
    choose(findAllOption());
    await flushPromises();
    expect(editor.vm.getRichPayload().mentions).toEqual([{ uid: '-1', pos: 0, len: 4 }]);
  } finally { finish?.(roster([])); await flushPromises(); editor.unmount(); }
});

it('keeps @All literal and does not request a group roster in a personal chat', async () => {
  const editor = openEditor(false);
  try {
    await type(editor, '@All');
    expect(findAllOption()).toBeUndefined();
    expect(editor.vm.getRichPayload()).toMatchObject({ text: '@All', mentions: [] });
    expect(get).not.toHaveBeenCalled();
  } finally { editor.unmount(); }
});

const quote: Message = {
  id: 'quoted-message', senderUid: ada.uid, senderName: ada.displayName, senderType: 'contact',
  content: 'Chào bạn', contentType: 'text', sentAt: '2026-07-01T00:00:00Z', isDeleted: false,
  zaloMsgId: '701', albumKey: null, albumIndex: null, albumTotal: null,
};

function openThread() {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() });
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/', component: {} }] });
  return shallowMount(MessageThread, {
    attachTo: document.body,
    props: {
      conversation: {
        id: 'conversation-a', threadType: 'group', contact: null, externalThreadId: 'group-a',
        zaloAccount: { id: 'nick-a', displayName: 'Nick' }, lastMessageAt: null, unreadCount: 0, isReplied: false,
      },
      replyingTo: quote, messages: [quote], loading: false, sending: false,
      aiSuggestion: '', aiSuggestionError: '', aiSuggestionLoading: false,
    },
    global: { plugins: [createPinia(), router], stubs: { ...vuetifyStubs, RichTextEditor: false, EditorContent: false, teleport: false } },
  });
}

it('omits historical senders absent from the current roster', async () => {
  get.mockResolvedValue(roster([{ uid: '904', displayName: 'Current member' }]));
  const thread = openThread();
  try {
    await flushPromises();
    const input = thread.get<HTMLElement>('[contenteditable=true]');
    input.element.focus();
    thread.getComponent(RichTextEditor).vm.insertText('@');
    await flushPromises();
    expect(buttons().map(buttonText)).toContainEqual(expect.stringContaining('Current member'));
    expect(buttons().some(button => buttonText(button).includes(quote.senderName!))).toBe(false);
  } finally { thread.unmount(); }
});

it('sends the quote ID for ordinary replies and adds a span only when Tag người gửi is chosen', async () => {
  get.mockResolvedValue(roster([ada]));
  const thread = openThread();
  try {
    const editor = thread.getComponent(RichTextEditor);
    editor.vm.insertText('Đã thấy @All');
    await flushPromises();
    await thread.get('.send-btn').trigger('click');
    expect(thread.emitted('send')?.[0]).toEqual(['Đã thấy @All', quote.id, undefined, undefined]);
    const tag = thread.findAll('button').find(button => /Tag người gửi/i.test(button.text()));
    expect(tag).toBeDefined();
    await tag!.trigger('click');
    await flushPromises();
    await thread.get('.send-btn').trigger('click');
    const sent = thread.emitted('send')?.[1];
    expect(sent?.[1]).toBe(quote.id);
    expect(String(sent?.[0]).trimEnd()).toBe('@Ánh');
    expect(sent?.[3]).toEqual([{ uid: ada.uid, pos: 0, len: '@Ánh'.length }]);
  } finally { thread.unmount(); }
});

it('finishes loading an open picker when another worker has the roster lease', async () => {
  get.mockResolvedValueOnce({ data: { members: [], status: 'loading' } }).mockResolvedValueOnce(roster([ada]));
  const editor = openEditor();
  try {
    await type(editor, '@');
    await vi.waitFor(() => expect(buttons().some(button => buttonText(button).includes(ada.displayName))).toBe(true),
      { timeout: 3000 });
    expect(get).toHaveBeenCalledTimes(2);
  } finally { editor.unmount(); }
});

it('keeps an employee edit made while their suggestion is in flight',async()=>{
  get.mockResolvedValue(roster([ada]));
  const thread=openThread();
  try{
    await flushPromises();
    const control=thread.findComponent({name:'ThreadControl'});
    if(control.exists())Object.assign(control.vm,{compose:async()=>true});
    await thread.get('button.ai-btn').trigger('click');await flushPromises();
    expect(thread.emitted('ask-ai')).toHaveLength(1);
    thread.getComponent(RichTextEditor).vm.insertText('Để em kiểm tra');
    await thread.setProps({aiSuggestion:'Văn bản từ yêu cầu trước'});await flushPromises();
    expect(thread.getComponent(RichTextEditor).vm.getRichPayload().text).toBe('Để em kiểm tra');
  }finally{thread.unmount();}
});

it('clears composed text and mention entities before the next recipient can send',async()=>{
  get.mockResolvedValue(roster([ada]));
  const thread=openThread();
  try{
    await flushPromises();
    thread.getComponent(RichTextEditor).vm.insertText('Đính chính riêng cho khách A');
    await flushPromises();
    await thread.setProps({conversation:{...thread.props('conversation')!,id:'conversation-b',externalThreadId:'group-b'},messages:[]});
    await flushPromises();
    expect(thread.getComponent(RichTextEditor).vm.getRichPayload()).toMatchObject({text:'',mentions:[]});
    expect((thread.get('button.send-btn').element as HTMLButtonElement).disabled).toBe(true);
  }finally{thread.unmount();}
});
