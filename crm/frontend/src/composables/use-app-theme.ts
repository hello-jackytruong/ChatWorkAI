import { computed, ref, watch, type Ref } from 'vue';

export type AppThemePreference = 'light' | 'dark' | 'auto';
export type VuetifyThemeName = 'hsLight' | 'hsDark';

const STORAGE_KEY = 'theme';

export function normalizeThemePreference(raw: string | null | undefined): AppThemePreference {
  const val = (raw ?? '').trim().toLowerCase();
  if (val === 'dark' || val === 'hsdark' || val === 'legacy-dark') return 'dark';
  if (val === 'auto' || val === 'system') return 'auto';
  return 'light';
}

export function resolveDarkMode(pref: AppThemePreference): boolean {
  if (pref === 'dark') return true;
  if (pref === 'auto') {
    return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)').matches
      : false;
  }
  return false;
}

const storedRaw = typeof localStorage !== 'undefined' ? localStorage.getItem(STORAGE_KEY) : null;
const preference: Ref<AppThemePreference> = ref(normalizeThemePreference(storedRaw));
const systemPrefersDark = ref(
  typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: dark)').matches
    : false,
);

let mediaBound = false;
function bindSystemListener() {
  if (mediaBound || typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
  mediaBound = true;
  const mq = window.matchMedia('(prefers-color-scheme: dark)');
  const onChange = (e: MediaQueryListEvent) => {
    systemPrefersDark.value = e.matches;
    applyDomTheme();
  };
  mq.addEventListener?.('change', onChange);
}

export const isDarkTheme = computed(() =>
  preference.value === 'dark' || (preference.value === 'auto' && systemPrefersDark.value),
);

export const vuetifyThemeName = computed<VuetifyThemeName>(() =>
  isDarkTheme.value ? 'hsDark' : 'hsLight',
);

export function applyDomTheme() {
  if (typeof document === 'undefined') return;
  const dark = isDarkTheme.value;
  const root = document.documentElement;
  root.setAttribute('data-theme', dark ? 'dark' : 'light');
  root.style.colorScheme = dark ? 'dark' : 'light';
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) {
    metaTheme.setAttribute('content', dark ? '#181b20' : '#ffffff');
  }
}

export function initAppTheme() {
  bindSystemListener();
  applyDomTheme();
}

export function useAppTheme() {
  bindSystemListener();

  function setTheme(next: AppThemePreference) {
    preference.value = next;
    try {
      localStorage.setItem(STORAGE_KEY, next);
    } catch { /* ignore storage quota/privacy mode */ }
    applyDomTheme();
  }

  function toggleTheme() {
    setTheme(isDarkTheme.value ? 'light' : 'dark');
  }

  watch(isDarkTheme, () => applyDomTheme(), { immediate: true });

  return {
    themePreference: preference,
    isDark: isDarkTheme,
    vuetifyThemeName,
    setTheme,
    toggleTheme,
  };
}
