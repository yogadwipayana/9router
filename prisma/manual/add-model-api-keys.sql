-- modelApiKeys / modelKeyUsageHistory: standalone API keys locked to an allow
-- list of models/combos, limited by TOTAL TOKENS (input incl. cache + output)
-- and by a lifetime that starts on first use.
-- Applied manually because the Prisma migrate history is broken — run:
--   npx prisma db execute --file prisma/manual/add-model-api-keys.sql
--   npx prisma generate
-- (schema/datasource are picked up from prisma.config.mjs)
-- Idempotent and additive: safe to re-run; touches no existing table.

CREATE TABLE IF NOT EXISTS "modelApiKeys" (
  "id"              TEXT PRIMARY KEY,
  "key"             TEXT NOT NULL,
  "name"            TEXT,
  "tokenLimit"      BIGINT NOT NULL,
  "tokensUsed"      BIGINT NOT NULL DEFAULT 0,
  "requestCount"    INTEGER NOT NULL DEFAULT 0,
  "allowModels"     TEXT NOT NULL,
  "durationSeconds" INTEGER NOT NULL,
  "firstUsedAt"     TEXT,
  "expiresAt"       TEXT,
  "isActive"        INTEGER DEFAULT 1,
  "note"            TEXT,
  "createdAt"       TEXT NOT NULL,
  "updatedAt"       TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS "modelApiKeys_key_key" ON "modelApiKeys" ("key");
CREATE INDEX IF NOT EXISTS "idx_mak_key" ON "modelApiKeys" ("key");

CREATE TABLE IF NOT EXISTS "modelKeyUsageHistory" (
  "id"               SERIAL PRIMARY KEY,
  "modelKeyId"       TEXT NOT NULL,
  "timestamp"        TEXT NOT NULL,
  "provider"         TEXT,
  "model"            TEXT,
  "endpoint"         TEXT,
  "promptTokens"     INTEGER DEFAULT 0,
  "completionTokens" INTEGER DEFAULT 0,
  "totalTokens"      BIGINT DEFAULT 0,
  "cost"             DOUBLE PRECISION DEFAULT 0,
  "status"           TEXT,
  "tokens"           TEXT
);

CREATE INDEX IF NOT EXISTS "idx_mkuh_key" ON "modelKeyUsageHistory" ("modelKeyId");
CREATE INDEX IF NOT EXISTS "idx_mkuh_ts" ON "modelKeyUsageHistory" ("timestamp");

-- These hold API keys. Supabase exposes public-schema tables to the anon role
-- through PostgREST unless RLS is on; enabling RLS with no policy denies that
-- path while the app (table owner via DATABASE_URL) is unaffected.
ALTER TABLE "modelApiKeys" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "modelKeyUsageHistory" ENABLE ROW LEVEL SECURITY;
