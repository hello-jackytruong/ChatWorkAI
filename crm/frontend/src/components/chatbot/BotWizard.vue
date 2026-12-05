<script setup lang="ts">
import { computed, ref, toRaw, watch } from 'vue';
import { ArrowLeft, ArrowRight, Bot as BotIcon, Link2, Settings2, X } from 'lucide-vue-next';
import { api } from '@/api/index';
import {
  chatbot,
  errorText,
  pathId,
  modes,
  useOperation,
  type Account,
  type Bot,
  type Policy,
  type Mode,
  type Peer,
} from '@/api/chatbot';
import OperationStatus from './OperationStatus.vue';
import { aliasErrors, defaultReplyBehavior, replyActionLabels } from '@/composables/chatbot-reply-behavior';
import PeerPicker from './PeerPicker.vue';

const props = defineProps<{
  bot?: Bot;
  accounts: Account[];
  assistants: { id: string; name: string; publishedRevisionId?: string | null }[];
  initialStep?: 1 | 2;
}>();
const emit = defineEmits<{ saved: [bot: Bot]; cancel: []; 'step-change': [step: 1 | 2] }>();
const old = props.bot;
const step = ref<1 | 2>(props.initialStep === 1 ? 1 : props.initialStep === 2 && old ? 2 : old ? 2 : 1);
watch(step, (value) => emit('step-change', value));
const selected = ref<string[]>([...(old?.accountIds || [])]);
const name = ref(old?.name || '');
const avatar = ref(old?.avatar || '');
const agent = ref(old?.assistantId || '');
const mode = ref<Mode>(old?.mode || 'human');
const config = ref<Policy>(
  old
    ? structuredClone(toRaw(old.config))
    : {
        replyBehavior: { ...defaultReplyBehavior(), allowClosingSilence: false },
        audience: 'nhom',
        automateGroups: false,
        replyWhen: 'mention',
        permission: 'suggest',
        groups: [],
        people: [],
        blocked: [],
        exceptions: [],
        skipLabels: [],
        startTime: null,
        endTime: null,
        waitSeconds: null,
        holdMinutes: null,
        typing: true,
        acceptFriends: false,
        escalatePrivate: null,
        staffContact: null,
        bellGapMinutes: null,
      },
);

const errors = computed(() => config.value.replyBehavior ? aliasErrors(config.value.replyBehavior.aliases) : {});
function setOrderedPlanning(enabled: boolean) {
  config.value.actionPlanning = enabled ? 'ordered' : 'legacy';
  if (enabled && !config.value.replyBehavior) config.value.replyBehavior = defaultReplyBehavior();
}
const mediaPurposes = [
  ['product', 'Ảnh sản phẩm'], ['file', 'Tệp tải về'], ['overview', 'Giới thiệu'],
  ['schedule', 'Lịch học'], ['price', 'Bảng giá'], ['program', 'Chương trình'], ['review', 'Đánh giá'],
];
function selectMediaPurpose(purpose: string, checked: boolean) {
  const current = config.value.mediaAutoPurposes ?? [];
  config.value.mediaAutoPurposes = checked ? [...new Set([...current, purpose])] : current.filter(value => value !== purpose);
}
const badLimit = computed(() => {
  const n = config.value.replyBehavior?.maxMessages;
  return !!config.value.replyBehavior && (!Number.isInteger(n) || n! < 1 || n! > 10);
});
let lastValidLimit = config.value.replyBehavior?.maxMessages ?? 3;
watch(() => config.value.replyBehavior?.maxMessages, limit => {
  if (limit !== undefined && !badLimit.value) lastValidLimit = limit;
});
watch(() => config.value.replyBehavior?.splitMode, mode => {
  if (mode === 'single' && badLimit.value) config.value.replyBehavior!.maxMessages = lastValidLimit;
});
type AudienceChoice = 'automate' | Policy['audience'];
const audiences: { value: AudienceChoice; label: string; hint: string }[] = [
  {
    value: 'automate',
    label: 'Tự động hóa tất cả',
    hint: 'Trả lời tin riêng và tự đánh giá khi nào cần lên tiếng ở mọi nhóm.',
  },
  {
    value: 'all',
    label: 'Mọi hội thoại',
    hint: 'Trả lời tin riêng và áp dụng quy tắc bạn chọn cho mọi nhóm.',
  },
  {
    value: 'nhom',
    label: 'Mọi tin riêng và nhóm được chọn',
    hint: 'Mở cho mọi tin riêng, chỉ lên tiếng ở nhóm bạn thêm.',
  },
  {
    value: 'chon',
    label: 'Chỉ người và nhóm được chọn',
    hint: 'Giới hạn trả lời theo danh sách bạn thêm bên dưới.',
  },
];
const groupRules: Record<Policy['replyWhen'], string> = {
  mention: 'Khi được nhắc tên',
  auto: 'Tự đánh giá',
  always: 'Mọi tin nhắn',
};
const audience = computed<AudienceChoice>({
  get: () => (config.value.automateGroups ? 'automate' : config.value.audience),
  set(value) {
    config.value.automateGroups = value === 'automate';
    config.value.audience = value === 'automate' ? 'all' : value;
    if (value === 'automate') config.value.replyWhen = 'auto';
  },
});

