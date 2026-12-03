/**
 * Prisma client singleton.
 * Prisma 7 requires an adapter for database connection.
 * Reuses the same client instance across hot-reloads in development.
 *
 * Extension: Contact write paths AUTO-derive `phoneNormalized` từ `phone` qua
 * normalizePhone() — đảm bảo mọi nguồn (CRM UI, import CSV, Zalo sync, automation,
 * webhook ...) đều có canonical phone, dedup chính xác cross-format. KHÔNG cần
 * 16 call sites tự nhớ set phoneNormalized.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { Prisma, PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { normalizePhone } from '../utils/phone.js';
import { checkTenantGuard } from '../tenant/tenant-guard.js';
import { getTenantContext, requireTenantContext, type TenantContext } from '../tenant/tenant-context.js';
import { config } from '../../config/index.js';

// $extends() returns a structurally-different type — alias to host extended client.
type DatabaseClients = ReturnType<typeof createPrismaClients>;
const globalForPrisma = globalThis as unknown as { zcrmDatabaseClients?: DatabaseClients };
const prismaNullValues = new Set<unknown>([Prisma.JsonNull, Prisma.DbNull, Prisma.AnyNull]);

function deriveContactPhoneNormalized<T extends Record<string, unknown>>(data: T): T {
  if (!data || typeof data !== 'object') return data;
  // Chỉ động chạm khi caller pass `phone` (kể cả null để clear). Không pass phone
  // → giữ phoneNormalized hiện tại (no-op).
  if (data.phone === undefined) return data;
  const phoneVal = data.phone as string | null | undefined;
  return { ...data, phoneNormalized: normalizePhone(phoneVal) };
}

/**
 * Lọc NULL byte (\u0000) khỏi mọi chuỗi trong write payload.
 * 2026-06-09: khách Zalo gửi tin chứa 0x00 → Postgres ném "invalid byte sequence
 * for encoding UTF8: 0x00" → tin MẤT khỏi CRM. Postgres TEXT không lưu được 0x00.
 * Áp ở tầng client (mọi model, mọi write) để không sót call site nào.
 * Đệ quy qua object/array; giữ nguyên Date/Buffer (chỉ chạm string thuần).
 */
function stripNullBytes<T>(value: T, depth = 0): T {
  if (depth > 8) return value; // chặn đệ quy sâu bất thường
  if (typeof value === 'string') {
    return (value.includes('\u0000') ? value.replace(/\u0000/g, '') : value) as T;
  }
  if (!value || typeof value !== 'object') return value;
  if (value instanceof Date || prismaNullValues.has(value)) return value;
  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(value)) return value;
  if (Array.isArray(value)) {
    return value.map((v) => stripNullBytes(v, depth + 1)) as unknown as T;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = stripNullBytes(v, depth + 1);
  }
  return out as T;
}

function createPrismaClients() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('DATABASE_URL environment variable is not set');
  }

  const adapter = new PrismaPg({ connectionString });

  const base = new PrismaClient({
    adapter,
    log:
      process.env.NODE_ENV === 'development'
        ? ['query', 'error', 'warn']
        : ['error'],
  });

  const transactions = base.$extends({
    // Lưới chặn NULL byte cho MỌI model + MỌI thao tác ghi. Chạy trước extension khác.
    name: 'strip-null-bytes',
    query: {
      $allModels: {
        async $allOperations({ args, query }) {
          const a = args as Record<string, unknown>;
          if (a && typeof a === 'object') {
            if ('data' in a) a.data = stripNullBytes(a.data);
            if ('create' in a) a.create = stripNullBytes(a.create);
            if ('update' in a) a.update = stripNullBytes(a.update);
          }
          return query(args);
        },
      },
    },
  }).$extends({
    name: 'contact-phone-normalize',
    query: {
      contact: {
        async create({ args, query }) {
          args.data = deriveContactPhoneNormalized(args.data as Record<string, unknown>) as typeof args.data;
          return query(args);
        },
        async update({ args, query }) {
          args.data = deriveContactPhoneNormalized(args.data as Record<string, unknown>) as typeof args.data;
          return query(args);
        },
        async updateMany({ args, query }) {
          args.data = deriveContactPhoneNormalized(args.data as Record<string, unknown>) as typeof args.data;
          return query(args);
        },
        async upsert({ args, query }) {
          args.create = deriveContactPhoneNormalized(args.create as Record<string, unknown>) as typeof args.create;
          args.update = deriveContactPhoneNormalized(args.update as Record<string, unknown>) as typeof args.update;
          return query(args);
        },
      },
    },
  }).$extends({
    // Phase 1a tenant-guard 2026-06-07 — defense-in-depth tầng app.
    // Mặc định OFF (config.tenantGuardMode) → no-op, zero risk khi deploy.
    // Biên giới CHÍNH là Postgres RLS (migration riêng).
    name: 'tenant-guard',
    query: {
      async $allOperations({ model, operation, args, query }) {
        checkTenantGuard(model, operation);
        assertTransactionScope(getTenantContext());
        return query(args);
      },
    },
  });

  const application = transactions.$extends({
    name: 'tenant-binding',
    query: {
      async $allOperations({ args, query }): Promise<unknown> {
        if (!config.rlsSetConfig) return query(args);
        const context = getTenantContext();
        if (!context) return query(args);

        // Keep the settings and operation on the same checked-out connection.
        const [, result] = await base.$transaction([bindTenant(base, context), query(args)]);
        return result;
      },
    },
  });

  return { application, transactions, health: () => base.$queryRaw`SELECT 1` };
}

