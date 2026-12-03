<template>
  <div class="mobile-contacts pa-3">
    <PilotPageHeader title="Khách hàng">
      <template #meta>{{ total }} khách</template>
      <template #actions>
        <RouterLink class="dossiers-link" :to="customerProfilesPath">Hồ sơ khách hàng</RouterLink>
        <v-btn color="primary" size="small" aria-label="Thêm khách hàng" @click="openCreate">+ Thêm khách</v-btn>
      </template>
    </PilotPageHeader>
    <section aria-label="Công cụ khách hàng" class="mobile-toolbar">
      <!-- Search bar -->
      <v-text-field
        v-model="filters.search"
        aria-label="Tìm khách hàng" placeholder="Tìm khách hàng..."
        prepend-inner-icon="mdi-magnify"
        variant="outlined"
        density="compact"
        hide-details
        clearable
        rounded="xl"
        class="mb-3"
        @update:model-value="onSearch"
      />

      <div class="mobile-create-actions">
        <button type="button" class="mobile-filter-toggle" aria-controls="mobile-contacts-filters" :aria-expanded="filtersOpen" @click="filtersOpen = !filtersOpen">
          <v-icon size="16">mdi-filter-variant</v-icon> Bộ lọc {{ filters.status ? '(1)' : '' }}
        </button>
        <v-btn size="small" variant="text" aria-label="Thêm khách hàng nhanh" @click="showQuick = true">Thêm nhanh</v-btn>
      </div>
      <div v-show="filtersOpen" id="mobile-contacts-filters">
        <select v-model="filters.status" aria-label="Trạng thái khách hàng" @change="fetchContacts()">
          <option value="">Tất cả trạng thái</option>
          <option v-for="status in STATUS_OPTIONS" :key="status.value" :value="status.value">{{ status.text }}</option>
        </select>
      </div>
    </section>

    <!-- Loading -->
    <div v-if="loading" class="d-flex justify-center py-8">
      <v-progress-circular indeterminate color="primary" />
    </div>

    <!-- Contact cards -->
    <div v-else class="d-flex flex-column gap-2">
      <v-card
        v-for="contact in contacts"
        :key="contact.id"
        tag="button"
        type="button"
        variant="outlined"
        rounded="lg"
        class="pa-3 contact-card"
        @click="openContact(contact)"
      >
        <div class="d-flex align-center">
          <v-avatar size="40" color="grey-lighten-2" class="mr-3">
            <v-img v-if="contact.avatarUrl" :src="contact.avatarUrl" />
            <v-icon v-else size="20">mdi-account</v-icon>
          </v-avatar>
          <div style="flex: 1; min-width: 0;">
            <div class="text-body-2 font-weight-medium text-truncate">{{ contact.crmName || contact.fullName || '—' }}</div>
            <div class="text-caption text-medium-emphasis">{{ contact.phone || 'Chưa có SĐT' }}</div>
          </div>
          <v-chip v-if="contact.status" :color="statusColor(contact.status)" size="x-small" variant="tonal">
            {{ statusLabel(contact.status) }}
          </v-chip>
        </div>
      </v-card>

      <div v-if="contacts.length === 0" class="text-center py-8 text-medium-emphasis">
        Không tìm thấy khách hàng
      </div>
    </div>

    <AddCustomerQuickDialog v-model="showQuick" lead-source="contacts_quick" @created="onSaved" />
    <!-- Detail dialog -->
    <ContactDetailDialog
      v-model="showDialog"
      :contact="selectedContact"
      :initial-tab="openCardProfile ? 'card-profile' : undefined"
      @saved="onSaved"
      @deleted="onDeleted"
    />
  </div>
</template>

<script setup lang="ts">
import { ref, watch, nextTick, onMounted, onUnmounted } from 'vue';
import PilotPageHeader from '@/components/ui/PilotPageHeader.vue';
import AddCustomerQuickDialog from '@/components/contacts/AddCustomerQuickDialog.vue';
import ContactDetailDialog from '@/components/contacts/ContactDetailDialog.vue';
import { useContacts, STATUS_OPTIONS } from '@/composables/use-contacts';
import type { Contact } from '@/composables/use-contacts';
import { customerProfilesPath } from '@/api/customer-profiles';

const props = defineProps<{ focusContact?: Contact | null; focusCardProfile?: boolean }>();
const emit = defineEmits<{ 'focus-handled': [] }>();
const { contacts, total, loading, filters, fetchContacts } = useContacts();

const showQuick = ref(false);
const showDialog = ref(false);
const selectedContact = ref<Contact | null>(null);
const openCardProfile = ref(false);

let dialogTrigger: HTMLElement | null = null;
watch(() => showDialog.value || showQuick.value, async (open) => {
  if (open) {
    dialogTrigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  } else {
    await nextTick();
    dialogTrigger?.focus({ preventScroll: true });
    dialogTrigger = null;
  }
});

function statusColor(status: string) {
  const map: Record<string, string> = {
    new: 'grey', contacted: 'blue', interested: 'orange',
    converted: 'success', lost: 'error',
  };
  return map[status] ?? 'grey';
}

function statusLabel(value: string) {
  return STATUS_OPTIONS.find(o => o.value === value)?.text ?? value;
}

const filtersOpen = ref(false);

let searchTimeout: ReturnType<typeof setTimeout>;
function onSearch() {
  clearTimeout(searchTimeout);
  searchTimeout = setTimeout(() => fetchContacts(), 300);
}

function openContact(contact: Contact, fromDossier = false) {
  openCardProfile.value = fromDossier;
  selectedContact.value = contact;
  showDialog.value = true;
}

watch(() => props.focusContact, (contact) => {
  if (contact) {
    openContact(contact, props.focusCardProfile);
    emit('focus-handled');
  }
}, { immediate: true });

function openCreate() {
  openCardProfile.value = false;
  selectedContact.value = null;
  showDialog.value = true;
}

function onSaved() { fetchContacts(); }
function onDeleted() { fetchContacts(); }

onMounted(() => fetchContacts());
onUnmounted(() => clearTimeout(searchTimeout));
</script>

<style scoped>
.mobile-contacts {
  min-width: 0;
  padding: 12px !important;
  background: var(--pilot-surface-muted, rgb(var(--v-theme-background)));
  color: var(--pilot-ink, rgb(var(--v-theme-on-background)));
}
.mobile-toolbar { margin: 12px 0; }
.dossiers-link { color: var(--pilot-accent, var(--brand)); font-size: 13px; font-weight: 650; padding: 8px 0; }
.mobile-filter-toggle, #mobile-contacts-filters select {
  height: var(--ui-h-ctrl, 34px);
  padding: 0 12px;
  border-radius: var(--ui-r-ctrl, 8px);
  border: 1px solid var(--pilot-border, var(--line));
  background: var(--pilot-surface, var(--surface));
  color: var(--pilot-ink, var(--ink));
  font-size: 13px;
  font-weight: 600;
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
#mobile-contacts-filters select { margin-top: 8px; width: 100%; }
.mobile-create-actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.mobile-contacts > .d-flex.flex-column { gap: 8px; }
.mobile-create-actions .mobile-create-primary {
  background: var(--pilot-accent, var(--brand));
  color: white;
}
.contact-card {
  text-align: start;
  background: var(--pilot-surface, rgb(var(--v-theme-surface)));
  color: var(--pilot-ink, rgb(var(--v-theme-on-surface)));
  border-color: var(--pilot-border, rgba(var(--v-border-color), var(--v-border-opacity))) !important;
  border-radius: var(--ui-r-card, 12px) !important;
}
</style>
