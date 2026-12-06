// Model keys: standalone /v1 keys locked to a model/combo allow list and limited
// by total tokens. Covers the pure helpers, the repo's auth gate + metering over
// a mocked Prisma, and the access gate (src/sse/services/keyAccess.js) treating
// a model key as always-restricted and failing closed on lookup errors.
import { describe, it, expect, vi, beforeEach } from "vitest";

const fx = vi.hoisted(() => ({
  combos: [{ id: "c1", name: "Main", models: ["openai/model-a", "openai/model-b"] }],
  keys: {},
  modelKeys: {},
  modelLookupError: null,
  rows: new Map(),
}));

const prisma = vi.hoisted(() => ({}));

vi.mock("@/lib/localDb", () => ({
  getModelAliases: async () => ({}),
  getComboByName: async (name) => fx.combos.find((c) => c.name === name) || null,
  getProviderNodes: async () => [],
}));
vi.mock("@/lib/db/repos/combosRepo.js", () => ({ getCombos: async () => fx.combos }));
vi.mock("@/lib/db/repos/apiKeysRepo.js", () => ({ getApiKeyByKey: async (k) => fx.keys[k] || null }));
vi.mock("@/sse/utils/logger.js", () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() }));
vi.mock("../../src/lib/prisma.js", () => ({
  getPrisma: () => prisma,
  usePostgresOperationalData: () => true,
  hasPrismaDatabaseUrl: () => true,
}));

const helpers = await import("../../src/shared/utils/modelKey.js");
const repo = await import("../../src/lib/db/repos/modelApiKeysRepo.js");
const { formatApiKeyAccessError, getApiKeyAccessStatus } = await import("../../src/shared/utils/apiKeyAccess.js");

// Prisma returns BIGINT columns as bigint — rows mirror that.
function row(id, over = {}) {
  const r = {
    id,
    key: `sk-mk-${id}`,
    name: `mk ${id}`,
    tokenLimit: 1000n,
    tokensUsed: 0n,
    requestCount: 0,
    allowModels: JSON.stringify(["openai/model-a"]),
    durationSeconds: 3600,
    firstUsedAt: null,
    expiresAt: null,
    isActive: 1,
    note: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...over,
  };
  fx.rows.set(id, r);
  return r;
}

beforeEach(() => {
  fx.rows = new Map();
  fx.keys = {};
  fx.modelKeys = {};
  fx.modelLookupError = null;
  repo.invalidateModelApiKeyCache();
  Object.assign(prisma, {
    modelApiKey: {
      findUnique: vi.fn(async ({ where }) => {
        if (where.id) return fx.rows.get(where.id) || null;
        return [...fx.rows.values()].find((r) => r.key === where.key) || null;
      }),
      findMany: vi.fn(async () => [...fx.rows.values()].map((r) => ({ id: r.id, key: r.key }))),
      updateMany: vi.fn(async ({ where, data }) => {
        const r = fx.rows.get(where.id);
        if (!r || (where.firstUsedAt === null && r.firstUsedAt !== null)) return { count: 0 };
        Object.assign(r, data);
        return { count: 1 };
      }),
    },
    modelKeyUsageHistory: { create: vi.fn(async () => ({})) },
    // Tagged template: (strings, totalTokens, timestamp, id)
    $executeRaw: vi.fn(async (_strings, tokens, _ts, id) => {
      const r = fx.rows.get(id);
      if (!r) return 0;
      r.tokensUsed += BigInt(tokens);
      r.requestCount += 1;
      return 1;
    }),
  });
});

