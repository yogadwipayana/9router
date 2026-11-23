/**
 * OpenCode (Zen) free-model discovery.
 *
 * `opencode` is a no-auth free provider, so GET /v1/models lists it for every
 * caller and resolves its catalog live. Without a cache each listing call fanned
 * out to opencode.ai, and without a timeout a slow vendor stalled the whole
 * listing — the same shape commandcodeModels.js already guards against.
 */

export const OPENCODE_MODELS_URL = "https://opencode.ai/zen/v1/models";

const KNOWN_FREE = new Set(["big-pickle"]);
const DEAD = new Set(["deepseek-v4-flash-free"]);

/** Keep only the free lanes (`*-free` plus known free ids) with their catalog windows. */
export function parseOpencodeFreeModels(data) {
  const raw = Array.isArray(data?.models) ? data.models : Array.isArray(data?.data) ? data.data : [];
  return raw
    .filter((m) => {
      const id = m?.id || m?.name;
      if (typeof id !== "string") return false;
      return id.endsWith("-free") || KNOWN_FREE.has(id);
    })
    .filter((m) => !DEAD.has(m?.id || m?.name))
    .map((m) => {
      const id = m.id || m.name;
      const caps = {};
      if (m.limit?.context) caps.contextWindow = m.limit.context;
      if (m.limit?.output) caps.maxOutput = m.limit.output;
      if (m.capabilities?.reasoning?.supported) caps.reasoning = true;
      if (m.capabilities?.tools?.supported) caps.tools = true;
      return { id, name: m.name || id, capabilities: Object.keys(caps).length ? caps : undefined };
    });
}

const CATALOG_TTL_MS = 15 * 60 * 1000;
const CATALOG_TIMEOUT_MS = 8000;
let catalogCache = null; // { value, expiresAt } — default-fetch results only
let catalogInflight = null;

async function fetchOpencodeFreeModels(fetchImpl) {
  try {
    const res = await fetchImpl(OPENCODE_MODELS_URL, {
      headers: { "x-opencode-client": "desktop" },
      cache: "no-store",
      signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS),
    });
    if (!res?.ok) return null;
    const models = parseOpencodeFreeModels(await res.json());
    return models.length ? { models } : null;
  } catch {
    return null;
  }
}

/**
 * Live free-model catalog, or null when the vendor is unreachable / answers
 * non-2xx so callers keep their static list. Default-fetch results are cached
 * for 15 minutes, concurrent callers share one request, and a failed refresh
 * serves the last good catalog. An injected fetchImpl (tests) always goes live.
 */
export async function resolveOpencodeFreeModels(fetchImpl = fetch) {
  if (fetchImpl !== fetch) return fetchOpencodeFreeModels(fetchImpl);
  if (catalogCache && Date.now() < catalogCache.expiresAt) return catalogCache.value;
  if (!catalogInflight) {
    catalogInflight = fetchOpencodeFreeModels(fetchImpl)
      .then((value) => {
        if (value) catalogCache = { value, expiresAt: Date.now() + CATALOG_TTL_MS };
        return value ?? catalogCache?.value ?? null;
      })
      .finally(() => { catalogInflight = null; });
  }
  return catalogInflight;
}
