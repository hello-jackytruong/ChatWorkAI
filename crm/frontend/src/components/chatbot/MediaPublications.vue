<script setup lang="ts">
import { computed, ref } from 'vue';
import { api } from '@/api/index';
import { chatbot, errorText, pathId, type Account } from '@/api/chatbot';
import MediaReplyThumbnail from './MediaReplyThumbnail.vue';

const props = defineProps<{ assistantId: string }>();
const assistantPath = computed(() => chatbot + '/assistants/' + pathId(props.assistantId));
const path = computed(() => assistantPath.value + '/media-publications');
const purposes = [
  ['overview', 'Giới thiệu'], ['product', 'Sản phẩm'], ['schedule', 'Lịch học'],
  ['price', 'Bảng giá'], ['program', 'Chương trình'], ['review', 'Đánh giá'], ['file', 'Tài liệu tải về'],
];
type LibrarySource = { id: string; name: string; sourceAccountId?: string | null; description?: string };
type Asset = LibrarySource & { kind: 'image' | 'file'; mimeType?: string; required?: boolean };
type Publication = {
  id: string; revisionId: string; revision: number; name: string; status: string;
  purpose: string; subject: string; description: string; situation: string; audience: string;
  aliases: string[]; campus?: string; term?: string; variant?: string; source?: string; sourceVersion?: string;
  accountId?: string; items: { assetId: string; filename: string; kind: 'image' | 'file'; required: boolean }[];
};
const rows = ref<Publication[]>([]);
const library = ref<Asset[]>([]);
const selected = ref<Asset[]>([]);
const albums = ref<LibrarySource[]>([]);
const accounts = ref<Pick<Account, 'id' | 'name'>[]>([]);
const canPublish = ref(false);
const albumId = ref('');
const editing = ref<Publication | null>(null);
const query = ref('');
const busy = ref(false);
const error = ref('');
const opened = ref(false);
const name = ref('');
const description = ref('');
const situation = ref('');
const purpose = ref('overview');
const subject = ref('');
const aliases = ref('');
const campus = ref('');
const term = ref('');
const variant = ref('');
const source = ref('');
const sourceVersion = ref('');
const accountId = ref('');
const effectiveFrom = ref('');
const effectiveTo = ref('');
const verified = ref(false);
const sharingApproved = ref(false);
const allTogether = ref(false);
const scoped = computed(() => ['schedule', 'price', 'program'].includes(purpose.value));
const audience = ref('all');
const selectedAlbum = computed(() => albums.value.find(album => album.id === albumId.value));
const lockedScope = computed(() =>
  selectedAlbum.value?.sourceAccountId || selected.value.find(item => item.sourceAccountId)?.sourceAccountId,
);
const hasAccount = (id: string) => accounts.value.some(account => account.id === id);
const compatibleSource = (item: LibrarySource) =>
  !item.sourceAccountId || (hasAccount(item.sourceAccountId) && (!accountId.value || item.sourceAccountId === accountId.value));
