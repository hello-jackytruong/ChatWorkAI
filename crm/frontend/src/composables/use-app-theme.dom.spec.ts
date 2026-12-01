// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

describe('useAppTheme', () => {
  const storage = new Map<string, string>();
  let metaEl: HTMLMetaElement;

  beforeEach(() => {
    storage.clear();
    metaEl = document.createElement('meta');
    metaEl.setAttribute('name', 'theme-color');
    metaEl.setAttribute('content', '#ffffff');
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => { storage.set(k, v); },
      removeItem: (k: string) => { storage.delete(k); },
    });
    if (!document.head.contains(metaEl)) {
      document.head.appendChild(metaEl);
    }
    vi.resetModules();
  });

  afterEach(() => {
    metaEl?.remove();
    document.documentElement.removeAttribute('data-theme');
    document.documentElement.style.colorScheme = '';
    vi.unstubAllGlobals();
  });

  it('normalizes legacy stored theme values cleanly', async () => {
    const { normalizeThemePreference } = await import('./use-app-theme');
    expect(normalizeThemePreference(null)).toBe('light');
    expect(normalizeThemePreference('hsLight')).toBe('light');
    expect(normalizeThemePreference('smax-light')).toBe('light');
    expect(normalizeThemePreference('dark')).toBe('dark');
    expect(normalizeThemePreference('hsDark')).toBe('dark');
    expect(normalizeThemePreference('legacy-dark')).toBe('dark');
    expect(normalizeThemePreference('auto')).toBe('auto');
  });

  it('syncs html data-theme, colorScheme, theme-color meta, and vuetifyThemeName when toggling', async () => {
    const { useAppTheme, initAppTheme } = await import('./use-app-theme');
    initAppTheme();
    const { isDark, vuetifyThemeName, toggleTheme, setTheme } = useAppTheme();

    expect(isDark.value).toBe(false);
    expect(vuetifyThemeName.value).toBe('hsLight');
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');

    toggleTheme();
    expect(isDark.value).toBe(true);
    expect(vuetifyThemeName.value).toBe('hsDark');
    expect(storage.get('theme')).toBe('dark');
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    expect(document.documentElement.style.colorScheme).toBe('dark');
    expect(metaEl.getAttribute('content')).toBe('#181b20');

    setTheme('light');
    expect(isDark.value).toBe(false);
    expect(vuetifyThemeName.value).toBe('hsLight');
    expect(storage.get('theme')).toBe('light');
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
    expect(metaEl.getAttribute('content')).toBe('#ffffff');
  });
});
