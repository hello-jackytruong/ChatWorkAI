import { and, db, eq, sql } from "../../client"
import {
  integrationZaloAccountModel as account,
  type ZaloAccountGroupContactScan,
} from "../../schema"
import { workspaceRepository } from "../workspace"

type Scope = { workspaceId: string; accountId: string }

const where = (input: Scope) =>
  and(
    eq(account.workspaceId, input.workspaceId),
    eq(account.id, input.accountId),
  )

export const zaloAccountGroupContactScanRepository = {
  async read(input: Scope) {
    const [row] = await db
      .select({ operations: account.operations })
      .from(account)
      .where(where(input))
      .limit(1)
    return row?.operations?.groupContactScan
  },

  async update(
    input: Scope,
    advance: (
      state: ZaloAccountGroupContactScan | undefined,
    ) => ZaloAccountGroupContactScan | undefined,
  ) {
    return await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '2s'`)
      await tx.execute(sql`SET LOCAL statement_timeout = '10s'`)
      if (!(await workspaceRepository.lockWorkspaceForChildWrite(input, tx))) {
        return
      }
      const [row] = await tx
        .select({ operations: account.operations })
        .from(account)
        .where(where(input))
        .limit(1)
        .for("update")
      if (!row) {
        return
      }
      const next = advance(row.operations?.groupContactScan)
      if (next) {
        await tx
          .update(account)
          .set({
            operations: sql`jsonb_set(coalesce(${account.operations}, '{}'::jsonb), '{groupContactScan}', ${JSON.stringify(next)}::jsonb)`,
          })
          .where(where(input))
      }
      return next
    })
  },
}
