import { existsSync } from 'node:fs';
import { configDefaults, defineConfig } from 'vitest/config';

// Collect extension suites when their source bundle is installed. Import errors
// in installed bundles still fail normally.
const extensionSuites = [
  {
    label: 'Automation',
    directories: ['src/_ee/automation', 'src/modules/automation'],
    suites: [
      'alias-template', 'block-logger', 'block-reason-catalog', 'block-types', 'care-notify-privacy',
      'care-session-service', 'engine-gates', 'lead-notify', 'materialize-from-event', 'quota-kind-separation',
      'reconcile-stuck-steps', 'regression-m51-4-dup-status', 'regression-m52-reply-pause',
      'regression-m57-reaction', 'render-template-vars', 'sequence-jobid-multistream',
      'sequence-schedule-calculator', 'sequence-step-worker-block', 'sequence-types', 'trigger-types',
      'worker-token-passthrough',
    ],
  },
  {
    label: 'Lead Pool',
    directories: ['src/modules/lead-pool'],
    suites: ['lead-pool-submit-note'],
  },
  {
    label: 'Facebook Lead Ads',
    directories: ['src/modules/integrations/facebook-leadads'],
    suites: ['security/facebook-webhook-hmac'],
  },
  {
    label: 'Facebook provider',
    directories: ['src/modules/integrations/providers/facebook'],
    suites: [
      'unit/facebook-form-discovery', 'unit/facebook-token-refresh-cron', 'unit/facebook-webhook',
      'unit/lead-field-mapper', 'unit/round-robin-assigner',
    ],
  },
  {
    label: 'Zalo Ads',
    directories: ['src/_ee/zalo-ads'],
    suites: ['unit/zalo-field-mapper'],
  },
];

const unavailable = extensionSuites.filter(({ directories }) =>
  !directories.some(directory => existsSync(new URL(directory, import.meta.url))),
);
const unavailableSuites = unavailable.flatMap(({ suites }) => suites.map(suite => `tests/${suite}.test.ts`));
if (unavailableSuites.length) {
  console.info(`[vitest] ${unavailableSuites.length} extension suites unavailable: ${unavailable.map(({ label }) => label).join(', ')}`);
}

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    exclude: [...configDefaults.exclude, ...unavailableSuites],
    // 2026-06-11 — DATABASE_URL giả để test UNIT (hàm thuần) import được prisma-client
    // mà không cần DB thật (prisma init lazy, không connect). Test cần DB thật override
    // qua env runtime. Đảm bảo privacy-redact-regression chạy ở mọi máy/CI.
    env: {
      DATABASE_URL:
        process.env.DATABASE_URL ?? 'postgresql://test:test@localhost:5432/test',
    },
    coverage: {
      provider: 'v8',
      include: ['src/modules/**/*.ts', 'src/shared/**/*.ts'],
    },
  },
});