const chosen = computed(() => props.accounts.filter((a) => selected.value.includes(a.id)));
const onSelectedChannel = (peer: Peer) => selected.value.includes(peer.accountId);
const removedPeerCount = computed(() => {
  const { people, groups, blocked, exceptions, staffContact } = config.value;
  return [...people, ...groups, ...blocked, ...exceptions, ...(staffContact ? [staffContact] : [])].filter(
    (peer) => !onSelectedChannel(peer),
  ).length;
});
const accountQuery = computed(() => selected.value.join(','));
type ChannelOptions = { labels: { name: string }[] };
const options = ref<ChannelOptions>();
const optionsLoading = ref(false);
const optionsError = ref('');
watch(
  [step, accountQuery],
  async ([activeStep, accounts], _, onCleanup) => {
    let current = true;
    onCleanup(() => {
      current = false;
    });
    options.value = undefined;
    optionsError.value = '';
    optionsLoading.value = activeStep === 2 && !!accounts;
    if (!optionsLoading.value) return;
    try {
      const { data } = await api.get<ChannelOptions>(chatbot + '/bot-options', {
        params: { accounts },
      });
      if (current) options.value = data;
    } catch (err) {
      if (current) optionsError.value = errorText(err);
    } finally {
      if (current) optionsLoading.value = false;
    }
  },
  { immediate: true },
);
const pickedLabels = ref([...config.value.skipLabels]);
const customLabels = ref('');
const otherLabels = computed(() =>
  pickedLabels.value.filter((label) => !options.value?.labels.some(({ name }) => name === label)),
);
const confirmRisk = ref(false);
const { run, busy, error } = useOperation();
const risk = computed(
  () => (config.value.audience === 'all' && old?.config.audience !== 'all') ||
    (!!config.value.automateGroups && !old?.config.automateGroups),
);
watch(audience, () => { confirmRisk.value = false; });

