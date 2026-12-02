<template>
  <Transition name="panel-slide">
    <div v-if="open" class="panel-backdrop" @click.self="$emit('close')">
      <aside class="panel">
        <header class="panel-head">
          <div class="head-left">
            <div class="head-accent" :style="{ background: accentColor }"></div>
            <div>
              <div class="head-eyebrow">Phòng ban</div>
              <h2 class="head-title">{{ localName || '...' }}</h2>
            </div>
          </div>
          <button class="panel-close" @click="$emit('close')">×</button>
        </header>

        <div class="panel-body">
          <!-- ── Info section ─────────────────────── -->
          <section class="section">
            <h3 class="section-title">Thông tin</h3>
            <label class="field-label">Tên phòng ban</label>
            <input v-model="localName" class="field-input" :disabled="!canEditDepartment || busy" @blur="saveName" @keyup.enter="saveName" />
            <div v-if="parentName" class="parent-hint">
              <span class="hint-label">Thuộc:</span>
              <strong>{{ parentName }}</strong>
            </div>
          </section>

          <!-- ── Leader / Deputy ──────────────────── -->
          <section class="section">
            <h3 class="section-title">Bổ nhiệm</h3>

            <div class="role-block">
              <div class="role-head">
                <span class="role-tag role-leader">👑 Trưởng phòng</span>
                <button
                  v-if="localLeaderId && canManageEmployee(localLeaderId)"
                  class="btn-unassign"
                  :disabled="busy"
                  @click="unassignRole('leader', localLeaderId)"
                >
                  Bỏ chức vụ
                </button>
              </div>
              <select
                v-model="leaderPicker"
                class="field-input"
                :disabled="!canEditDepartment || busy"
                @change="assignRole('leader', leaderPicker)"
              >
                <option value="">— Chưa bổ nhiệm —</option>
                <option v-for="u in allUsers" :key="u.id" :value="u.id" :disabled="!canManageEmployee(u.id)">
                  {{ u.fullName }} ({{ u.email }})
                </option>
              </select>
            </div>

            <div class="role-block">
              <div class="role-head">
                <span class="role-tag role-deputy">🎖️ Phó phòng</span>
                <button
                  v-if="localDeputyId && canManageEmployee(localDeputyId)"
                  class="btn-unassign"
                  :disabled="busy"
                  @click="unassignRole('deputy', localDeputyId)"
                >
                  Bỏ chức vụ
                </button>
              </div>
              <select
                v-model="deputyPicker"
                class="field-input"
                :disabled="!canEditDepartment || busy"
                @change="assignRole('deputy', deputyPicker)"
              >
                <option value="">— Chưa bổ nhiệm —</option>
                <option v-for="u in allUsers" :key="u.id" :value="u.id" :disabled="!canManageEmployee(u.id)">
                  {{ u.fullName }} ({{ u.email }})
                </option>
              </select>
            </div>
          </section>

          <!-- ── Members list ─────────────────────── -->
          <section class="section">
            <div class="section-title-row">
              <h3 class="section-title">Nhân viên ({{ memberRows.length }})</h3>
              <button v-if="canEditDepartment" class="btn-add-member" :disabled="busy" @click="showAddMember = !showAddMember">
                {{ showAddMember ? '× Hủy thêm' : '+ Thêm nhân viên' }}
              </button>
            </div>

            <div v-if="showAddMember" class="add-member-row">
              <select v-model="newMemberId" class="field-input flex-grow">
                <option value="">— Chọn nhân viên cần thêm —</option>
                <option v-for="u in availableForAdd" :key="u.id" :value="u.id" :disabled="!canManageEmployee(u.id)">
                  {{ u.fullName }} ({{ u.email }})
                </option>
              </select>
              <button class="btn-primary-sm" :disabled="!newMemberId || busy" @click="addMember">Thêm</button>
            </div>

            <ul v-if="memberRows.length" class="member-list">
              <li v-for="m in memberRows" :key="m.userId" class="member-row">
                <span class="member-avatar" :style="{ background: avatarColor(m.fullName) }">
                  {{ initials(m.fullName) }}
                </span>
                <div class="member-info">
                  <div class="member-name">{{ m.fullName }}</div>
                  <div class="member-email">{{ m.email }}</div>
                </div>
                <span class="member-role-tag" :class="`role-tag-${m.deptRole}`">
                  {{ roleLabel(m.deptRole) }}
                </span>
                <button v-if="m.deptRole === 'member' && canManageEmployee(m.userId)" class="btn-remove-member" :disabled="busy" @click="removeMember(m.userId)">×</button>
              </li>
            </ul>
            <div v-else class="empty-members">
              Chưa có nhân viên.
            </div>
          </section>

          <!-- ── Danger zone ─────────────────────── -->
          <section v-if="canEditDepartment" class="section section-danger">
            <h3 class="section-title danger-title">Vùng nguy hiểm</h3>
            <p class="danger-desc">
              Xóa phòng ban — chỉ được phép khi phòng đã rỗng (không còn nhân viên + không còn phòng con).
            </p>
            <button class="btn-danger" :disabled="busy" @click="confirmArchive">🗑 Xóa phòng ban</button>
          </section>
        </div>

        <p v-if="error" class="panel-error">{{ error }}</p>
      </aside>
    </div>
  </Transition>
