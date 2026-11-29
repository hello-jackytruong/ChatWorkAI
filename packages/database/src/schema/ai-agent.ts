import { sql } from "drizzle-orm"
import {
  boolean,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  varchar,
} from "drizzle-orm/pg-core"
import { javisMcpGroupNames } from "../partials/ai"
import { bigintAsString, sharedColumns } from "../partials/shared"
import { workspaceModel } from "./workspace"

export const javisMcpGroupEnum = pgEnum("javisMcpGroup", javisMcpGroupNames)

export const aiAgentModel = pgTable(
  "AIAgent",
  {
    ...sharedColumns,
    workspaceId: bigintAsString()
      .notNull()
      .references(() => workspaceModel.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    name: text().notNull(),
    prompt: text(),
    introduction: varchar({ length: 1000 }),
    javisMcpGroups: javisMcpGroupEnum().array(),
    javisCanSend: boolean().notNull().default(false),
    actionPrompt: text(),
    actionRules: jsonb().array().notNull().default(sql`ARRAY[]::jsonb[]`),
    messages: jsonb().array().notNull().default(sql`[]`),
    isDefault: boolean().default(false).notNull(),
    isRichResponse: boolean().default(false).notNull(),
    tools: text().array().notNull().default(sql`[]`),
    webSearchAuthorizedDomains: text().array().notNull().default(sql`[]`),
    models: jsonb().array().notNull().default(sql`[]`),
    temperature: doublePrecision().notNull(),
    maxOutputTokens: integer().notNull(),
  },
  (table) => [index("AIAgent_workspaceId_idx").on(table.workspaceId)],
)