function bindTenant(db: Pick<PrismaClient, '$executeRaw'>, context: TenantContext) {
  const system = context.bypassTenantGuard === true;
  return db.$executeRaw`
    SELECT set_config('app.current_org', ${system ? '' : context.orgId}, true),
           set_config('app.bypass_rls', ${system ? 'on' : 'off'}, true)
  `;
}

const clients = globalForPrisma.zcrmDatabaseClients ?? createPrismaClients();
if (process.env.NODE_ENV !== 'production') globalForPrisma.zcrmDatabaseClients = clients;
export const prisma = clients.application;

/** Fixed non-tenant database readiness probe. */
export const checkDatabaseConnection = clients.health;

// Use the client whose operations already run on the interactive transaction connection.
type InteractiveTxFn = Extract<Parameters<typeof prisma.$transaction>[0], (...a: never[]) => unknown>;
export type TxClient = Parameters<InteractiveTxFn>[0];

const activeTransactions = new AsyncLocalStorage<{ tx: TxClient; context: TenantContext | undefined; active: boolean }>();

function assertTransactionScope(context: TenantContext | undefined) {
  const existing = activeTransactions.getStore();
  if (!existing?.active) return;
  if (context?.orgId !== existing.context?.orgId || context?.bypassTenantGuard !== existing.context?.bypassTenantGuard) {
    throw new Error('[tenant] Cannot change tenant context inside a transaction');
  }
  return existing;
}

/** Run a scoped interactive transaction. Nested helpers share the outer connection and scope. */
export async function tenantTransaction<T>(
  fn: (tx: TxClient) => Promise<T>,
  opts?: { maxWait?: number; timeout?: number; isolationLevel?: unknown },
): Promise<T> {
  const context = config.tenantGuardMode === 'enforce' ? requireTenantContext() : getTenantContext();
  const existing = assertTransactionScope(context);
  if (existing) {
    if (opts) throw new Error('[tenant] Nested transaction options belong on the outer transaction');
    return fn(existing.tx);
  }

  return (clients.transactions.$transaction as any)(async (tx: TxClient) => {
    if (config.rlsSetConfig && context) await bindTenant(tx, context);
    const transaction = { tx, context, active: true };
    try {
      return await activeTransactions.run(transaction, () => fn(tx));
    } finally {
      transaction.active = false;
    }
  }, opts);
}

// (XÓA 2026-06-12) AutomationTask monkey-patch stub — model đã DROP (migration
// 20260601182155_marketing_bullmq_rebuild), runtime giờ là BullMQ. Mọi caller
// `prisma.automationTask.*` đã được dọn sạch (grep-gate = 0). Giữ patch nữa chỉ
// che lỗi: nếu code mới lỡ gọi prisma.automationTask, giờ nó sẽ undefined → crash
// rõ ràng lúc dev thay vì nuốt im (đúng ý: để lỗi tự lộ).
