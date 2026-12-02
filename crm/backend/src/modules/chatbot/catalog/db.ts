import { Prisma } from '@prisma/client';
import type { Db } from '../store.js';
import { tenantTransaction } from '../../../shared/database/prisma-client.js';

export const sql = Prisma.sql;
export type Tx = Parameters<Parameters<typeof tenantTransaction>[0]>[0];
export function rows<T>(q: Prisma.Sql, tx?: Pick<Db, '$queryRaw'>): Promise<T[]> {
  return tx ? tx.$queryRaw<T[]>(q) : tenantTransaction((t) => t.$queryRaw<T[]>(q));
}
export class CatalogError extends Error {
  constructor(
    public statusCode: number,
    message: string,
  ) {
    super(message);
  }
}
export function check(condition: unknown, message: string, status = 422): asserts condition {
  if (!condition) throw new CatalogError(status, message);
}
export function found<T>(value: T | undefined | null): T {
  check(value, 'Không tìm thấy hoặc không có quyền xem.', 404);
  return value;
}
export function field(value: unknown, max: number, required = false) {
  check(value == null || typeof value === 'string', 'Trường văn bản không hợp lệ.');
  const s = (value ?? '').trim();
  check(
    s.length <= max && !s.includes('\0') && (!required || s.length > 0),
    'Nội dung thiếu hoặc vượt giới hạn.',
  );
  return s;
}
export function revision(value: unknown, actual: number) {
  check(Number.isInteger(value), 'Thiếu expectedRevision.');
  check(value === actual, 'Dữ liệu đã được cập nhật. Hãy tải lại phiên bản mới.', 409);
}
export function stringList(value: unknown, max: number): string[] {
  check(Array.isArray(value) && value.length <= max, 'Danh sách không hợp lệ.');
  return [...new Set(value.map((v) => field(v, 160, true)))];
}
export function page(params: Record<string, unknown> = {}) {
  const limit = Number(params.limit ?? 50),
    offset = Number(params.offset ?? 0);
  check(
    Number.isInteger(limit) && limit > 0 && limit <= 100 && Number.isSafeInteger(offset) && offset >= 0,
    'Phân trang không hợp lệ.',
  );
  return sql`LIMIT ${limit} OFFSET ${offset}`;
}
