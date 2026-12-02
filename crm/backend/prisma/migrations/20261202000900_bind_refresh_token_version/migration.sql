-- Older refresh tokens were never issued against an account version.
-- Version zero is safe to retain only for accounts without a password reset.
ALTER TABLE "refresh_tokens" ADD COLUMN "token_version" INTEGER NOT NULL DEFAULT 0;
