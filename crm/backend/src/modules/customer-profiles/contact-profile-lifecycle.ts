import { Prisma } from '@prisma/client';
import type { TxClient } from '../../shared/database/prisma-client.js';

export class ContactHasCardProfileError extends Error {
  constructor() {
    super('Khách hàng đã có hồ sơ mở thẻ. Hãy giữ SĐT chính và chọn khách này làm bản chính nếu cần gộp.');
  }
}

/** Lock in a common order for merge, removal and profile attachment. */
export async function lockProfileContacts(tx: TxClient, orgId: string, ids: string[]) {
  if (!ids.length) return;
  await tx.$queryRaw(Prisma.sql`
    SELECT id FROM contacts WHERE org_id = ${orgId} AND id IN (${Prisma.join(ids)})
    ORDER BY id FOR NO KEY UPDATE
  `);
}

export async function assertContactsHaveNoCardProfile(tx: TxClient, orgId: string, ids: string[]) {
  if (ids.length && await tx.customerCardProfile.findFirst({
    where: { orgId, contactId: { in: ids } }, select: { id: true },
  })) {
    throw new ContactHasCardProfileError();
  }
}
