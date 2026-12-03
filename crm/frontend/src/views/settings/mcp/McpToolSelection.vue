<template>
  <fieldset class="mcp-checklist mcp-picker">
    <legend>Công cụ MCP</legend>
    <div class="mcp-inline mcp-spread mcp-picker-heading">
      <label :for="prefix + '-search'">Tìm công cụ hoặc nhóm
        <input :id="prefix + '-search'" v-model="search" type="search" autocomplete="off" />
      </label>
      <p class="mcp-muted" aria-live="polite">Đã chọn {{ selectedNames.size }} công cụ</p>
    </div>
    <p v-if="!visibleGroups.length" class="mcp-muted" role="status">Không tìm thấy công cụ hoặc nhóm.</p>
    <div v-if="query && visibleGroups.length" class="mcp-inline">
      <button type="button" @click="setGroups(visibleGroups.map(group => group.id), true)">Chọn các nhóm trong kết quả tìm kiếm</button>
      <button type="button" @click="setGroups(visibleGroups.map(group => group.id), false)">Bỏ các nhóm trong kết quả tìm kiếm</button>
    </div>
    <div v-for="group in visibleGroups" :key="group.id" class="mcp-tool-group">
      <label class="mcp-check">
        <input :id="prefix + '-select-group-' + group.id" type="checkbox"
          :checked="selection.groupIds.includes(group.id)" @change="setGroups([group.id], checked($event))" />
        <span>Chọn cả nhóm {{ groupName(group) }}</span>
      </label>
      <details :id="prefix + '-group-' + group.id" :open="query ? true : undefined">
        <summary>{{ groupName(group) }} <small class="mcp-muted">· {{ group.tools?.length ?? 0 }} công cụ</small></summary>
        <p v-if="group.description" class="mcp-muted">{{ group.description }}</p>
        <ul class="mcp-tool-list">
          <li v-for="tool in group.visibleTools" :key="tool.name">
            <label class="mcp-check mcp-tool-check">
              <input :id="prefix + '-tool-' + tool.name" type="checkbox" :checked="selectedNames.has(tool.name)"
                :disabled="!allowUnavailable && !tool.available && !selectedNames.has(tool.name)"
                :aria-describedby="prefix + '-notes-' + tool.name" @change="setTool(tool.name, checked($event))" />
              <code>{{ tool.name }}</code>
            </label>
            <div :id="prefix + '-notes-' + tool.name" class="mcp-tool-notes">
              <small class="mcp-muted">{{ tool.nickPermission ? 'Theo nick · ' + nickPermissionNames[tool.nickPermission] : 'Workspace' }}</small>
              <small v-if="!tool.available" class="mcp-muted">{{ tokenToolReasons[tool.reason ?? ''] || 'Công cụ hiện chưa khả dụng.' }}</small>
            </div>
            <label v-if="required && selectedNames.has(tool.name)" class="mcp-check mcp-required-tool">
              <input :id="prefix + '-required-' + tool.name" v-model="required" type="checkbox" :value="tool.name" />
              <span>Bắt buộc có <code>{{ tool.name }}</code></span>
            </label>
          </li>
        </ul>
      </details>
    </div>
  </fieldset>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import type { McpCatalogGroup, McpToolSelection } from '@/api/mcp-settings';
import { nickPermissionNames, tokenGroupNames, tokenToolReasons } from './mcp-labels';

const props = defineProps<{ groups: McpCatalogGroup[]; prefix: string; allowUnavailable?: boolean }>();
const selection = defineModel<McpToolSelection>({ required: true });
const required = defineModel<string[]>('required');
const search = ref('');
const query = computed(() => normalize(search.value));
const groupedNames = computed(() => toolsInGroups(selection.value.groupIds));
const selectedNames = computed(() => selectedNamesFor(selection.value));
const visibleGroups = computed(() => props.groups.flatMap(group => {
  const tools = group.tools ?? [];
  const groupMatches = [group.id, groupName(group)].some(name => normalize(name).includes(query.value));
  const visibleTools = groupMatches ? tools : tools.filter(tool => normalize(tool.name).includes(query.value));
  return groupMatches || visibleTools.length ? [{ ...group, visibleTools }] : [];
}));

function normalize(value: string) {
  return value.trim().toLocaleLowerCase('vi').normalize('NFD').replace(/\p{M}/gu, '').replaceAll('đ', 'd').replaceAll('_', ' ');
}

function groupName(group: McpCatalogGroup) {
  return tokenGroupNames[group.id] || group.label;
}

function checked(event: Event) {
  return (event.target as HTMLInputElement).checked;
}

function toolsInGroups(ids: string[]) {
  return new Set(props.groups.filter(group => ids.includes(group.id))
    .flatMap(group => group.tools?.map(tool => tool.name) ?? []));
}

function selectedNamesFor(rules: McpToolSelection) {
  const names = toolsInGroups(rules.groupIds);
  for (const name of rules.includeTools) names.add(name);
  for (const name of rules.excludeTools) names.delete(name);
  return names;
}

function setGroups(ids: string[], enabled: boolean) {
  const groupIds = new Set(selection.value.groupIds);
  for (const id of ids) {
    if (enabled) groupIds.add(id);
    else groupIds.delete(id);
  }
  updateSelection({ ...selection.value, groupIds: [...groupIds] });
}

function setTool(name: string, enabled: boolean) {
  const include = new Set(selection.value.includeTools);
  const exclude = new Set(selection.value.excludeTools);
  if (enabled) {
    if (!groupedNames.value.has(name)) include.add(name);
    exclude.delete(name);
  } else {
    include.delete(name);
    if (groupedNames.value.has(name)) exclude.add(name);
  }
  updateSelection({ ...selection.value, includeTools: [...include], excludeTools: [...exclude] });
}

function updateSelection(next: McpToolSelection) {
  selection.value = next;
  if (!required.value) return;
  const selected = selectedNamesFor(next);
  required.value = required.value.filter(name => selected.has(name));
}
</script>