const availableAssets = computed(() => library.value.filter(compatibleSource));
const availableAlbums = computed(() => albums.value.filter(compatibleSource));
async function run(task: () => Promise<void>) {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  try { await task(); } catch (e) { error.value = errorText(e); } finally { busy.value = false; }
}
async function refresh() {
  const { data } = await api.get<{ items: Publication[] }>(path.value);
  rows.value = data.items;
}
async function refreshAccounts() {
  const { data } = await api.get<{ accounts: Pick<Account, 'id' | 'name'>[] }>(assistantPath.value + '/media-accounts');
  accounts.value = data.accounts;
  canPublish.value = true;
}
function open() {
  opened.value = true;
  return run(async () => {
    const results = await Promise.allSettled([refresh(), refreshAccounts()]);
    const failure = results.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
  });
}
function search() {
  return run(async () => {
    const { data } = await api.get<{ items: Asset[]; albums: LibrarySource[] }>(
      assistantPath.value + '/media-sources',
      { params: { q: query.value, accountId: accountId.value || undefined, limit: 30 } },
    );
    library.value = data.items;
    albums.value = data.albums;
  });
}
function changeScope() {
  selected.value = [];
  albumId.value = '';
  library.value = [];
  albums.value = [];
  verified.value = false;
}
function useSource(item: LibrarySource) {
  if (!compatibleSource(item)) return false;
  if (item.sourceAccountId) accountId.value = item.sourceAccountId;
  if (!description.value) description.value = (item.description?.trim() || item.name).slice(0, 1500);
  verified.value = false;
  return true;
}
function toggle(asset: Asset) {
  const index = selected.value.findIndex(item => item.id === asset.id);
  if (index >= 0) {
    selected.value.splice(index, 1);
    verified.value = false;
  } else if (selected.value.length < 6 && useSource(asset)) selected.value.push(asset);
}
function chooseAlbum(id: string) {
  const album = availableAlbums.value.find(item => item.id === id);
  if (album && !useSource(album)) return;
  albumId.value = album?.id ?? '';
  if (album) selected.value = [];
  verified.value = false;
}
function sourcePreview(asset: Asset) {
  const scope = asset.sourceAccountId || accountId.value;
  return assistantPath.value + '/media-sources/' + pathId(asset.id) + '/preview'
    + (scope ? '?accountId=' + pathId(scope) : '');
}
function suggestPdf() {
  const asset = selected.value.find(item => item.mimeType === 'application/pdf' || /\.pdf$/i.test(item.name));
  if (!asset) return;
  const previous = description.value;
  return run(async () => {
    const { data } = await api.get<{ description: string | null }>(
      assistantPath.value + '/media-sources/' + pathId(asset.id) + '/description',
      { params: { accountId: asset.sourceAccountId || accountId.value || undefined } },
    );
    if (!data.description) {
      error.value = 'Không tìm thấy lớp chữ đọc được trong PDF. Có thể nhập mô tả thủ công.';
      return;
    }
    if (description.value !== previous) return;
    description.value = data.description;
    verified.value = false;
  });
}
function publish() {
  if (!canPublish.value || (accountId.value && !hasAccount(accountId.value)) ||
    (lockedScope.value && lockedScope.value !== accountId.value)) return;
  return run(async () => {
    await api.post(path.value, {
      ...(editing.value && { publicationId: editing.value.id, expectedRevision: editing.value.revision }),
      name: name.value, description: description.value, situation: situation.value,
      purpose: purpose.value, subject: subject.value, audience: audience.value,
      aliases: aliases.value.split(',').map(value => value.trim()).filter(Boolean),
      ...(campus.value && { campus: campus.value }), ...(term.value && { term: term.value }),
      ...(variant.value && { variant: variant.value }), ...(source.value && { source: source.value }),
      ...(sourceVersion.value && { sourceVersion: sourceVersion.value }),
      ...(accountId.value && { accountId: accountId.value }),
      ...(effectiveFrom.value && { effectiveFrom: effectiveFrom.value }),
      ...(effectiveTo.value && { effectiveTo: effectiveTo.value }),
      verified: verified.value, ...(sharingApproved.value && { sharingApproved: true }),
      ...(albumId.value ? { albumId: albumId.value } : {
        items: selected.value.map(asset => ({ assetId: asset.id, required: allTogether.value || !!asset.required, description: asset.name })),
      }),
    });
    selected.value = [];
    albumId.value = '';
    editing.value = null;
    verified.value = false;
    sharingApproved.value = false;
    await refresh();
  });
}
function replace(row: Publication) {
  editing.value = row;
  name.value = row.name;
  description.value = row.description;
  situation.value = row.situation;
  purpose.value = row.purpose;
  audience.value = ['direct', 'group'].includes(row.audience) ? row.audience : 'all';
  subject.value = row.subject;
  aliases.value = row.aliases.join(', ');
  campus.value = row.campus ?? '';
  term.value = row.term ?? '';
  variant.value = row.variant ?? '';
  source.value = row.source ?? '';
  sourceVersion.value = row.sourceVersion ?? '';
  accountId.value = row.accountId ?? '';
  selected.value = row.items.map(item => ({ id: item.assetId, kind: item.kind, name: item.filename, required: item.required }));
  albumId.value = '';
  allTogether.value = false;
  effectiveFrom.value = '';
  effectiveTo.value = '';
  verified.value = false;
  sharingApproved.value = false;
}
function revoke(row: Publication) {
  return run(async () => {
    await api.post(path.value + '/' + pathId(row.id) + '/revoke', { expectedRevision: row.revision });
    await refresh();
  });
}
</script>

