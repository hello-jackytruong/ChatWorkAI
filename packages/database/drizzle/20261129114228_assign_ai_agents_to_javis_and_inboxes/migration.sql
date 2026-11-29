ALTER TABLE "Inbox" ADD COLUMN "autoReplyAgentId" bigint;--> statement-breakpoint
ALTER TABLE "Workspace" ADD COLUMN "javisAgentId" bigint;--> statement-breakpoint
CREATE INDEX "Inbox_autoReplyAgentId_idx" ON "Inbox" ("autoReplyAgentId");--> statement-breakpoint
CREATE INDEX "Workspace_javisAgentId_idx" ON "Workspace" ("javisAgentId");--> statement-breakpoint
ALTER TABLE "Inbox" ADD CONSTRAINT "Inbox_autoReplyAgentId_AIAgent_id_fkey" FOREIGN KEY ("autoReplyAgentId") REFERENCES "AIAgent"("id") ON DELETE SET NULL ON UPDATE CASCADE;--> statement-breakpoint
ALTER TABLE "Workspace" ADD CONSTRAINT "Workspace_javisAgentId_AIAgent_id_fkey" FOREIGN KEY ("javisAgentId") REFERENCES "AIAgent"("id") ON DELETE SET NULL ON UPDATE CASCADE;