function locked(a: Account) {
  return !old?.accountIds.includes(a.id) && a.status !== 'connected';
}
function same(a: Peer, b: Peer) {
  return a.accountId === b.accountId && a.chatId === b.chatId;
}
const lists = [
  { key: 'people', label: 'Người được chọn', kind: 'user' },
  { key: 'groups', label: 'Nhóm được chọn', kind: 'group' },
] as const;
function addPeer(key: 'people' | 'groups' | 'blocked', p: Peer) {
  if (!config.value[key].some((e) => same(e, p))) config.value[key].push(p);
}
function addException(p: Peer) {
  if (config.value.exceptions.length < 20 && !config.value.exceptions.some((e) => same(e, p)))
    config.value.exceptions.push({ ...p, waitSeconds: null });
}
function peerName(p: Peer) {
  const accountName = props.accounts.find((a) => a.id === p.accountId)?.name || p.accountId;
  return (p.name || p.chatId) + ' · ' + accountName;
}
function numberValue(event: Event) {
  const t = (event.target as HTMLInputElement).value;
  return t === '' ? null : Number(t);
}
function advance() {
  if (!selected.value.length) return;
  step.value = 2;
}
function removeUnboundPeers() {
  config.value.people = config.value.people.filter(onSelectedChannel);
  config.value.groups = config.value.groups.filter(onSelectedChannel);
  config.value.blocked = config.value.blocked.filter(onSelectedChannel);
  config.value.exceptions = config.value.exceptions.filter(onSelectedChannel);
  if (config.value.staffContact && !onSelectedChannel(config.value.staffContact))
    config.value.staffContact = null;
}
function save() {
  if (
    badLimit.value || Object.keys(errors.value).length > 0 ||
    !selected.value.length ||
    !name.value.trim() ||
    !agent.value ||
    (risk.value && !confirmRisk.value)
  )
    return;
  if (removedPeerCount.value) {
    error.value = 'Gỡ những người hoặc nhóm thuộc tài khoản đã bỏ chọn trước khi lưu.';
    return;
  }

  const c = config.value;
  const skipLabels = [
    ...new Set([
      ...pickedLabels.value,
      ...customLabels.value
        .split(/[\n,]+/)
        .map((label) => label.trim())
        .filter(Boolean),
    ]),
  ];
  const { permission, documentIds, toolIds, ...channelConfig } = c;
  const payload = {
    name: name.value.trim(),
    avatar: avatar.value.trim() || null,
    assistantId: agent.value,
    accountIds: selected.value,
    mode: mode.value,
    config: {
      ...channelConfig,
      ...(c.replyBehavior && { replyBehavior: { ...c.replyBehavior, aliases: Object.fromEntries(
        Object.entries(c.replyBehavior.aliases).map(([action, label]) => [action, label.trim().normalize('NFC')]),
      ) } }),
      exceptions: c.exceptions.map(({ permission: _, ...exception }) => exception),
      startTime: c.startTime || null,
      endTime: c.endTime || null,
      skipLabels,
    },
    confirmRisk: confirmRisk.value,
  };
  void run(async () => {
    const result = old
      ? await api.patch(chatbot + '/bots/' + pathId(old.id), {
          ...payload,
          expectedRevision: old.revision,
        })
      : await api.post(chatbot + '/bots', payload);
    emit('saved', result.data.bot);
  });
}
</script>

