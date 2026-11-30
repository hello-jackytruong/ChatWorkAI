<template>
  <v-dialog v-model="open" max-width="480" persistent>
    <v-card>
      <v-card-title class="d-flex align-center">
        <v-icon class="mr-2">mdi-account-group-outline</v-icon>
        Tạo nhóm mới
      </v-card-title>

      <v-card-text>
        <v-text-field
          v-model="name"
          label="Tên nhóm"
          variant="outlined"
          density="comfortable"
          autofocus
          :disabled="saving"
          :rules="[v => !!v || 'Vui lòng nhập tên nhóm']"
          class="mb-3"
        />
        <v-autocomplete
          v-model="selected"
          :items="friends"
          item-title="name"
          item-value="uid"
          label="Thành viên"
          placeholder="Tìm bạn bè theo tên"
          variant="outlined"
          density="comfortable"
          multiple
          chips
          closable-chips
          hide-selected
          return-object
          :loading="loading"
          :disabled="saving"
          :error-messages="loadError ? [loadError] : []"
          :no-data-text="loading ? 'Đang tải bạn bè…' : (friends.length ? 'Không tìm thấy bạn bè phù hợp' : 'Nick này chưa có bạn bè trên Zalo')"
        >
          <template #item="{ props: itemProps, item }">
            <v-list-item v-bind="itemProps" :prepend-avatar="item.avatar || undefined" />
          </template>
          <template v-if="loadError" #append-inner>
            <v-btn
              size="small"
              variant="text"
              aria-label="Tải lại danh sách bạn bè"
              @click.stop="retry++"
            >
              Thử lại
            </v-btn>
          </template>
        </v-autocomplete>
      </v-card-text>

      <v-card-actions class="px-4 pb-4">
        <v-spacer />
        <v-btn variant="text" :disabled="saving" @click="open = false">Hủy</v-btn>
        <v-btn
          color="primary"
          variant="elevated"
          :loading="saving"
          :disabled="saving || !name.trim() || !selected.length || !accountId"
          @click="submit"
        >
          Tạo nhóm
        </v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<script setup lang="ts">
import { ref, watch } from 'vue';
import { api } from '@/api/index';

const props = defineProps<{ accountId: string; saving: boolean }>();
const open = defineModel<boolean>({ required: true });
const emit = defineEmits<{
  create: [payload: { name: string; memberIds: string[] }];
}>();

interface MemberOption {
  uid: string;
  name: string;
  avatar?: string | null;
}

const name = ref('');
const selected = ref<MemberOption[]>([]);
const friends = ref<MemberOption[]>([]);
const loading = ref(false);
const loadError = ref('');
const retry = ref(0);

watch([open, () => props.accountId], () => {
  name.value = '';
  selected.value = [];
});

interface ZaloFriend {
  userId: string;
  displayName?: string;
  zaloName?: string;
  avatar?: string;
}

watch([open, () => props.accountId, retry], async ([isOpen, accountId], _previous, onCleanup) => {
  friends.value = [];
  loadError.value = '';
  loading.value = Boolean(isOpen && accountId);
  if (!isOpen || !accountId) return;

  const controller = new AbortController();
  onCleanup(() => controller.abort());

  try {
    const { data } = await api.get<{ data: ZaloFriend[] }>(
      `/zalo-accounts/${encodeURIComponent(accountId)}/friends`,
      { signal: controller.signal },
    );
    if (controller.signal.aborted) return;
    if (!Array.isArray(data.data)) throw new Error('Invalid Zalo friends response');
    friends.value = data.data
      .filter(friend => typeof friend.userId === 'string' && /^\d+$/.test(friend.userId))
      .map(friend => ({
        uid: friend.userId,
        name: friend.displayName || friend.zaloName || 'Bạn bè Zalo',
        avatar: friend.avatar,
      }));
  } catch {
    if (!controller.signal.aborted) loadError.value = 'Không tải được danh sách bạn bè từ Zalo.';
  } finally {
    if (!controller.signal.aborted) loading.value = false;
  }
}, { immediate: true });

function submit() {
  const groupName = name.value.trim();
  if (props.saving || !props.accountId || !groupName || !selected.value.length) return;
  emit('create', { name: groupName, memberIds: selected.value.map(member => member.uid) });
}
</script>