</template>

<script setup lang="ts">
import { ref, computed, watch } from 'vue';
import { canManageRbacEmployee, useRbacStore, type DepartmentNode, type RbacUser } from '@/stores/rbac';
import { api } from '@/api/index';

const props = defineProps<{
  open: boolean;
  node: DepartmentNode | null;
  parentName?: string | null;
  allUsers: RbacUser[];
  currentUserId: string;
  currentUserRole: string;
}>();
const canEditDepartment = computed(() => props.currentUserRole === 'owner' || props.currentUserRole === 'admin');
function canManageEmployee(userId: string) {
  const employee = props.allUsers.find((user) => user.id === userId);
  return !!employee && canManageRbacEmployee({ id: props.currentUserId, role: props.currentUserRole }, employee);
}
const emit = defineEmits<{ close: []; archived: [] }>();

const store = useRbacStore();
const busy = ref(false);
const error = ref('');
const showAddMember = ref(false);
const newMemberId = ref('');

const localName = ref('');
const localLeaderId = ref<string | null>(null);
const localDeputyId = ref<string | null>(null);
const leaderPicker = ref('');
const deputyPicker = ref('');

const memberRows = ref<Array<{ userId: string; fullName: string; email: string; deptRole: 'leader' | 'deputy' | 'member' }>>([]);

const accentColor = computed(() => {
  const depth = props.node?.depth ?? 0;
  return ['#181d26', '#aa2d00', '#0a2e0e', '#d9a441', '#1b61c9'][Math.min(depth, 4)];
});

watch(() => [props.open, props.node?.id], async () => {
  if (!props.open || !props.node) return;
  localName.value = props.node.name;
  localLeaderId.value = props.node.leaderUserId;
  localDeputyId.value = props.node.deputyUserId;
  leaderPicker.value = props.node.leaderUserId ?? '';
  deputyPicker.value = props.node.deputyUserId ?? '';
  error.value = '';
  showAddMember.value = false;
  newMemberId.value = '';
  await loadMembers();
}, { immediate: true });

async function loadMembers() {
  if (!props.node) return;
  try {
    const { data } = await api.get('/rbac/users', { params: { departmentId: props.node.id } });
    memberRows.value = (data.users ?? [])
      .filter((u: any) => u.departmentMember?.departmentId === props.node!.id)
      .map((u: any) => ({
        userId: u.id,
        fullName: u.fullName || u.email,
        email: u.email,
        deptRole: u.departmentMember.deptRole,
      }));
  } catch (e) {
    console.warn('Load members failed', e);
    memberRows.value = [];
  }
}

const availableForAdd = computed(() => {
  const inDeptIds = new Set(memberRows.value.map((m) => m.userId));
  return props.allUsers.filter((u) => !inDeptIds.has(u.id) && !u.departmentMember);
});

async function saveName() {
  if (!canEditDepartment.value) return;
  if (!props.node || !localName.value.trim() || localName.value === props.node.name) return;
  busy.value = true;
  try {
    await store.renameDepartment(props.node.id, localName.value.trim());
  } catch (e: any) {
    error.value = e?.response?.data?.error || 'Lỗi đổi tên';
    localName.value = props.node.name;
  } finally {
    busy.value = false;
  }
}