<template>
  <section class="cb-card cb-stack">
    <div class="cb-title">
      <div>
        <h3>Tư liệu chatbot</h3>
        <p class="cb-muted">Ảnh, album hoặc tệp đính kèm để trợ lý chủ động gửi cho khách đúng ngữ cảnh.</p>
      </div>
      <button v-if="!opened" type="button" @click="open">Quản lý tư liệu</button>
    </div>
    <template v-if="opened">
      <p v-if="error" role="alert" class="cb-error">{{ error }}</p>
      <ul v-if="rows.length" class="cb-media-pub-list">
        <li v-for="row in rows" :key="row.revisionId" class="cb-media-pub-item">
          <div class="cb-media-pub-head">
            <div class="cb-row">
              <strong>{{ row.name }}</strong>
              <span class="cb-badge cb-badge--accent">v{{ row.revision }}</span>
              <span
                class="cb-badge"
                :class="row.status === 'active' ? 'cb-badge--ok' : row.status === 'revoked' ? 'cb-badge--off' : ''"
              >
                {{ row.status === 'active' ? 'Đang dùng' : row.status === 'revoked' ? 'Đã thu hồi' : 'Đã thay thế' }}
              </span>
              <span v-if="row.accountId && hasAccount(row.accountId)" class="cb-muted">
                · {{ accounts.find(account => account.id === row.accountId)?.name }}
              </span>
            </div>
            <div
              v-if="canPublish && (!row.accountId || hasAccount(row.accountId)) && row.status !== 'revoked' && row.status !== 'replaced'"
              class="cb-actions"
            >
              <button type="button" class="cb-btn-sm" :disabled="busy" @click="replace(row)">Tạo bản mới</button>
              <button type="button" class="cb-btn-sm cb-btn-danger" :disabled="busy" @click="revoke(row)">Thu hồi</button>
            </div>
          </div>
          <div v-if="row.status === 'active'" class="cb-media-thumb-grid">
            <MediaReplyThumbnail v-for="item in row.items" :key="item.assetId" :name="item.filename" :kind="item.kind"
              :path="path + '/' + pathId(row.id) + '/revisions/' + pathId(row.revisionId) + '/items/' + pathId(item.assetId) + '/preview'" />
          </div>
        </li>
      </ul>
      <form v-if="canPublish" class="cb-subpanel cb-fields" @submit.prevent="publish">
        <strong v-if="editing">Bản mới của {{ editing.name }}</strong>
        <div class="cb-grid">
          <label>Phạm vi sử dụng
            <select name="media-scope" v-model="accountId" :disabled="busy || !!lockedScope" @change="changeScope">
              <option value="">Dùng chung cho trợ lý</option>
              <option v-for="account in accounts" :key="account.id" :value="account.id">{{ account.name }}</option>
            </select>
          </label>
          <label>Tìm trong kho <input v-model.trim="query" placeholder="Nhập tên ảnh hoặc tệp..."></label>
        </div>
        <small v-if="lockedScope" class="cb-muted">Tư liệu lưu từ hội thoại chỉ dùng được trên nick nguồn.</small>
        <div>
          <button type="button" :disabled="busy" @click="search">Tìm ảnh và tệp</button>
        </div>
        <label v-if="availableAlbums.length">Album trong kho
          <select name="media-album" :value="albumId" :disabled="busy" @change="chooseAlbum(($event.target as HTMLSelectElement).value)">
            <option value="">Chọn từng mục</option>
            <option v-for="album in availableAlbums" :key="album.id" :value="album.id">{{ album.name }}</option>
          </select>
        </label>
        <div v-if="!albumId && availableAssets.length" class="cb-media-asset-grid">
          <div v-for="asset in availableAssets" :key="asset.id" class="cb-media-asset-card">
            <label class="cb-check"><input type="checkbox" :checked="selected.some(item => item.id === asset.id)"
              :disabled="busy || (selected.length >= 6 && !selected.some(item => item.id === asset.id))"
              @change="toggle(asset)"> {{ asset.name }}</label>
            <MediaReplyThumbnail :key="sourcePreview(asset)" :name="asset.name" :kind="asset.kind" :path="sourcePreview(asset)" />
          </div>
        </div>
        <ol v-if="!albumId && selected.length" class="cb-stack"><li v-for="asset in selected" :key="asset.id" class="cb-row">
          <span>{{ asset.name }}</span> <button type="button" class="cb-btn-sm" @click="toggle(asset)">Bỏ</button>
        </li></ol>
        <label v-if="!albumId && selected.length > 1" class="cb-check"><input v-model="allTogether" type="checkbox"> Các mục phải gửi cùng nhau</label>
        <div class="cb-grid">
          <label>Tên tư liệu <input v-model.trim="name" required maxlength="160"></label>
          <label>Mục đích <select v-model="purpose"><option v-for="[id, label] in purposes" :key="id" :value="id">{{ label }}</option></select></label>
        </div>
        <label>Mô tả nội dung <textarea name="description" v-model.trim="description" required maxlength="1500" rows="3" /></label>
        <div v-if="selected.some(item => item.mimeType === 'application/pdf' || /\.pdf$/i.test(item.name))">
          <button type="button" class="cb-btn-sm" :disabled="busy" @click="suggestPdf">Gợi ý từ nội dung PDF</button>
        </div>
        <small class="cb-muted">Kiểm tra và bổ sung mô tả gợi ý trước khi xuất bản.</small>
        <label>Tình huống nên dùng <textarea v-model.trim="situation" required rows="2" /></label>
        <div class="cb-grid">
          <label>Sản phẩm, khóa học hoặc chương trình <input v-model.trim="subject" required></label>
          <label>Tên gọi khác, cách nhau bằng dấu phẩy <input v-model.trim="aliases"></label>
          <label>Đối tượng nhận <select v-model="audience"><option value="all">Cá nhân và nhóm</option><option value="direct">Cá nhân</option><option value="group">Nhóm</option></select></label>
          <label>Cơ sở <input v-model.trim="campus" :required="scoped"></label>
          <label>Kỳ áp dụng <input v-model.trim="term" :required="scoped"></label>
          <label>Biến thể <input v-model.trim="variant" :required="purpose === 'product'"></label>
          <label>Nguồn <input v-model.trim="source" :required="scoped"></label>
          <label>Phiên bản nguồn <input v-model.trim="sourceVersion" :required="scoped"></label>
          <label>Hiệu lực từ <input v-model="effectiveFrom" type="datetime-local"></label>
          <label>Hiệu lực đến <input v-model="effectiveTo" type="datetime-local" :required="scoped"></label>
        </div>
        <label class="cb-check"><input v-model="verified" type="checkbox" required> Đã kiểm tra nội dung và phiên bản</label>
        <label v-if="purpose === 'review'" class="cb-check"><input v-model="sharingApproved" type="checkbox" required> Được phép chia sẻ với khách</label>
        <div class="cb-actions">
          <button type="submit" class="primary" :disabled="busy || (!selected.length && !albumId)">Xuất bản tư liệu</button>
        </div>
      </form>
    </template>
  </section>
</template>