describe("modelKeyTotalTokens: input incl. cache + output", () => {
  it("canonical usage (prompt already cache-inclusive) is not double-counted", () => {
    expect(helpers.modelKeyTotalTokens({
      prompt_tokens: 1000, cached_tokens: 800, cache_creation_input_tokens: 100, completion_tokens: 50,
    })).toBe(1050);
  });

  it("raw Claude usage folds cache read + write into input", () => {
    expect(helpers.modelKeyTotalTokens({
      input_tokens: 100, cache_read_input_tokens: 800, cache_creation_input_tokens: 100, output_tokens: 50,
    })).toBe(1050);
  });

  it("falls back to total_tokens and ignores junk", () => {
    expect(helpers.modelKeyTotalTokens({ total_tokens: 42 })).toBe(42);
    expect(helpers.modelKeyTotalTokens({ prompt_tokens: -5, completion_tokens: "x" })).toBe(0);
    expect(helpers.modelKeyTotalTokens(null)).toBe(0);
    expect(helpers.modelKeyTotalTokens([1, 2])).toBe(0);
  });
});

describe("validateModelKeyInput", () => {
  const base = { tokenLimit: 1_000_000, durationSeconds: 3600, allowModels: ["openai/model-a"] };

  it("accepts a valid body and de-duplicates the allow list", () => {
    const r = helpers.validateModelKeyInput({ ...base, allowModels: ["Main", " main ", "openai/model-a"], name: "  x  " });
    expect(r.ok).toBe(true);
    expect(r.value).toMatchObject({ tokenLimit: 1_000_000, durationSeconds: 3600, count: 1, name: "x", note: null });
    expect(r.value.allowModels).toEqual(["Main", "openai/model-a"]);
  });

  it("requires at least one model — a model key is never unrestricted", () => {
    expect(helpers.validateModelKeyInput({ ...base, allowModels: [] }).ok).toBe(false);
    expect(helpers.validateModelKeyInput({ ...base, allowModels: ["  "] }).ok).toBe(false);
    expect(helpers.validateModelKeyInput({ ...base, allowModels: undefined }).ok).toBe(false);
    expect(helpers.validateModelKeyInput({ ...base, allowModels: [1] }).ok).toBe(false);
  });

  it("collapses an 'all models' list to the single wildcard", () => {
    const r = helpers.validateModelKeyInput({ ...base, allowModels: ["openai/model-a", " * ", "Main"] });
    expect(r.ok).toBe(true);
    expect(r.value.allowModels).toEqual([helpers.MODEL_KEY_ALLOW_ALL]);
    expect(helpers.isModelKeyAllowAll(r.value.allowModels)).toBe(true);
    expect(helpers.isModelKeyAllowAll(["openai/model-a"])).toBe(false);
    expect(helpers.isModelKeyAllowAll(null)).toBe(false);
  });

  it("rejects bad limits, durations and quantities", () => {
    for (const tokenLimit of [0, -1, 1.5, "abc", helpers.MODEL_KEY_MAX_TOKEN_LIMIT + 1]) {
      expect(helpers.validateModelKeyInput({ ...base, tokenLimit }).ok).toBe(false);
    }
    for (const durationSeconds of [0, 2.5, null]) {
      expect(helpers.validateModelKeyInput({ ...base, durationSeconds }).ok).toBe(false);
    }
    for (const count of [0, 101, 1.5]) {
      expect(helpers.validateModelKeyInput({ ...base, count }).ok).toBe(false);
    }
    expect(helpers.validateModelKeyInput(null).ok).toBe(false);
    expect(helpers.validateModelKeyInput({ ...base, name: 5 }).ok).toBe(false);
  });
});

describe("parseModelKeyAllow fails closed", () => {
  it("corrupt or missing column → empty list (can call nothing)", () => {
    expect(helpers.parseModelKeyAllow("{not json")).toEqual([]);
    expect(helpers.parseModelKeyAllow(null)).toEqual([]);
    expect(helpers.parseModelKeyAllow('{"a":1}')).toEqual([]);
    expect(helpers.parseModelKeyAllow('["a","A","b"]')).toEqual(["a", "b"]);
  });
});

