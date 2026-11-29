ALTER TABLE "AIAgent" ADD COLUMN "introduction" varchar(1000);--> statement-breakpoint
ALTER TABLE "AIAgent" ADD COLUMN "javisCanSend" boolean DEFAULT false NOT NULL;