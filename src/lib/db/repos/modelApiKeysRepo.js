import { v4 as uuidv4 } from "uuid";
import { getPrisma, usePostgresOperationalData } from "../../prisma.js";
import {
  deriveModelKeyStatus,
  modelKeyTotalTokens,
  parseModelKeyAllow,
} from "@/shared/utils/modelKey.js";

// Model keys: standalone /v1 keys that may call ONLY the models/combos in their
// allow list, limited by total tokens (input incl. cache + output) and by a
// lifetime that starts on first use. Postgres-only (like temp keys and
// vouchers) — every entry point no-ops on SQLite.
//
// The allow list is enforced by src/sse/services/keyAccess.js (the same gate as
// restricted dashboard keys); this repo only authenticates the key and meters it.

const MAP_TTL_MS = 30 * 1000;
if (!global._modelApiKeyIdMapCache) global._modelApiKeyIdMapCache = { map: {}, ts: 0 };
const idMapCache = global._modelApiKeyIdMapCache;

function assertPostgres() {
  if (!usePostgresOperationalData()) {
    throw new Error("Model keys require a PostgreSQL database (set DATABASE_URL)");
  }
}

// Prisma returns BIGINT columns as bigint; every limit is capped far below
// Number.MAX_SAFE_INTEGER (see MODEL_KEY_MAX_TOKEN_LIMIT), so Number() is exact.
const num = (v) => Number(v ?? 0);

function toModelKey(row) {
  if (!row) return null;
  const key = {
    id: row.id,
    key: row.key,
    name: row.name || null,
    tokenLimit: num(row.tokenLimit),
    tokensUsed: num(row.tokensUsed),
    requestCount: num(row.requestCount),
    allowModels: parseModelKeyAllow(row.allowModels),
    durationSeconds: num(row.durationSeconds),
    firstUsedAt: row.firstUsedAt || null,
    expiresAt: row.expiresAt || null,
    isActive: row.isActive === 1 || row.isActive === true,
    note: row.note || null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
  key.status = deriveModelKeyStatus(key);
  return key;
}

export function invalidateModelApiKeyCache() {
  idMapCache.ts = 0;
}

export async function getModelApiKeys() {
  assertPostgres();
  const rows = await getPrisma().modelApiKey.findMany({ orderBy: { createdAt: "desc" } });
  return rows.map(toModelKey);
}

/**
 * @param {{ name?: string|null, tokenLimit: number, durationSeconds: number,
 *           allowModels: string[], note?: string|null }} input
 *   Already validated by validateModelKeyInput().
 */
export async function createModelApiKey({ name, tokenLimit, durationSeconds, allowModels, note } = {}) {
  assertPostgres();
  const { getConsistentMachineId } = await import("@/shared/utils/machineId");
  const { generateApiKeyWithMachine } = await import("@/shared/utils/apiKey");
  const machineId = await getConsistentMachineId();
  const now = new Date().toISOString();

  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const generated = generateApiKeyWithMachine(machineId);
      const row = await getPrisma().modelApiKey.create({
        data: {
          id: uuidv4(),
          key: generated.key,
          name: name || null,
          tokenLimit,
          tokensUsed: 0,
          requestCount: 0,
          allowModels: JSON.stringify(allowModels),
          durationSeconds,
          firstUsedAt: null,
          expiresAt: null,
          isActive: 1,
          note: note || null,
          createdAt: now,
          updatedAt: now,
        },
      });
      // A brand-new key's very first request must already be metered.
      invalidateModelApiKeyCache();
      return toModelKey(row);
    } catch (err) {
      // P2002 = unique constraint violation (key collision) → retry
      if (err?.code === "P2002" && attempt < 4) continue;
      throw err;
    }
  }
}

export async function deleteModelApiKeys(ids) {
  assertPostgres();
  const list = Array.isArray(ids) ? ids.filter((id) => typeof id === "string" && id) : [];
  if (list.length === 0) return 0;
  const res = await getPrisma().modelApiKey.deleteMany({ where: { id: { in: list } } });
  if (res.count > 0) invalidateModelApiKeyCache();
  return res.count;
}

export async function deleteModelApiKey(id) {
  return (await deleteModelApiKeys([id])) > 0;
}

/**
 * The presented key's model-key record, for the access gate. Returns null when
 * it is not a model key, or when model keys cannot exist (SQLite mode, or the
 * table has not been created yet — Prisma P2021). Any OTHER error is thrown so
 * the gate can fail closed instead of treating the key as unrestricted.
 */
export async function getModelApiKeyByKey(key) {
  if (!key || !usePostgresOperationalData()) return null;
  // Client generated before this model existed (`prisma generate` not re-run):
  // no model key can exist or authenticate through it, so this is not one.
  const delegate = getPrisma().modelApiKey;
  if (!delegate) return null;
  try {
    return toModelKey(await delegate.findUnique({ where: { key } }));
  } catch (err) {
    if (err?.code === "P2021") return null;
    throw err;
  }
}