<template>
  <section class="cb-card bot-editor">
    <header class="bot-editor-heading">
      <span class="bot-heading-icon"><BotIcon :size="21" aria-hidden="true" /></span>
      <div class="bot-editor-title">
        <h2 tabindex="-1">
          {{ old ? 'Sửa bot trực' : 'Tạo bot trực' }}
        </h2>
        <p v-if="old" class="cb-muted">{{ old.name }}</p>
      </div>
      <button type="button" aria-label="Đóng" :disabled="busy" @click="emit('cancel')">
        <X :size="17" aria-hidden="true" />
      </button>
    </header>

    <ol v-if="!old || step === 1" class="bot-progress" aria-label="Các bước cấu hình">
      <li :aria-current="step === 1 ? 'step' : undefined">
        <Link2 :size="15" aria-hidden="true" /> Tài khoản Zalo
      </li>
      <li :aria-current="step === 2 ? 'step' : undefined">
        <Settings2 :size="15" aria-hidden="true" /> Cấu hình bot
      </li>
    </ol>

    <section v-if="step === 1" class="bot-settings-section cb-stack">
      <div class="bot-section-heading">
        <h3>Chọn tài khoản Zalo</h3>
        <span>{{ selected.length }} đã chọn</span>
      </div>
      <p class="cb-muted">Một nick có thể gắn nhiều bot. Mỗi tin được chuyển cho một bot theo danh sách chỉ định và độ ưu tiên.</p>
      <label v-for="a in accounts" :key="a.id" class="bot-option-row bot-account-option">
        <input type="checkbox" v-model="selected" :value="a.id" :disabled="locked(a)" />
        <span>
          <strong>{{ a.name }}</strong>
          <small>
            {{
              a.boundBotId && a.boundBotId !== old?.id
                ? 'Đang có bot khác trực'
                : a.status === 'connected'
                  ? 'Đã kết nối'
                  : a.status
            }}
          </small>
        </span>
      </label>
      <p v-if="!accounts.length" class="cb-muted">Chưa có tài khoản Zalo.</p>
      <div class="cb-actions bot-channel-actions">
        <RouterLink class="cb-btn" to="/settings/channels/zalo">Kết nối tài khoản Zalo</RouterLink>
        <button
          class="primary bot-icon-button"
          data-test="next"
          :disabled="!selected.length"
          @click="advance"
        >
          {{ old ? 'Xong' : 'Tiếp tục' }} <ArrowRight :size="15" aria-hidden="true" />
        </button>
      </div>
    </section>

    <form v-else class="bot-editor-form" @submit.prevent="save">
      <section class="bot-settings-section cb-stack">
        <div class="bot-section-heading"><h3>Thông tin bot</h3></div>
        <div class="bot-channel-summary">
          <div class="cb-stack">
            <strong>Tài khoản Zalo</strong>
            <ul class="bot-chips">
              <li v-for="a in chosen" :key="a.id">{{ a.name }}</li>
            </ul>
          </div>
          <button type="button" :disabled="busy" @click="step = 1">Đổi tài khoản</button>
        </div>
        <div v-if="removedPeerCount" class="cb-row bot-channel-warning">
          <p class="cb-error">{{ removedPeerCount }} người hoặc nhóm còn thuộc tài khoản đã bỏ chọn.</p>
          <button type="button" @click="removeUnboundPeers">Gỡ các mục này</button>
        </div>
        <div class="cb-grid">
          <label>
            Tên bot
            <input name="name" v-model.trim="name" required />
          </label>
          <label>
            Ảnh đại diện (URL)
            <input type="url" v-model.trim="avatar" />
          </label>
          <label>
            Trợ lý phụ trách
            <select name="assistantId" required v-model="agent">
              <option value="">Chọn trợ lý đã xuất bản</option>
              <option v-for="a in assistants" :key="a.id" :value="a.id" :disabled="!a.publishedRevisionId">
                {{ a.name }}
              </option>
            </select>
          </label>
          <label>
            Chế độ mặc định trong Inbox
            <select v-model="mode">
              <option v-for="(label, key) in modes" :key="key" :value="key">{{ label }}</option>
            </select>
          </label>
        </div>
      </section>

      <section class="bot-settings-section cb-stack">
        <h3>Phản hồi theo ngữ cảnh</h3>
        <label class="cb-check">
          <input name="actionPlanning" type="checkbox" :checked="config.actionPlanning === 'ordered'"
            @change="setOrderedPlanning(($event.target as HTMLInputElement).checked)" />
          Lập kế hoạch gửi theo thứ tự
        </label>
        <p class="cb-muted">Cho bot sắp xếp lời nhắn, tư liệu và cảm xúc theo ngữ cảnh của lượt.</p>
        <div class="cb-grid">
          <label>Độ ưu tiên
            <input name="routingPriority" type="number" min="0" max="999" step="1"
              :value="config.routingPriority ?? 0"
              @input="config.routingPriority = ($event.target as HTMLInputElement).valueAsNumber || 0" />
            <small>Số lớn hơn được chọn trước khi nhiều bot cùng khớp.</small>
          </label>
          <label class="cb-check">
            <input name="defaultForNick" type="checkbox" :checked="config.defaultForNick !== false"
              @change="config.defaultForNick = ($event.target as HTMLInputElement).checked" />
            Trực mặc định khi không có bot được chỉ định
          </label>
        </div>
        <fieldset class="cb-subpanel">
          <legend>Tư liệu được tự gửi</legend>
          <label class="cb-check">
            <input type="checkbox" :checked="config.mediaSuggestions !== false"
              @change="config.mediaSuggestions = ($event.target as HTMLInputElement).checked"> Cho bot chọn tư liệu
          </label>
          <div class="cb-grid">
            <label v-for="[purpose, label] in mediaPurposes" :key="purpose" class="cb-check">
              <input type="checkbox" :disabled="config.mediaSuggestions === false" :checked="config.mediaAutoPurposes?.includes(purpose)"
                @change="selectMediaPurpose(purpose, ($event.target as HTMLInputElement).checked)"> {{ label }}
            </label>
          </div>
        </fieldset>
        <button v-if="!config.replyBehavior" type="button" name="enableReplyBehavior"
          @click="config.replyBehavior = defaultReplyBehavior()">Thiết lập phản hồi theo ngữ cảnh</button>
        <template v-else>
          <label class="cb-check"><input name="allowClosingSilence" type="checkbox" v-model="config.replyBehavior.allowClosingSilence" /> Cho phép im lặng</label>
          <small class="cb-muted">Tắt để bot tiếp tục trả lời hoặc hỏi lại khi gặp câu chưa rõ trong phạm vi trực.</small>
          <label class="cb-check"><input name="reactionsEnabled" type="checkbox" v-model="config.replyBehavior.reactionsEnabled" /> Cho phép thả tim hoặc thích vào tin khách</label>
          <label>Cách chia tin
            <select name="splitMode" v-model="config.replyBehavior.splitMode">
              <option value="single">Một tin</option><option value="contextual">Tách theo ngữ cảnh</option>
            </select>
          </label>
          <label v-if="config.replyBehavior.splitMode === 'contextual'">Số tin tối đa mỗi lượt
            <input type="number" name="maxMessages" min="1" max="10" step="1" required v-model.number="config.replyBehavior.maxMessages" />
            <small>Mặc định tối đa 3 tin. Bot có thể chỉ gửi 1 tin khi đủ ý.</small>
            <small class="cb-error" v-if="badLimit">Chọn số nguyên từ 1 đến 10.</small>
          </label>
          <fieldset class="cb-subpanel cb-grid">
            <legend>Ký hiệu trong chỉ dẫn của trợ lý</legend>
            <label v-for="(label, key) in replyActionLabels" :key="key">{{ label }}
              <input :name="'alias-' + key" v-model="config.replyBehavior.aliases[key]" :aria-invalid="!!errors[key]" required />
              <small class="cb-error" v-if="errors[key]">{{ errors[key] }}</small>
            </label>
          </fieldset>
        </template>
      </section>
      <section class="bot-settings-section cb-stack">
        <fieldset class="bot-radio-field">
          <legend>Bot trả lời ai</legend>
          <div class="bot-audiences">
            <label v-for="choice in audiences" :key="choice.value" class="bot-audience-option">
              <input type="radio" name="audience" v-model="audience" :value="choice.value" />
              <span>
                <strong>{{ choice.label }}</strong>
                <small>{{ choice.hint }}</small>
              </span>
            </label>
          </div>
        </fieldset>
        <fieldset class="bot-radio-field bot-group-rules">
          <legend>Khi nào trả lời trong nhóm</legend>
          <div class="bot-segments">
            <label v-for="(label, key) in groupRules" :key="key">
              <input
                type="radio"
                name="replyWhen"
                v-model="config.replyWhen"
                :value="key"
                :disabled="config.automateGroups"
              />
              <span>{{ label }}</span>
            </label>
          </div>
        </fieldset>
        <label class="cb-check bot-toggle">
          <input type="checkbox" v-model="config.typing" />
          Hiện trạng thái đang soạn khi bot trả lời
        </label>
        <PeerPicker
          v-for="{ key, kind, label } in lists"
          :key
          :accounts="chosen"
          :kind
          :legend="label"
          @add="addPeer(key, $event)"
        >
          <div v-for="(p, i) in config[key]" :key="p.accountId + '/' + p.chatId" class="bot-peer-row">
            <span>{{ peerName(p) }}</span>
            <button type="button" @click="config[key].splice(i, 1)">Gỡ</button>
          </div>
        </PeerPicker>
        <details class="bot-disclosure">
          <summary>Hội thoại bị chặn ({{ config.blocked.length }})</summary>
          <PeerPicker :accounts="chosen" legend="Chặn hội thoại" @add="addPeer('blocked', $event)">
            <div v-for="(p, i) in config.blocked" :key="p.accountId + '/' + p.chatId" class="bot-peer-row">
              <span>{{ peerName(p) }}</span>
              <button type="button" @click="config.blocked.splice(i, 1)">Gỡ</button>
            </div>
          </PeerPicker>
        </details>
      </section>

      <section class="bot-settings-section cb-stack">
        <h3>Giờ trực và xử lý tin nhắn</h3>
        <div class="cb-grid">
          <label>
            Ca trực từ
            <input type="time" v-model="config.startTime" />
          </label>
          <label>
            Ca trực đến
            <input type="time" v-model="config.endTime" />
          </label>
        </div>
        <p class="cb-muted">Giờ theo múi giờ tổ chức. Bỏ trống cả hai để trực cả ngày.</p>
        <div class="cb-grid">
          <label>
            Chờ gom tin riêng (giây)
            <input
              name="waitSeconds"
              type="number"
              min="0"
              max="60"
              placeholder="Mặc định 5"
              :value="config.waitSeconds"
              @input="config.waitSeconds = numberValue($event)"
            />
          </label>
          <label>
            Nhường sau tin nhân viên (phút)
            <input
              type="number"
              min="0"
              max="240"
              placeholder="Mặc định 10"
              :value="config.holdMinutes"
              @input="config.holdMinutes = numberValue($event)"
            />
          </label>
        </div>
        <label>
          Khi thiếu căn cứ trong tin riêng
          <select v-model="config.escalatePrivate">
            <option :value="null">Kế thừa chính sách tự động</option>
            <option :value="true">Báo người phụ trách</option>
            <option :value="false">Không báo người phụ trách</option>
          </select>
        </label>
        <label class="cb-check bot-toggle">
          <input type="checkbox" v-model="config.acceptFriends" />
          Cho phép nhận lời mời kết bạn
        </label>
      </section>

      <section class="bot-settings-section cb-stack">
        <h3>Nhãn Zalo cần bỏ qua</h3>
        <p v-if="optionsError" role="alert" class="cb-error">{{ optionsError }}</p>
        <div
          v-if="options?.labels.length"
          class="bot-selector-list"
          tabindex="0"
          aria-label="Nhãn Zalo đã đồng bộ"
        >
          <label v-for="{ name: label } in options.labels" :key="label" class="bot-option-row">
            <input type="checkbox" v-model="pickedLabels" :value="label" />
            <span>{{ label }}</span>
          </label>
        </div>
        <p v-else-if="options" class="cb-muted">Chưa có nhãn đồng bộ trên tài khoản đã chọn.</p>
        <div v-for="label in otherLabels" :key="label" class="bot-peer-row">
          <span>{{ label }}</span>
          <button type="button" @click="pickedLabels = pickedLabels.filter((value) => value !== label)">
            Gỡ
          </button>
        </div>
        <label>
          Thêm nhãn theo tên (phân cách bằng dấu phẩy)
          <input name="skipLabels" type="text" v-model="customLabels" />
        </label>
      </section>

      <details class="bot-settings-section bot-disclosure">
        <summary>Ngoại lệ tin riêng ({{ config.exceptions.length }}/20)</summary>
        <PeerPicker :accounts="chosen" kind="user" legend="Thêm ngoại lệ" @add="addException">
          <div
            class="cb-stack bot-exception"
            v-for="(e, i) in config.exceptions"
            :key="e.accountId + '/' + e.chatId"
          >
            <div class="bot-peer-row">
              <strong>{{ peerName(e) }}</strong>
              <button type="button" @click="config.exceptions.splice(i, 1)">Gỡ ngoại lệ</button>
            </div>
            <div class="cb-grid">
              <label>
                Chờ gom tin (giây)
                <input
                  type="number"
                  min="0"
                  max="60"
                  :value="e.waitSeconds"
                  @input="e.waitSeconds = numberValue($event)"
                />
              </label>
            </div>
          </div>
        </PeerPicker>
      </details>

      <section class="bot-settings-section cb-stack">
        <h3>Người phụ trách</h3>
        <p class="cb-muted">Người nhận câu hỏi khi bot cần thêm căn cứ để trả lời.</p>
        <PeerPicker
          :accounts="chosen"
          kind="user"
          legend="Chọn người nhận câu hỏi"
          @add="config.staffContact = $event"
        >
          <div v-if="config.staffContact" class="bot-peer-row">
            <strong>{{ peerName(config.staffContact) }}</strong>
            <button type="button" @click="config.staffContact = null">Gỡ người phụ trách</button>
          </div>
        </PeerPicker>
        <label>
          Gom thông báo cùng hội thoại (phút)
          <input
            type="number"
            min="0"
            max="240"
            :value="config.bellGapMinutes"
            placeholder="Mặc định 10"
            @input="config.bellGapMinutes = numberValue($event)"
          />
        </label>
      </section>

      <footer class="bot-editor-footer cb-stack">
        <label v-if="risk" class="cb-check bot-toggle">
          <input required type="checkbox" v-model="confirmRisk" />
          Xác nhận mở rộng đối tượng bot trả lời
        </label>
        <OperationStatus :busy :error />
        <div class="cb-actions">
          <button v-if="old" type="button" :disabled="busy" @click="emit('cancel')">Hủy sửa</button>
          <button v-if="!old" type="button" class="bot-icon-button" :disabled="busy" @click="step = 1">
            <ArrowLeft :size="15" aria-hidden="true" /> Quay lại
          </button>
          <button
            type="submit"
            class="primary"
            :disabled="busy || (risk && !confirmRisk)"
          >
            {{
              old ? 'Lưu cấu hình' : 'Tạo bot ở trạng thái tắt'
            }}
          </button>
        </div>
      </footer>
    </form>
  </section>
</template>
