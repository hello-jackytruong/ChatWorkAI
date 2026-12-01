// @vitest-environment jsdom
import { createPinia } from 'pinia';
import { createMemoryHistory, createRouter } from 'vue-router';
import { flushPromises, shallowMount } from '@vue/test-utils';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import ConversationList from '@/components/chat/ConversationList.vue';
import ChatView from './ChatView.vue';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/api/index', () => ({ api: { get, post }, getAuthSessionVersion: () => 1 }));
vi.mock('@/api/socket', () => ({
  subscribeAppSocket: () => ({ on: vi.fn(), release: vi.fn(), socket: { connected: true } }),
}));

beforeEach(() => {
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('opens a mobile deep link, ignores a late thread response and returns to the inbox', async () => {
  vi.stubGlobal('innerWidth', 390);
  const conversations = ['a', 'b'].map(id => ({
    id, threadType: 'user', contact: { id, fullName: id }, zaloAccount: { id: 'nick' },
  }));
  let resolveFirst!: (result: unknown) => void;
  const delayedHistory = new Promise(resolve => { resolveFirst = resolve; });
  get.mockImplementation(async (url: string) => {
    if (url === '/conversations') return { data: { conversations } };
    if (url === '/conversations/a/messages') return delayedHistory;
    if (url === '/conversations/b/messages') return { data: { messages: [{ id: 'msg-b', content: 'B' }] } };
    if (url === '/conversations/b') return { data: conversations[1] };
    if (url === '/zalo-accounts') return { data: [{ id: 'nick' }] };
    return { data: [] };
  });
  post.mockResolvedValue({ data: {} });
  const router = createRouter({
    history: createMemoryHistory(), routes: [{ path: '/chat/:convId?', name: 'Chat', component: ChatView }],
  });
  await router.push('/chat/a');
  const view = shallowMount(ChatView, { global: {
    plugins: [router, createPinia()],
    stubs: { MobileChatView: false, VIcon: true },
  } });
  try {
    await flushPromises();
    expect(get.mock.calls.some(([url]) => url === '/conversations/a/messages')).toBe(true);
    await router.push('/chat/b');
    await flushPromises();
    resolveFirst({ data: { messages: [{ id: 'msg-a', content: 'A' }] } });
    await flushPromises();
    const thread = view.getComponent({ name: 'MessageThread' });
    expect(thread.props('conversation')?.id).toBe('b');
    expect(thread.props('messages').map((message: { id: string }) => message.id)).toEqual(['msg-b']);
    thread.vm.$emit('add-reaction', 'msg-b', '👍');
    thread.vm.$emit('forward-message', 'msg-b', ['a']);
    thread.vm.$emit('set-reply-to', thread.props('messages')[0]);
    await flushPromises();
    expect(post).toHaveBeenCalledWith('/conversations/b/reactions', { msgId: 'msg-b', reaction: '👍' });
    expect(post).toHaveBeenCalledWith('/conversations/b/forward', { msgId: 'msg-b', targetConversationIds: ['a'] });
    expect(thread.props('replyingTo')?.id).toBe('msg-b');

    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    thread.vm.$emit('send', 'Tin chờ mạng');
    await flushPromises();
    expect(thread.props('messages').at(-1)).toMatchObject({ content: 'Tin chờ mạng', _pending: true });
    post.mockResolvedValue({ data: { id: 'delivered', content: 'Tin chờ mạng' } });
    online.mockReturnValue(true);
    window.dispatchEvent(new Event('online'));
    await flushPromises();
    expect(post).toHaveBeenCalledWith('/conversations/b/messages', { content: 'Tin chờ mạng' });
    expect(thread.props('messages').filter((m: { content: string }) => m.content === 'Tin chờ mạng')).toHaveLength(1);
    await view.get('button[aria-label="Quay lại danh sách hội thoại"]').trigger('click');
    await flushPromises();
    expect(router.currentRoute.value.fullPath).toBe('/chat');
    expect(view.getComponent({ name: 'ConversationList' }).isVisible()).toBe(true);
  } finally {
    view.unmount();
  }
});


it('selects a private conversation by keyboard, hides duplicate tag bar, and shows active filter chips', async () => {
  get.mockImplementation(async (url: string) => ({
    data: url === '/conversations/sidebar-tags' ? { crmTags: ['VIP'] } : [],
  }));
  const onRemove = vi.fn();
  const view = shallowMount(ConversationList, {
    props: {
      conversations: [{
        id: 'thread', threadType: 'group', groupName: 'Chăm sóc', contact: null,
        zaloAccount: { id: 'nick', displayName: 'Nick A', privacyMode: 'main', ownerUserId: 'owner' },
        lastMessageAt: null, unreadCount: 1, isReplied: false,
        messages: [{ content: 'Tin riêng tư', contentType: 'text', senderType: 'contact', sentAt: '', isDeleted: false }],
      }],
      search: '', selectedId: null, loading: false, selectedAccountIds: ['nick'],
      activeFilterChips: [{ key: 'crm:VIP', label: '🏷 VIP', remove: onRemove }],
    },
    global: { plugins: [createPinia()], stubs: { VIcon: true, VMenu: true, TransitionGroup: false } },
  });
  try {
    await flushPromises();
    const row = view.get('.conv-item[role="button"]');
    expect(row.text()).toContain('Chăm sóc');
    expect(row.html()).not.toContain('Tin riêng tư');
    await row.trigger('keydown.enter');
    expect(view.emitted('select')).toEqual([['thread']]);
    expect(view.find('.cl-label-bar').exists()).toBe(false);
    const chip = view.get('button.cl-active-chip');
    expect(chip.text()).toContain('VIP');
    await chip.trigger('click');
    expect(onRemove).toHaveBeenCalledTimes(1);
  } finally {
    view.unmount();
  }
});

it('starts desktop chat focused with filter popover and opens contact details on request', async () => {
  vi.stubGlobal('innerWidth', 1440);
  window.dispatchEvent(new Event('resize'));
  const conversation = { id: 'b', threadType: 'user', contact: { id: 'contact', fullName: 'An Minh' } };
  get.mockImplementation(async (path: string) => {
    if (path === '/conversations') return { data: { conversations: [conversation] } };
    if (path.endsWith('/messages')) return { data: { messages: [] } };
    if (path === '/conversations/b') return { data: conversation };
    return { data: [] };
  });
  const router = createRouter({
    history: createMemoryHistory(), routes: [{ path: '/chat/:convId?', name: 'Chat', component: ChatView }],
  });
  await router.push('/chat/b');
  const view = shallowMount(ChatView, { attachTo: document.body, global: {
    plugins: [router, createPinia()], stubs: { ConversationList: false, VIcon: true, VMenu: true },
  } });
  try {
    await flushPromises();
    expect(view.findComponent({ name: 'ChatContactPanel' }).exists()).toBe(false);
    expect(view.get('.cl-title').text()).toBe('Tin nhắn');
    expect(view.get('.cl-scope-pill').text()).toContain('Toàn bộ');
    const scopeBtn = view.get('[aria-controls="chat-scope"]');
    expect(scopeBtn.attributes('aria-expanded')).toBe('false');
    expect(view.get('#chat-scope').isVisible()).toBe(false);
    await scopeBtn.trigger('click');
    expect(scopeBtn.attributes('aria-expanded')).toBe('true');
    expect(view.get('#chat-scope').isVisible()).toBe(true);
    await view.get('.scope-backdrop').trigger('click');
    expect(view.get('#chat-scope').isVisible()).toBe(false);
    view.getComponent({ name: 'MessageThread' }).vm.$emit('toggle-contact-panel');
    await flushPromises();
    expect(view.getComponent({ name: 'ChatContactPanel' }).isVisible()).toBe(true);
  } finally { view.unmount(); }
});

it('toggles the filter drawer on mobile inbox and closes on Escape', async () => {
  vi.stubGlobal('innerWidth', 390);
  window.dispatchEvent(new Event('resize'));
  const conversation = { id: 'b', threadType: 'user', contact: { id: 'contact', fullName: 'An Minh' } };
  get.mockImplementation(async (path: string) => {
    if (path === '/conversations') return { data: { conversations: [conversation] } };
    return { data: [] };
  });
  const router = createRouter({
    history: createMemoryHistory(), routes: [{ path: '/chat/:convId?', name: 'Chat', component: ChatView }],
  });
  await router.push('/chat');
  const view = shallowMount(ChatView, { attachTo: document.body, global: {
    plugins: [router, createPinia()], stubs: { ConversationList: false, VIcon: true, VMenu: true },
  } });
  try {
    await flushPromises();
    const scopeBtn = view.get('[aria-controls="chat-scope"]');
    expect(scopeBtn.attributes('aria-expanded')).toBe('false');
    expect(view.get('#chat-scope').isVisible()).toBe(false);
    await scopeBtn.trigger('click');
    expect(scopeBtn.attributes('aria-expanded')).toBe('true');
    expect(view.get('#chat-scope').isVisible()).toBe(true);
    await view.get('.smax-chat-grid').trigger('keydown.esc');
    expect(view.get('#chat-scope').isVisible()).toBe(false);
  } finally { view.unmount(); }
});

it('discards a slow suggestion after navigation even when the new conversation asks for one',async()=>{
  vi.stubGlobal('innerWidth',390);
  const conversations=['a','b'].map(id=>({id,threadType:'user',contact:{id,fullName:id},zaloAccount:{id:'nick'}}));
  get.mockImplementation(async(url:string)=>{
    if(url==='/conversations')return {data:{conversations}};
    if(url.endsWith('/messages'))return {data:{messages:[]}};
    if(url==='/zalo-accounts')return {data:[{id:'nick'}]};
    return {data:{}};
  });
  let first!:(v:unknown)=>void;
  post.mockImplementation(async(url:string,body:{conversationId?:string})=>url==='/ai/suggest'?
    (body.conversationId==='a'?new Promise(r=>{first=r;}):{data:{content:'Gợi ý đúng cho B'}}):{data:{}});
  const router=createRouter({history:createMemoryHistory(),routes:[{path:'/chat/:convId?',name:'Chat',component:ChatView}]});
  await router.push('/chat/a');
  const view=shallowMount(ChatView,{global:{plugins:[router,createPinia()],stubs:{VIcon:true}}});
  try{
    await flushPromises();view.getComponent({name:'MessageThread'}).vm.$emit('ask-ai');
    await router.push('/chat/b');await flushPromises();
    view.getComponent({name:'MessageThread'}).vm.$emit('ask-ai');await flushPromises();
    first({data:{content:'Không được hiện ở B'}});await flushPromises();
    expect(view.getComponent({name:'MessageThread'}).props('aiSuggestion')).toBe('Gợi ý đúng cho B');
  }finally{view.unmount();}
});