/**
 * Authorization gate for a model key. Called from getApiKeyAccessState when the
 * key is neither a normal nor a temp key. Starts the lifetime clock on the first
 * valid use. Returns null when the key isn't a model key (so the caller keeps
 * its not_found behaviour).
 */
export async function getModelApiKeyAccessState(key) {
  if (!usePostgresOperationalData()) return null;
  const prisma = getPrisma();

  // Fail-safe: tables/generated model not applied yet → "not a model key", so
  // the auth path keeps its normal not_found handling instead of throwing.
  let row;
  try {
    row = await prisma.modelApiKey.findUnique({ where: { key } });
  } catch {
    return null;
  }
  if (!row) return null;

  const modelKey = toModelKey(row);
  const marker = { id: modelKey.id, key: modelKey.key, name: modelKey.name, isModelKey: true, modelKeyId: modelKey.id };

  if (!modelKey.isActive) {
    return { valid: false, reason: "model_key_disabled", apiKey: marker, modelKey };
  }
  if (modelKey.tokensUsed >= modelKey.tokenLimit) {
    return { valid: false, reason: "model_key_exhausted", apiKey: marker, modelKey };
  }

  // Lifetime clock starts on first use. Claim it atomically (guard on
  // firstUsedAt IS NULL) so concurrent first requests don't double-start it.
  let expiresAt = modelKey.expiresAt;
  if (!modelKey.firstUsedAt) {
    const now = new Date();
    const nowIso = now.toISOString();
    const computedExpiry = new Date(now.getTime() + modelKey.durationSeconds * 1000).toISOString();
    const claim = await prisma.modelApiKey.updateMany({
      where: { id: modelKey.id, firstUsedAt: null },
      data: { firstUsedAt: nowIso, expiresAt: computedExpiry, updatedAt: nowIso },
    });
    if (claim.count === 1) {
      expiresAt = computedExpiry;
      modelKey.firstUsedAt = nowIso;
      modelKey.expiresAt = computedExpiry;
    } else {
      // Lost the race — re-read the winner's expiry.
      const fresh = await prisma.modelApiKey.findUnique({ where: { id: modelKey.id } });
      expiresAt = fresh?.expiresAt || computedExpiry;
      modelKey.expiresAt = expiresAt;
    }
  }

  if (expiresAt && Date.now() >= new Date(expiresAt).getTime()) {
    return { valid: false, reason: "model_key_expired", apiKey: marker, modelKey };
  }

  return { valid: true, apiKey: marker, owner: null, modelKey };
}

async function getModelKeyIdMapCached() {
  if (Date.now() - idMapCache.ts < MAP_TTL_MS) return idMapCache.map;
  let rows;
  try {
    const delegate = getPrisma().modelApiKey;
    rows = delegate ? await delegate.findMany({ select: { id: true, key: true } }) : [];
  } catch (err) {
    // Table not created yet → no model keys to meter (don't log on every request).
    if (err?.code !== "P2021") throw err;
    rows = [];
  }
  const map = {};
  for (const r of rows) if (r.key) map[r.key] = r.id;
  idMapCache.map = map;
  idMapCache.ts = Date.now();
  return map;
}

/**
 * Meter one usage entry against the model key that made it, if any: add its
 * total tokens to tokensUsed (atomically) and append a history row.
 * Best-effort — saveRequestUsage calls this inside a try/catch.
 */
export async function recordModelKeyUsage(entry) {
  if (!usePostgresOperationalData() || !entry?.apiKey) return;
  const modelKeyId = (await getModelKeyIdMapCached())[entry.apiKey];
  if (!modelKeyId) return;

  const prisma = getPrisma();
  const tokens = entry.tokens || {};
  const totalTokens = modelKeyTotalTokens(tokens);
  const timestamp = entry.timestamp || new Date().toISOString();

  await prisma.$executeRaw`
    UPDATE "modelApiKeys"
    SET "tokensUsed" = "tokensUsed" + CAST(${totalTokens} AS BIGINT),
        "requestCount" = "requestCount" + 1,
        "updatedAt" = ${timestamp}
    WHERE "id" = ${modelKeyId}
  `;

  await prisma.modelKeyUsageHistory.create({
    data: {
      modelKeyId,
      timestamp,
      provider: entry.provider || null,
      model: entry.model || null,
      endpoint: entry.endpoint || null,
      promptTokens: Math.round(Number(tokens.prompt_tokens ?? tokens.input_tokens ?? 0)) || 0,
      completionTokens: Math.round(Number(tokens.completion_tokens ?? tokens.output_tokens ?? 0)) || 0,
      totalTokens,
      cost: Number(entry.cost || 0),
      status: entry.status || "ok",
      tokens: JSON.stringify(tokens),
    },
  });
}
