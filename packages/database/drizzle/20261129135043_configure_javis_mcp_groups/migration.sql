CREATE TYPE "javisMcpGroup" AS ENUM('read', 'crm', 'settings', 'send');--> statement-breakpoint
ALTER TABLE "AIAgent" ADD COLUMN "javisMcpGroups" "javisMcpGroup"[];