async function assignRole(role: 'leader' | 'deputy', userId: string) {
  if (!canManageEmployee(userId)) return;
  if (!props.node) return;
  if (!userId) return;
  busy.value = true;
  error.value = '';
  try {
    await store.assignMember(props.node.id, userId, role);
    if (role === 'leader') localLeaderId.value = userId;
    else localDeputyId.value = userId;
    await loadMembers();
  } catch (e: any) {
    error.value = e?.response?.data?.error || `Lỗi gán ${role}`;
  } finally {
    busy.value = false;
  }
}

async function unassignRole(role: 'leader' | 'deputy', userId: string) {
  if (!canManageEmployee(userId)) return;
  if (!props.node) return;
  // Chuyển role này sang 'member' (keep user in dept)
  busy.value = true;
  error.value = '';
  try {
    await store.assignMember(props.node.id, userId, 'member');
    if (role === 'leader') { localLeaderId.value = null; leaderPicker.value = ''; }
    else { localDeputyId.value = null; deputyPicker.value = ''; }
    await loadMembers();
  } catch (e: any) {
    error.value = e?.response?.data?.error || 'Lỗi bỏ chức vụ';
  } finally {
    busy.value = false;
  }
}

async function addMember() {
  if (!canManageEmployee(newMemberId.value)) return;
  if (!props.node || !newMemberId.value) return;
  busy.value = true;
  error.value = '';
  try {
    await store.assignMember(props.node.id, newMemberId.value, 'member');
    newMemberId.value = '';
    showAddMember.value = false;
    await loadMembers();
  } catch (e: any) {
    error.value = e?.response?.data?.error || 'Lỗi thêm nhân viên';
  } finally {
    busy.value = false;
  }
}

async function removeMember(userId: string) {
  if (!canManageEmployee(userId)) return;
  if (!props.node) return;
  if (!confirm('Xóa nhân viên này khỏi phòng ban?')) return;
  busy.value = true;
  try {
    await api.delete(`/departments/${props.node.id}/members/${userId}`);
    await loadMembers();
    await store.loadDepartments();
  } catch (e: any) {
    error.value = e?.response?.data?.error || 'Lỗi xóa nhân viên';
  } finally {
    busy.value = false;
  }
}

async function confirmArchive() {
  if (!canEditDepartment.value) return;
  if (!props.node) return;
  if (!confirm(`Xóa phòng "${props.node.name}"? Phải rỗng (không còn nhân viên + không còn phòng con).`)) return;
  busy.value = true;
  try {
    await store.archiveDepartment(props.node.id);
    emit('archived');
    emit('close');
  } catch (e: any) {
    error.value = e?.response?.data?.error || 'Lỗi xóa';
  } finally {
    busy.value = false;
  }
}

function roleLabel(r: string) {
  return r === 'leader' ? '👑 Trưởng' : r === 'deputy' ? '🎖️ Phó' : '👤 Nhân viên';
}

function initials(name: string): string {
  if (!name) return '?';
  const parts = name.trim().split(/\s+/);
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

function avatarColor(name: string): string {
  const colors = ['#aa2d00', '#0a2e0e', '#d9a441', '#1b61c9', '#7a2000', '#1a3866'];
  const h = (name || '').split('').reduce((a, c) => a + c.charCodeAt(0), 0);
  return colors[h % colors.length];
}
</script>

<style scoped>
/* Slide panel styles live in @/assets/rbac-page.css; only component transitions + local hints here */
.parent-hint {
  margin-top: 10px;
  padding: 8px 12px;
  background: var(--warning-soft, #fdf3df);
  border-radius: var(--ui-r-ctrl, 8px);
  border-left: 3px solid var(--warning, #d9a441);
  font-size: 12px;
  color: var(--ink-2, #41454d);
}
.hint-label { font-weight: 500; margin-right: 6px; }
:global([data-theme="dark"]) .parent-hint { color: #fcd34d; }

/* Transitions */
.panel-slide-enter-active, .panel-slide-leave-active { transition: opacity 0.2s; }
.panel-slide-enter-from, .panel-slide-leave-to { opacity: 0; }
.panel-slide-enter-active .panel,
.panel-slide-leave-active .panel { transition: transform 0.25s cubic-bezier(0.4, 0, 0.2, 1); }
.panel-slide-enter-from .panel { transform: translateX(100%); }
.panel-slide-leave-to .panel { transform: translateX(100%); }
</style>
