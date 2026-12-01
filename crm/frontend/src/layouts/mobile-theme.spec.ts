import { expect, it } from 'vitest';
import { mobileTheme } from './mobile-theme';

it('uses hsLight by default and switches consistently to hsDark across screens', () => {
  expect(mobileTheme(null, true)).toBe('hsLight');
  expect(mobileTheme('hsLight', true)).toBe('hsLight');
  expect(mobileTheme('light', true)).toBe('hsLight');
  expect(mobileTheme('dark', true)).toBe('hsDark');
  expect(mobileTheme('hsDark', true)).toBe('hsDark');
  expect(mobileTheme(null, false)).toBe('hsLight');
  expect(mobileTheme('dark', false)).toBe('hsDark');
});
