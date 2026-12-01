import { normalizeThemePreference, resolveDarkMode, type VuetifyThemeName } from '@/composables/use-app-theme';

// Unified theme resolution across pilot and non-pilot mobile screens.
export function mobileTheme(preference: string | null, _pilot = true): VuetifyThemeName {
  const pref = normalizeThemePreference(preference);
  return resolveDarkMode(pref) ? 'hsDark' : 'hsLight';
}