describe("getModelApiKeyAccessState", () => {
  it("unknown key → null (caller keeps not_found)", async () => {
    expect(await repo.getModelApiKeyAccessState("sk-nope")).toBeNull();
  });

  it("first use starts the lifetime clock and is valid", async () => {
    const r = row("a");
    const state = await repo.getModelApiKeyAccessState(r.key);
    expect(state.valid).toBe(true);
    expect(state.apiKey).toMatchObject({ id: "a", isModelKey: true });
    expect(r.firstUsedAt).toBeTruthy();
    const ms = new Date(r.expiresAt) - new Date(r.firstUsedAt);
    expect(ms).toBe(3600 * 1000);
  });

  it("denies a key whose tokens are used up (bigint columns)", async () => {
    const r = row("b", { tokensUsed: 1000n });
    const state = await repo.getModelApiKeyAccessState(r.key);
    expect(state).toMatchObject({ valid: false, reason: "model_key_exhausted" });
    expect(getApiKeyAccessStatus(state)).toBe(403);
    expect(formatApiKeyAccessError(state)).toBe("This API key has reached its 1,000-token limit");
  });

  it("denies expired and disabled keys", async () => {
    const past = new Date(Date.now() - 1000).toISOString();
    const e = row("c", { firstUsedAt: past, expiresAt: past });
    expect(await repo.getModelApiKeyAccessState(e.key)).toMatchObject({ valid: false, reason: "model_key_expired" });
    const d = row("d", { isActive: 0 });
    const dState = await repo.getModelApiKeyAccessState(d.key);
    expect(dState).toMatchObject({ valid: false, reason: "model_key_disabled" });
    expect(getApiKeyAccessStatus(dState)).toBe(401);
  });

  it("returns null when the table is missing instead of throwing", async () => {
    prisma.modelApiKey.findUnique.mockRejectedValueOnce(Object.assign(new Error("missing"), { code: "P2021" }));
    expect(await repo.getModelApiKeyAccessState("sk-mk-x")).toBeNull();
  });
});

describe("recordModelKeyUsage", () => {
  it("adds input (cache included) + output to tokensUsed and logs history", async () => {
    const r = row("u");
    await repo.recordModelKeyUsage({
      apiKey: r.key,
      provider: "openai",
      model: "model-a",
      tokens: { prompt_tokens: 900, cached_tokens: 600, completion_tokens: 100 },
    });
    expect(r.tokensUsed).toBe(1000n);
    expect(r.requestCount).toBe(1);
    expect(prisma.modelKeyUsageHistory.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ modelKeyId: "u", totalTokens: 1000 }) })
    );
    // The next request is now refused.
    expect(await repo.getModelApiKeyAccessState(r.key)).toMatchObject({ reason: "model_key_exhausted" });
  });

  it("ignores usage from keys that are not model keys", async () => {
    row("v");
    await repo.recordModelKeyUsage({ apiKey: "sk-dashboard", tokens: { prompt_tokens: 5 } });
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
  });
});

describe("getModelApiKeyByKey", () => {
  it("P2021 (table missing) → null; any other error propagates", async () => {
    prisma.modelApiKey.findUnique.mockRejectedValueOnce(Object.assign(new Error("missing"), { code: "P2021" }));
    expect(await repo.getModelApiKeyByKey("sk-x")).toBeNull();
    prisma.modelApiKey.findUnique.mockRejectedValueOnce(new Error("connection reset"));
    await expect(repo.getModelApiKeyByKey("sk-x")).rejects.toThrow("connection reset");
  });

  it("a Prisma client generated before the model existed → null, not a throw", async () => {
    // Otherwise the fail-closed gate would 403 every temp-key request until
    // `prisma generate` is re-run.
    const saved = prisma.modelApiKey;
    delete prisma.modelApiKey;
    try {
      expect(await repo.getModelApiKeyByKey("sk-x")).toBeNull();
      expect(await repo.getModelApiKeyAccessState("sk-x")).toBeNull();
      await repo.recordModelKeyUsage({ apiKey: "sk-x", tokens: { prompt_tokens: 1 } });
      expect(prisma.$executeRaw).not.toHaveBeenCalled();
    } finally {
      prisma.modelApiKey = saved;
    }
  });
});

