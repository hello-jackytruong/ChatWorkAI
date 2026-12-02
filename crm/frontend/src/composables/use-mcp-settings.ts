import { computed, inject, provide, ref, shallowRef, watch, type InjectionKey } from 'vue';
import { isAxiosError } from 'axios';
import { mcpSettingsApi, type McpFilters, type McpPage, type McpScope } from '@/api/mcp-settings';
import { useAuthStore } from '@/stores/auth';

export function useMcpRead<Params, Result>(
  request: () => Params | undefined,
  load: (params: Params, signal: AbortSignal) => Promise<Result>,
) {
  const data = shallowRef<Result>();
  const loading = ref(false);
  const error = ref(false);
  const errorStatus = ref<number>();
  const errorCode = ref<string>();
  const revision = ref(0);
  const reload = () => { revision.value += 1; };

  watch([request, revision], async ([params], _, onCleanup) => {
    data.value = undefined;
    error.value = false;
    errorStatus.value = undefined;
    errorCode.value = undefined;
    loading.value = params !== undefined;
    if (params === undefined) return;

    const controller = new AbortController();
    onCleanup(() => controller.abort());
    try {
      const result = await load(params, controller.signal);
      if (!controller.signal.aborted) data.value = result;
    } catch (failure) {
      if (!controller.signal.aborted) {
        error.value = true;
        errorStatus.value = mcpErrorStatus(failure);
        errorCode.value = mcpErrorCode(failure);
      }
    } finally {
      if (!controller.signal.aborted) loading.value = false;
    }
  }, { immediate: true });

  return { data, loading, error, errorStatus, errorCode, reload };
}

export function useMcpPage<T>(scope: McpScope, load: (params: McpFilters, signal: AbortSignal) => Promise<McpPage<T>>) {
  const filters = shallowRef<McpFilters>({});
  const cursors = ref<(string | undefined)[]>([undefined]);
  const page = computed(() => cursors.value.length);
  const request = computed<McpFilters>(() => {
    const cursor = cursors.value.at(-1);
    return { scope, limit: '25', ...filters.value, ...(cursor ? { cursor } : {}) };
  });
  const result = useMcpRead(() => request.value, load);

  function apply(values: McpFilters) {
    filters.value = Object.fromEntries(Object.entries(values)
      .map(([key, value]) => [key, value.trim()])
      .filter(([, value]) => value));
    cursors.value = [undefined];
  }

  function next() {
    const cursor = result.data.value?.nextCursor;
    if (cursor) cursors.value.push(cursor);
  }

  function previous() {
    if (page.value > 1) cursors.value.pop();
  }

  return { ...result, page, filters, apply, next, previous };
}

function createCapabilities() {
  const auth = useAuthStore();
  return useMcpRead(() => {
    const user = auth.user;
    if (!user || !auth.isAuthenticated) return;
    return JSON.stringify([user.orgId, user.id, user.role, user.grants]);
  }, (_, signal) => mcpSettingsApi.capabilities(signal));
}

const capabilitiesKey: InjectionKey<ReturnType<typeof createCapabilities>> = Symbol('mcp-settings-capabilities');

export function provideMcpCapabilities() {
  const capabilities = createCapabilities();
  provide(capabilitiesKey, capabilities);
  return capabilities;
}

export function useMcpCapabilities() {
  return inject(capabilitiesKey) ?? createCapabilities();
}

export function mcpErrorStatus(error: unknown) {
  return isAxiosError(error) ? error.response?.status : undefined;
}

export function mcpErrorCode(error: unknown) {
  const code = isAxiosError<{ code?: unknown }>(error) ? error.response?.data?.code : undefined;
  return typeof code === 'string' ? code : undefined;
}