describe("access gate (keyAccess.js) with a model key", () => {
  // Re-import the engine with the model-key repo mocked, so lookup errors can be forced.
  async function loadEngine() {
    vi.resetModules();
    vi.doMock("@/lib/db/repos/modelApiKeysRepo.js", () => ({
      getModelApiKeyByKey: async (k) => {
        if (fx.modelLookupError) throw fx.modelLookupError;
        return fx.modelKeys[k] || null;
      },
    }));
    return import("../../src/sse/services/keyAccess.js");
  }
  const req = (k) => new Request("http://localhost/v1/chat/completions", {
    method: "POST",
    headers: k ? { Authorization: `Bearer ${k}` } : {},
  });

  it("restricts a model key to its allow list", async () => {
    const engine = await loadEngine();
    fx.modelKeys["sk-mk"] = { id: "m1", name: "trial", allowModels: ["openai/model-a"] };
    const ctx = await engine.getKeyAccessContext(req("sk-mk"));
    expect(ctx).toMatchObject({ keyId: "m1", allow: ["openai/model-a"] });
    expect(await engine.enforceKeyAccess(ctx, "openai/model-a")).toBeNull();
    expect((await engine.enforceKeyAccess(ctx, "openai/model-b")).status).toBe(403);
    expect((await engine.enforceKeyAccess(ctx, "Main")).status).toBe(403);
  });

  it("a model key allowed a combo may call the combo but not its members directly", async () => {
    const engine = await loadEngine();
    fx.modelKeys["sk-mk"] = { id: "m2", name: null, allowModels: ["Main"] };
    const ctx = await engine.getKeyAccessContext(req("sk-mk"));
    expect(await engine.enforceKeyAccess(ctx, "Main")).toBeNull();
    expect((await engine.enforceKeyAccess(ctx, "openai/model-a")).status).toBe(403);
  });

  it("an 'all models' model key is not model-restricted", async () => {
    const engine = await loadEngine();
    fx.modelKeys["sk-mk"] = { id: "m4", name: "all", allowModels: ["*"] };
    expect(await engine.getKeyAccessContext(req("sk-mk"))).toBeNull();
  });

  it("'*' is not a wildcard for restricted dashboard keys", async () => {
    const engine = await loadEngine();
    fx.keys["sk-dash"] = { id: "d", name: "dash", access: { restricted: true, allow: ["*"] } };
    const ctx = await engine.getKeyAccessContext(req("sk-dash"));
    expect(ctx).not.toBeNull();
    expect((await engine.enforceKeyAccess(ctx, "openai/model-a")).status).toBe(403);
  });

  it("an empty (corrupt) allow list denies everything", async () => {
    const engine = await loadEngine();
    fx.modelKeys["sk-mk"] = { id: "m3", name: "x", allowModels: [] };
    const ctx = await engine.getKeyAccessContext(req("sk-mk"));
    expect((await engine.enforceKeyAccess(ctx, "openai/model-a")).status).toBe(403);
  });

  it("fails CLOSED when the model-key lookup errors", async () => {
    const engine = await loadEngine();
    fx.modelLookupError = new Error("db down");
    const ctx = await engine.getKeyAccessContext(req("sk-whatever"));
    expect(ctx).not.toBeNull();
    expect((await engine.enforceKeyAccess(ctx, "openai/model-a")).status).toBe(403);
  });

  it("dashboard keys are resolved first and keep their own access", async () => {
    const engine = await loadEngine();
    fx.keys["sk-open"] = { id: "o", name: "open", access: { restricted: false, allow: [] } };
    fx.modelLookupError = new Error("must not be consulted");
    expect(await engine.getKeyAccessContext(req("sk-open"))).toBeNull();
    expect(await engine.getKeyAccessContext(req(null))).toBeNull();
  });

  it("unknown keys (e.g. temp keys) stay unrestricted", async () => {
    const engine = await loadEngine();
    expect(await engine.getKeyAccessContext(req("sk-temp"))).toBeNull();
  });
});
