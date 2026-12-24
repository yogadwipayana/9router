import { PROVIDER_MODELS, PROVIDER_ID_TO_ALIAS, getModelKind } from "@/shared/constants/models";
import {
  ALIAS_TO_ID,
  AI_PROVIDERS,
  APIKEY_PROVIDERS,
  FREE_PROVIDERS,
  FREE_TIER_PROVIDERS,
  getProviderAlias,
  HOSTED_GATEWAY_PROVIDER_IDS,
  isAnthropicCompatibleProvider,
  isOpenAICompatibleProvider,
  OAUTH_PROVIDERS,
} from "@/shared/constants/providers";
import { getProviderConnections, getCombos, getCustomModels, getModelAliases, getProviderNodes } from "@/lib/localDb";
import { readProviderCatalogs } from "@/lib/db/repos/connectionsRepo.js";
import { activeCatalogProviders, catalogModelsByProvider, selectCatalogAccount, supportsLiveCatalog } from "@/shared/utils/selectableModels";
import { getEnabledModels, getEnabledProviders, isProviderEnabled } from "@/lib/disabledModelsDb";
import { getKeyAccessContext, filterModelsListForKey } from "@/sse/services/keyAccess.js";
import { resolveKiroModels } from "open-sse/services/kiroModels.js";
import { resolveKimchiModels } from "open-sse/services/kimchiModels.js";
import { resolveQoderModels, routableQoderModels } from "open-sse/services/qoderModels.js";
import { resolveCopilotModels } from "open-sse/services/copilotModels.js";
import { resolveClinepassModels, resolveClineModels } from "open-sse/services/clinepassModels.js";
import { resolveGrokCliModels } from "open-sse/services/grokCliModels.js";
import { resolveCursorModels } from "open-sse/services/cursorModels.js";
import { PROVIDERS } from "open-sse/config/providers.js";
import { proxyAwareFetch } from "open-sse/utils/proxyFetch.js";
import { resolveZedModels } from "open-sse/shared/zedAuth.js";
import { resolveCommandCodeModels } from "open-sse/services/commandcodeModels.js";
import { resolveOpencodeFreeModels } from "open-sse/services/opencodeModels.js";
import { resolveMiniMaxModels } from "open-sse/services/minimaxModels.js";
import { resolveCodeBuddyModels } from "open-sse/services/codebuddyModels.js";
import { installCodeBuddyMetadataSource } from "open-sse/providers/codebuddyMetadataOverride.js";
import { updateProviderCredentials } from "@/sse/services/tokenRefresh";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { createConnectionFetch } from "@/lib/network/connectionFetch.js";
import { capabilitiesFromServiceKind, getCapabilitiesForModel, aggregateComboCapabilities } from "open-sse/providers/capabilities.js";
import { getThinkingLevels } from "open-sse/providers/thinkingLevels.js";
import { getAzureDeploymentPool } from "open-sse/providers/azureDeployment.js";

// Qoder shares one live resolver across intl (qoder) and CN (qoder-cn); the
// credentials carry the provider id so qoderModels picks the right region's
// catalog endpoint.
async function resolveQoderLiveModels(conn, provider) {
  const result = await resolveQoderModels({
    provider,
    accessToken: conn.accessToken,
    // PAT (pt-...) connections keep the token in apiKey; without it the live
    // catalog silently fails and /v1/models falls back to the static list.
    apiKey: conn.apiKey,
    refreshToken: conn.refreshToken,
    email: conn.email,
    displayName: conn.displayName,
    providerSpecificData: conn.providerSpecificData || {}
  });
  // Visible + hidden (enable:false) catalog keys — chat routes all of them.
  const models = routableQoderModels(result);
  if (!models.length) return null;
  return { models: models.map((m) => ({ id: m.id, name: m.name })) };
}

// Combo seats use UI aliases; the model registry also has transport aliases.
// Capability overrides and catalog limits are keyed by provider id.
const ALIAS_TO_PROVIDER_ID = {
  ...Object.fromEntries(
    Object.entries(PROVIDER_ID_TO_ALIAS).map(([id, alias]) => [alias, id])
  ),
  ...ALIAS_TO_ID,
};

function comboSeatCapabilities(seat) {
  const slash = seat.indexOf("/");
  if (slash <= 0) return null;
  const alias = seat.slice(0, slash);
  // Strip a trailing thinking-level override like "(max)" or "(high)" before the
  // capability lookup — it is not part of the model id. Otherwise the lookup
  // misses the provider-scoped catalog entry and falls through to a default.
  const model = seat.slice(slash + 1).replace(/\([^()]+\)\s*$/, "").trim();
  return getCapabilitiesForModel(ALIAS_TO_PROVIDER_ID[alias] || alias, model);
}

// opencode is a no-auth free provider, so /v1/models lists it for every caller
// and every listing would otherwise fan out to opencode.ai. This is the one
// cache in front of that catalog: the service does the fetch (8s timeout) and
// the parsing, and an injected fetch bypasses the service's own cache. A good
// catalog is kept 15 minutes and concurrent callers share one request; a failed
// or empty refresh keeps the last good catalog and backs off for 30 seconds, so
// a slow or unreachable vendor is not re-fetched on every listing call.
const OPENCODE_CACHE_TTL_MS = 15 * 60 * 1000;
const OPENCODE_ERROR_TTL_MS = 30 * 1000;
let opencodeModelsCache = { result: null, expiresAt: 0 };
let opencodeModelsInflight = null;

export function resetOpencodeModelsCache() {
  opencodeModelsCache = { result: null, expiresAt: 0 };
  opencodeModelsInflight = null;
}

function fetchOpencodeLiveModels() {
  if (opencodeModelsCache.expiresAt > Date.now()) return Promise.resolve(opencodeModelsCache.result);
  if (opencodeModelsInflight) return opencodeModelsInflight;

  opencodeModelsInflight = resolveOpencodeFreeModels((url, init) => fetch(url, init))
    .catch(() => null)
    .then((result) => {
      opencodeModelsCache = result
        ? { result, expiresAt: Date.now() + OPENCODE_CACHE_TTL_MS }
        : { result: opencodeModelsCache.result, expiresAt: Date.now() + OPENCODE_ERROR_TTL_MS };
      return opencodeModelsCache.result;
    })
    .finally(() => {
      opencodeModelsInflight = null;
    });
  return opencodeModelsInflight;
}

// Per-provider live model resolvers. Each receives a connection record and
// returns { models: [{ id, name? }, ...] } | null on failure.
// Adding a provider here makes /v1/models prefer the live catalog for it.
function hostedGatewayResolver(providerId) {
  return async (conn) => {
    if (!conn.apiKey) return null;
    const proxy = await resolveConnectionProxyConfig(conn.providerSpecificData || {});
    const response = await proxyAwareFetch(PROVIDERS[providerId].validateUrl, {
      method: "GET",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${conn.apiKey}`,
        [INTERNAL_MODELS_FETCH_HEADER]: "1",
      },
      cache: "no-store",
      signal: AbortSignal.timeout(8000),
    }, proxy);
    if (!response.ok) return null;
    const data = await response.json();
    // A remote list: drop rows without a usable id, which would otherwise
    // break the whole listing.
    const rows = parseOpenAIStyleModels(data);
    const models = Array.isArray(rows) ? rows.filter((m) => typeof m?.id === "string" && m.id.trim()) : [];
    return models.length ? { models } : null;
  };
}

const codeBuddyLiveResolver = (providerId) => async (conn) => {
  installCodeBuddyMetadataSource();
  const result = await resolveCodeBuddyModels(conn, providerId, {
    log: console,
    // The product config and the token refresh both carry the account's
    // credentials: send them through the connection's own proxy, strict pools
    // included, never over the direct interface.
    fetchImpl: await createConnectionFetch(conn),
    signal: AbortSignal.timeout(8000),
    onCredentialsRefreshed: async (refreshed) => {
      await updateProviderCredentials(conn.id, {
        ...refreshed,
        existingProviderSpecificData: conn.providerSpecificData || {},
      });
    },
  });
  return result?.models?.length ? { models: result.models } : null;
};

const LIVE_MODEL_RESOLVERS = {
  ...Object.fromEntries(HOSTED_GATEWAY_PROVIDER_IDS.map((id) => [id, hostedGatewayResolver(id)])),
  "codebuddy-cn": codeBuddyLiveResolver("codebuddy-cn"),
  "codebuddy-intl": codeBuddyLiveResolver("codebuddy-intl"),
  opencode: () => fetchOpencodeLiveModels(),
  minimax: async (conn) => resolveMiniMaxModels(conn, await createConnectionFetch(conn)),
  kiro: async (conn) => {
    const result = await resolveKiroModels({
      accessToken: conn.accessToken,
      refreshToken: conn.refreshToken,
      providerSpecificData: conn.providerSpecificData || {}
    }, { log: console });
    return result?.models?.length ? { models: result.models } : null;
  },
  qoder: async (conn) => resolveQoderLiveModels(conn, "qoder"),
  "qoder-cn": async (conn) => resolveQoderLiveModels(conn, "qoder-cn"),
  kimchi: async (conn) => {
    const result = await resolveKimchiModels({
      accessToken: conn.accessToken,
      apiKey: conn.apiKey,
      providerSpecificData: conn.providerSpecificData || {}
    }, { log: console });
    return result?.models?.length ? { models: result.models } : null;
  },
  github: async (conn) => {
    const result = await resolveCopilotModels({
      accessToken: conn.accessToken,
      refreshToken: conn.refreshToken,
      providerSpecificData: conn.providerSpecificData || {}
    }, {
      log: console,
      onCredentialsRefreshed: async (refreshed) => {
        await updateProviderCredentials(conn.id, {
          copilotToken: refreshed.copilotToken,
          copilotTokenExpiresAt: refreshed.copilotTokenExpiresAt,
          existingProviderSpecificData: conn.providerSpecificData || {},
        });
      },
    });
    return result?.models?.length ? { models: result.models } : null;
  },
  clinepass: async (conn) => {
    const result = await resolveClinepassModels({
      accessToken: conn.accessToken,
      apiKey: conn.apiKey,
    });
    return result?.models?.length ? { models: result.models } : null;
  },
  cline: async (conn) => {
    const result = await resolveClineModels({
      accessToken: conn.accessToken,
      apiKey: conn.apiKey,
    });
    return result?.models?.length ? { models: result.models } : null;
  },
  "grok-cli": async (conn) => {
    const proxy = await resolveConnectionProxyConfig(conn.providerSpecificData || {});
    const result = await resolveGrokCliModels({
      ...conn,
      connectionId: conn.id,
    }, {
      log: console,
      proxyOptions: {
        connectionProxyEnabled: proxy.connectionProxyEnabled === true,
        connectionProxyUrl: proxy.connectionProxyUrl || "",
        connectionNoProxy: proxy.connectionNoProxy || "",
        vercelRelayUrl: proxy.vercelRelayUrl || "",
        strictProxy: proxy.strictProxy === true,
      },
      onCredentialsRefreshed: async (refreshed) => {
        await updateProviderCredentials(conn.id, {
          ...refreshed,
          existingProviderSpecificData: conn.providerSpecificData || {},
        });
      },
    });
    return result?.models?.length ? { models: result.models } : null;
  },
  cursor: async (conn) => {
    const result = await resolveCursorModels({
      accessToken: conn.accessToken,
      providerSpecificData: conn.providerSpecificData || {},
    }, { log: console });
    return result?.models?.length ? { models: result.models } : null;
  },
  zed: async (conn) => {
    const result = await resolveZedModels({
      accessToken: conn.accessToken,
      providerSpecificData: conn.providerSpecificData || {},
    });
    if (!result?.models?.length) return null;
    return {
      models: result.models
        .filter((m) => !m.isDisabled)
        .map((m) => ({
          id: m.id,
          name: m.name,
          capabilities: m.supportsTools ? { tools: true } : undefined,
        })),
    };
  },
  // CommandCode's catalog is public and account-independent, so no per-connection
  // credentials are needed — the connection only has to exist and be active.
  commandcode: async () => {
    const result = await resolveCommandCodeModels();
    if (!result?.models?.length) return null;
    return { models: result.models.map(({ id, name }) => ({ id, name })) };
  },
};

const NO_AUTH_PROVIDER_IDS = Object.entries(AI_PROVIDERS)
  .filter(([, provider]) => provider?.noAuth === true)
  .map(([providerId]) => providerId);

const DASHBOARD_PROVIDER_NODE_TYPES = new Set([
  "openai-compatible",
  "anthropic-compatible",
]);

function getDashboardStaticProviderIds() {
  const providerIds = new Set();
  for (const group of [FREE_PROVIDERS, FREE_TIER_PROVIDERS, OAUTH_PROVIDERS]) {
    for (const [providerId, provider] of Object.entries(group)) {
      if (!provider.hidden) providerIds.add(providerId);
    }
  }
  for (const [providerId, provider] of Object.entries(APIKEY_PROVIDERS)) {
    const kinds = provider.serviceKinds ?? ["llm"];
    if (!provider.hidden && kinds.includes("llm")) providerIds.add(providerId);
  }
  return providerIds;
}

async function getDashboardModelsProviderIds() {
  const providerIds = getDashboardStaticProviderIds();
  try {
    const nodes = await getProviderNodes();
    for (const node of nodes) {
      if (node?.id && DASHBOARD_PROVIDER_NODE_TYPES.has(node.type)) {
        providerIds.add(node.id);
      }
    }
  } catch (error) {
    console.log("Could not fetch provider nodes for model catalog:", error);
  }
  return providerIds;
}

const parseOpenAIStyleModels = (data) => {
  if (Array.isArray(data)) return data;
  return data?.data || data?.models || data?.results || [];
};

const SUGGESTED_MODEL_FILTERS = {
  "openrouter-free": (models) =>
    models
      .filter(
        (model) =>
          model.pricing?.prompt === "0" &&
          model.pricing?.completion === "0" &&
          model.context_length >= 200000,
      )
      .map((model) => model.id),
  "opencode-free": (models) =>
    models
      .filter((model) => model.id?.endsWith("-free"))
      .map((model) => model.id),
};

// Matches provider IDs that are upstream/cross-instance connections (contain a UUID suffix)
const UPSTREAM_CONNECTION_RE = /[-_][0-9a-f]{8,}$/i;

// Header sent by fetchCompatibleModelIds to detect cross-instance /models fetches
// and break recursive loops between 9router instances connected to each other.
const INTERNAL_MODELS_FETCH_HEADER = "x-9r-internal-models-fetch";

// LLM kind sentinel — combos/models with no explicit kind default to LLM
const LLM_KIND = "llm";

// Map per-model `type` field (in PROVIDER_MODELS) to service kind.
// Models without `type` are treated as LLM.
const MODEL_TYPE_TO_KIND = {
  image: "image",
  tts: "tts",
  embedding: "embedding",
  stt: "stt",
  imageToText: "imageToText",
  video: "video",
  // Decision models (e.g. oc/jev-1.13-free) only speak /v1/systemone. Listing
  // them as LLMs makes clients pick them for chat, where the upstream rejects
  // the protocol with 400 ModelProtocolUnsupported.
  systemone: "systemone",
};

function modelKind(model) {
  const k = model?.kind || model?.type;
  if (!k) return LLM_KIND;
  return MODEL_TYPE_TO_KIND[k] || LLM_KIND;
}

// For dynamic/unknown model IDs (compatible providers, alias map, custom models)
// fall back to provider-level kind matching when per-model type is unavailable.
function inferKindFromUnknownModelId(modelId) {
  const lower = String(modelId).toLowerCase();
  if (/embed/.test(lower)) return "embedding";
  if (/tts|speech|audio|voice/.test(lower)) return "tts";
  if (/image|imagen|dall-?e|flux|sdxl|sd-|stable-diffusion/.test(lower)) return "image";
  return LLM_KIND;
}

function isModelEnabled(enabledByAlias, alias, modelId) {
  return Array.isArray(enabledByAlias?.[alias]) && enabledByAlias[alias].includes(modelId);
}

function addNoAuthConnections(connections) {
  const activeProviderIds = new Set(connections.map((connection) => connection.provider));
  const noAuthConnections = NO_AUTH_PROVIDER_IDS
    .filter((providerId) => !activeProviderIds.has(providerId))
    .map((providerId) => ({
      id: `no-auth:${providerId}`,
      provider: providerId,
      authType: "none",
      name: AI_PROVIDERS[providerId]?.name || providerId,
      isActive: true,
      providerSpecificData: {},
    }));
  return [...connections, ...noAuthConnections];
}

// Catalogs the provider-model scheduler saved (one per provider, shared by its
// accounts). Hidden-but-routable ids are listed too so chat can reach them.
async function loadSavedCatalogModels(connections) {
  try {
    const catalogs = await readProviderCatalogs(activeCatalogProviders(connections));
    for (const entry of catalogs.values()) {
      if (entry.routable?.length) {
        const visible = new Set(entry.models.map((m) => m.id));
        for (const id of entry.routable) {
          if (!visible.has(id)) entry.models.push({ id });
        }
      }
    }
    return catalogModelsByProvider(catalogs);
  } catch (error) {
    console.warn("[models] Failed to load saved catalogs", error.name);
    return {};
  }
}

// One available account of a compatible provider node to list its models with.
function selectCompatibleAccount(connections, providerId) {
  return selectCatalogAccount(connections.filter((c) =>
    c.provider === providerId && c.apiKey && c.providerSpecificData?.baseUrl
  ));
}

// The live list replaces the static one: the scheduler's saved catalog when
// there is one, otherwise the provider's live resolver. The resolver is skipped
// while the scheduler owns discovery for this provider, and on cross-instance
// fetches (skipDynamicFetch) to break loops between 9router instances.
function liveCatalogSource(providerId, conn, savedModels, skipDynamicFetch = false) {
  const saved = savedModels[providerId];
  if (saved?.length) return async () => ({ models: saved });
  const scheduled = globalThis.__routerModelSync && supportsLiveCatalog(conn);
  if (scheduled || skipDynamicFetch) return null;
  return LIVE_MODEL_RESOLVERS[providerId] || null;
}

async function fetchCompatibleModelIds(connection) {
  if (!connection?.apiKey) return [];

  const baseUrl = typeof connection?.providerSpecificData?.baseUrl === "string"
    ? connection.providerSpecificData.baseUrl.trim().replace(/\/$/, "")
    : "";

  if (!baseUrl) return [];

  let url = `${baseUrl}/models`;
  const headers = {
    "Content-Type": "application/json",
  };

  if (isOpenAICompatibleProvider(connection.provider)) {
    headers.Authorization = `Bearer ${connection.apiKey}`;
  } else if (isAnthropicCompatibleProvider(connection.provider)) {
    if (url.endsWith("/messages/models")) {
      url = url.slice(0, -9);
    } else if (url.endsWith("/messages")) {
      url = `${url.slice(0, -9)}/models`;
    }
    headers["x-api-key"] = connection.apiKey;
    headers["anthropic-version"] = "2023-06-01";
    headers.Authorization = `Bearer ${connection.apiKey}`;
  } else {
    return [];
  }

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5000);
    // The request carries the account's key: honour the connection's proxy,
    // strict pools included.
    const connectionFetch = await createConnectionFetch(connection);
    const response = await connectionFetch(url, {
      method: "GET",
      headers: { ...headers, [INTERNAL_MODELS_FETCH_HEADER]: "1" },
      cache: "no-store",
      signal: controller.signal,
    });
    clearTimeout(timeoutId);

    if (!response.ok) return [];

    const data = await response.json();
    const rawModels = parseOpenAIStyleModels(data);

    return Array.from(
      new Set(
        rawModels
          .map((model) => model?.id || model?.name || model?.model)
          .filter((modelId) => typeof modelId === "string" && modelId.trim() !== "")
      )
    );
  } catch {
    return [];
  }
}

// Provider matches kindFilter when its serviceKinds intersect the requested kinds.
// LLM is the default kind for providers missing serviceKinds.
function providerMatchesKinds(providerId, kindFilter) {
  const provider = AI_PROVIDERS[providerId];
  const kinds = Array.isArray(provider?.serviceKinds) && provider.serviceKinds.length > 0
    ? provider.serviceKinds
    : [LLM_KIND];
  return kindFilter.some((k) => kinds.includes(k));
}

// Combo matches kindFilter when its `kind` field is in the list.
// Combos with no kind are treated as LLM.
function comboMatchesKinds(combo, kindFilter) {
  const kind = combo?.kind || LLM_KIND;
  return kindFilter.includes(kind);
}

// Nested combo names are valid seats — the model selector exposes them and
// chat routing resolves them recursively — but a no-slash seat is otherwise
// treated as a literal model and publishes the 200k floor. Expand nested
// names (cycle-guarded) so the published window is the true min across the
// whole chain.
function comboSeatLimits(combo, combosByName, visiting = new Set()) {
  const name = typeof combo?.name === "string" ? combo.name : null;
  if (name) {
    if (visiting.has(name)) return { contextWindow: undefined, maxOutput: undefined };
    visiting.add(name);
  }

  let contextWindow = Infinity;
  let maxOutput = Infinity;
  try {
    for (const seat of Array.isArray(combo?.models) ? combo.models : []) {
      if (typeof seat !== "string") continue;
      const slash = seat.indexOf("/");
      if (slash <= 0) {
        const nested = combosByName.get(seat);
        if (nested) {
          const nestedLimits = comboSeatLimits(nested, combosByName, visiting);
          if (Number.isFinite(nestedLimits.contextWindow)) contextWindow = Math.min(contextWindow, nestedLimits.contextWindow);
          if (Number.isFinite(nestedLimits.maxOutput)) maxOutput = Math.min(maxOutput, nestedLimits.maxOutput);
          continue;
        }
      }
      const caps = comboSeatCapabilities(seat) || getCapabilitiesForModel(null, seat);
      if (Number.isFinite(caps?.contextWindow)) contextWindow = Math.min(contextWindow, caps.contextWindow);
      if (Number.isFinite(caps?.maxOutput)) maxOutput = Math.min(maxOutput, caps.maxOutput);
    }
  } finally {
    if (name) visiting.delete(name);
  }

  return {
    contextWindow: Number.isFinite(contextWindow) ? contextWindow : undefined,
    maxOutput: Number.isFinite(maxOutput) ? maxOutput : undefined,
  };
}

/**
 * Build OpenAI-format models list filtered by service kinds.
 * @param {string[]} kindFilter - List of service kinds to include (e.g. ["llm"], ["webSearch","webFetch"]).
 */
export async function buildModelsList(kindFilter, options = {}) {
  // When this header is present, the /v1/models request came from another
  // 9router instance's fetchCompatibleModelIds — skip dynamic fetch to break
  // cross-instance recursive loops.
  const skipDynamicFetch = options.skipDynamicFetch === true;
  let connections = [];
  let connectionsAvailable = true;
  try {
    connections = await getProviderConnections();
    connections = connections.filter(c => c.isActive !== false);
    connections = addNoAuthConnections(connections);
  } catch (e) {
    console.log("Could not fetch providers, returning all models");
    connectionsAvailable = false;
  }

  let combos = [];
  try {
    combos = await getCombos();
  } catch (e) {
    console.log("Could not fetch combos");
  }

  let customModels = [];
  try {
    customModels = await getCustomModels();
  } catch (e) {
    console.log("Could not fetch custom models");
  }

  let modelAliases = {};
  try {
    modelAliases = await getModelAliases();
  } catch (e) {
    console.log("Could not fetch model aliases");
  }

  let enabledByAlias = {};
  try {
    enabledByAlias = await getEnabledModels();
  } catch (e) {
    console.log("Could not fetch enabled models");
  }
  const isEnabled = (alias, modelId) => isModelEnabled(enabledByAlias, alias, modelId);

  let enabledProviders = {};
  try {
    enabledProviders = await getEnabledProviders();
  } catch (e) {
    console.log("Could not fetch enabled providers");
  }

  const savedModels = await loadSavedCatalogModels(connections);

  const activeConnectionByProvider = new Map();
  for (const conn of connections) {
    if (!activeConnectionByProvider.has(conn.provider)) {
      activeConnectionByProvider.set(conn.provider, conn);
    }
  }

  // Include no-auth free providers (e.g. opencode) so their models are exposed in /v1/models
  for (const [id, provider] of Object.entries(FREE_PROVIDERS || {})) {
    if (provider?.noAuth && !activeConnectionByProvider.has(id)) {
      activeConnectionByProvider.set(id, {
        id: "noauth",
        provider: id,
        isActive: true,
      });
    }
  }

  const models = [];
  const combosByName = new Map(
    combos.filter((c) => typeof c?.name === "string").map((c) => [c.name, c]),
  );

  // Lookup map so aggregateComboCapabilities can recursively resolve nested combos
  const comboByName = Object.fromEntries(combos.map((c) => [c.name, c.models]));

  // Combos first (filtered by kind). Web combos expose `kind` so AI knows search vs fetch.
  for (const combo of combos) {
    if (!comboMatchesKinds(combo, kindFilter)) continue;
    const entry = {
      id: combo.name,
      object: "model",
      owned_by: "combo",
    };
    if (combo.kind === "webSearch" || combo.kind === "webFetch") {
      entry.kind = combo.kind;
    } else {
      const comboCaps = aggregateComboCapabilities(combo.models, comboByName, comboSeatCapabilities);
      if (comboCaps) entry.capabilities = comboCaps;
      // Any seat can serve the request, so the only window a combo can promise is
      // its smallest. Combo entries were the only models on this endpoint that
      // published no limits at all, which leaves a client to guess from the name —
      // and it guesses high (see the snake_case note on the per-provider path).
      const { contextWindow, maxOutput } = comboSeatLimits(combo, combosByName);
      if (Number.isFinite(contextWindow)) entry.context_length = contextWindow;
      if (Number.isFinite(maxOutput)) entry.max_completion_tokens = maxOutput;
    }
    models.push(entry);
  }

  // When LLM combos are configured, only expose combo names — hide raw provider
  // models so clients see a clean, curated list instead of every underlying account.
  const hasLlmCombos = combos.some((c) => !c.kind || c.kind === LLM_KIND);
  if (hasLlmCombos && kindFilter.includes(LLM_KIND)) {
    const dedupedModels = [];
    const seenModelIds = new Set();
    for (const model of models) {
      if (!model?.id || seenModelIds.has(model.id)) continue;
      seenModelIds.add(model.id);
      dedupedModels.push(model);
    }
    return dedupedModels;
  }

  if (!connectionsAvailable) {
    // DB unavailable -> return static models, filtered by per-model kind
    for (const [alias, providerModels] of Object.entries(PROVIDER_MODELS)) {
      const providerId = ALIAS_TO_PROVIDER_ID[alias] || alias;
      if (!providerMatchesKinds(providerId, kindFilter)) continue;
      if (!isProviderEnabled(enabledProviders, alias, providerId)) continue;
      for (const model of providerModels) {
        if (!kindFilter.includes(modelKind(model))) continue;
        if (!isEnabled(alias, model.id)) continue;
        models.push({
          id: `${alias}/${model.id}`,
          object: "model",
          owned_by: alias,
          capabilities: getCapabilitiesForModel(alias, model.id),
        });
      }
    }

    for (const customModel of customModels) {
      if (!customModel?.id || (customModel.type && customModel.type !== "llm")) continue;
      // Custom models without active connection are LLM-only by current schema
      if (!kindFilter.includes(LLM_KIND)) continue;
      const providerAlias = customModel.providerAlias;
      if (!providerAlias) continue;

      const modelId = String(customModel.id).trim();
      if (!modelId) continue;

      models.push({
        id: `${providerAlias}/${modelId}`,
        object: "model",
        owned_by: providerAlias,
      });
    }
  } else {
    for (const [providerId, conn] of activeConnectionByProvider.entries()) {
      if (!providerMatchesKinds(providerId, kindFilter)) continue;

      const staticAlias = PROVIDER_ID_TO_ALIAS[providerId] || providerId;
      const outputAlias = (
        conn?.providerSpecificData?.prefix
        || getProviderAlias(providerId)
        || staticAlias
      ).trim();
      const providerModels = PROVIDER_MODELS[staticAlias] || [];
      const providerInfo = AI_PROVIDERS[providerId] || {};
      if (!isProviderEnabled(enabledProviders, outputAlias, staticAlias, providerId)) continue;
      let enabledModels = conn?.providerSpecificData?.enabledModels;
      if (providerId === "azure") {
        const pooledModels = connections.filter((connection) => connection.provider === providerId)
          .flatMap((connection) => getAzureDeploymentPool(connection.providerSpecificData));
        enabledModels = [...(Array.isArray(enabledModels) ? enabledModels : []), ...pooledModels];
      }
      const hasExplicitEnabledModels =
        Array.isArray(enabledModels) && enabledModels.length > 0;
      const isCompatibleProvider =
        isOpenAICompatibleProvider(providerId) || isAnthropicCompatibleProvider(providerId);
      const catalogProvider = isCompatibleProvider ? outputAlias : providerId;

      // Build kind lookup for static models so we can filter even when only IDs are exposed
      const staticModelKindById = new Map(
        providerModels.map((m) => [m.id, modelKind(m)])
      );
      let liveModelKindById = new Map();
      let liveById = new Map();

      let rawModelIds = hasExplicitEnabledModels
        ? Array.from(
            new Set(
              enabledModels.filter(
                (modelId) => typeof modelId === "string" && modelId.trim() !== "",
              ),
            ),
        )
        : providerModels.map((model) => model.id);

      // A saved catalog replaces the list below anyway, so skip the public fetch.
      if (rawModelIds.length === 0 && providerInfo?.modelsFetcher && !savedModels[providerId]?.length) {
        rawModelIds = await fetchSuggestedModelIds(providerInfo.modelsFetcher);
      }

      if (
        isCompatibleProvider &&
        rawModelIds.length === 0 &&
        !skipDynamicFetch &&
        !UPSTREAM_CONNECTION_RE.test(providerId)
      ) {
        rawModelIds = await fetchCompatibleModelIds(selectCompatibleAccount(connections, providerId));
      }

      // Config-driven live catalog override (e.g. Kiro returns dynamic
      // -thinking/-agentic variants per account). On failure, fall back to
      // whatever rawModelIds already holds.
      const liveSource = liveCatalogSource(providerId, conn, savedModels, skipDynamicFetch);
      if (liveSource && !hasExplicitEnabledModels) {
        try {
          const live = await liveSource(conn);
          if (live?.models?.length) {
            rawModelIds = live.models.map((m) => m.id);
            liveModelKindById = new Map(
              live.models
                .filter((m) => m?.id)
                .map((m) => {
                  // Live catalogs often omit `type`. Keep a known non-LLM
                  // static classification (e.g. oc/jev-1.13-free is
                  // systemone-only) instead of treating every live id as chat.
                  const staticKind = staticModelKindById.get(m.id);
                  return [m.id, staticKind && staticKind !== LLM_KIND ? staticKind : modelKind(m)];
                })
            );
            liveById = new Map(live.models.map((m) => [m.id, m]));
          }
        } catch (err) {
          console.log(`Live model fetch failed for ${providerId}: ${err?.message || err}`);
        }
      }

      const modelIds = rawModelIds
        .map((modelId) => {
          if (modelId.startsWith(`${outputAlias}/`)) {
            return modelId.slice(outputAlias.length + 1);
          }
          if (modelId.startsWith(`${staticAlias}/`)) {
            return modelId.slice(staticAlias.length + 1);
          }
          if (modelId.startsWith(`${providerId}/`)) {
            return modelId.slice(providerId.length + 1);
          }
          return modelId;
        })
        .filter((modelId) => typeof modelId === "string" && modelId.trim() !== "");

      const customModelKindById = new Map();
      const customModelIds = customModels
        .filter((m) => {
          if (!m?.id) return false;
          const kind = getModelKind(m) || LLM_KIND;
          // imageToText custom models are vision-capable chat models: expose them
          // both in the default LLM list and in /v1/models/image-to-text.
          if (!kindFilter.includes(kind) && !(kind === "imageToText" && kindFilter.includes(LLM_KIND))) return false;
          const alias = m.providerAlias;
          return alias === staticAlias || alias === outputAlias || alias === providerId;
        })
        .map((m) => {
          const modelId = String(m.id).trim();
          if (modelId) customModelKindById.set(modelId, getModelKind(m) || LLM_KIND);
          return modelId;
        })
        .filter((modelId) => modelId !== "");

      const aliasModelIds = Object.values(modelAliases || {})
        .filter((fullModel) => {
          if (typeof fullModel !== "string" || !fullModel.includes("/")) return false;
          return (
            fullModel.startsWith(`${outputAlias}/`) ||
            fullModel.startsWith(`${staticAlias}/`) ||
            fullModel.startsWith(`${providerId}/`)
          );
        })
        .map((fullModel) => {
          if (fullModel.startsWith(`${outputAlias}/`)) {
            return fullModel.slice(outputAlias.length + 1);
          }
          if (fullModel.startsWith(`${staticAlias}/`)) {
            return fullModel.slice(staticAlias.length + 1);
          }
          if (fullModel.startsWith(`${providerId}/`)) {
            return fullModel.slice(providerId.length + 1);
          }
          return fullModel;
        })
        .filter((modelId) => typeof modelId === "string" && modelId.trim() !== "");

      const mergedModelIds = Array.from(new Set([...modelIds, ...customModelIds, ...aliasModelIds]));

      for (const modelId of mergedModelIds) {
        // Resolve kind: prefer custom/live metadata, then static, then ID heuristics.
        const customKind = customModelKindById.get(modelId);
        const liveKind = liveModelKindById.get(modelId);
        const kind = customKind || liveKind || staticModelKindById.get(modelId) || inferKindFromUnknownModelId(modelId);
        // imageToText custom models stay in the LLM list (vision-capable chat models)
        const allowAsLlm = kind === "imageToText" && kindFilter.includes(LLM_KIND);
        if (!kindFilter.includes(kind) && !allowAsLlm) continue;
        if (!isEnabled(outputAlias, modelId) && !isEnabled(staticAlias, modelId) && !isEnabled(providerId, modelId)) continue;

        const model = {
          id: `${outputAlias}/${modelId}`,
          object: "model",
          owned_by: outputAlias,
        };
        // Live-catalog resolvers (kiro/qoder/github/clinepass) mostly only return
        // { id, name } — no per-model capability data. Fall back to the same
        // pattern-matched capabilities the dashboard uses (useModelCaps.js) so
        // dynamically-discovered LLM models still surface vision/reasoning/search/tools.
        const liveModel = liveById.get(modelId);
        const liveCaps = Array.isArray(liveModel?.capabilities) ? null : liveModel?.capabilities;
        const serviceCaps = capabilitiesFromServiceKind(customKind || liveKind);
        let staticCaps = null;
        if (!liveCaps && !serviceCaps && kind === LLM_KIND) {
          staticCaps = getCapabilitiesForModel(providerId, modelId, catalogProvider);
        }
        const caps = liveCaps || serviceCaps || staticCaps;
        if (caps) {
          model.capabilities = liveModel && kind === LLM_KIND ? {
            ...caps,
            ...(Number.isFinite(liveModel.contextLength) && { contextWindow: liveModel.contextLength }),
            ...(Number.isFinite(liveModel.maxOutputTokens) && { maxOutput: liveModel.maxOutputTokens }),
            ...(typeof liveModel.isVL === "boolean" && { vision: liveModel.isVL }),
            ...(typeof liveModel.isReasoning === "boolean" && { reasoning: liveModel.isReasoning }),
          } : caps;
        }
        // Token limits under the snake_case names the OpenAI/OpenRouter
        // convention uses. `capabilities.contextWindow` is camelCase and nested,
        // so clients matching context_length find nothing, fall back to guessing
        // the window from the model name, and guess high — a 372k model read as
        // 1.05M never reaches its compaction threshold and hard-fails upstream.
        // Emitted at top level because not every client recurses into nested
        // objects; the camelCase `capabilities` block stays for compatibility.
        if (kind === LLM_KIND || allowAsLlm) {
          let contextWindow = model.capabilities?.contextWindow;
          let maxOutput = model.capabilities?.maxOutput;
          // Live-catalog and service-kind capabilities are usually partial
          // (often just { tools: true }), so fill the gaps from the static
          // table rather than emitting null and leaving clients to guess.
          if ((!Number.isFinite(contextWindow) || !Number.isFinite(maxOutput)) && !staticCaps) {
            staticCaps = getCapabilitiesForModel(providerId, modelId, catalogProvider);
            if (!Number.isFinite(contextWindow)) contextWindow = staticCaps.contextWindow;
            if (!Number.isFinite(maxOutput)) maxOutput = staticCaps.maxOutput;
          }
          if (Number.isFinite(contextWindow)) model.context_length = contextWindow;
          if (Number.isFinite(maxOutput)) model.max_completion_tokens = maxOutput;
          // Selectable reasoning levels (the set the dashboard picker shows) so clients
          // can build their effort selector from the gateway instead of keeping a
          // per-model table. Omitted when the model has no reasoning.
          const thinkingLevels = getThinkingLevels(providerId, modelId, staticCaps);
          if (Array.isArray(thinkingLevels) && thinkingLevels.length > 0) model.thinking_levels = thinkingLevels;
        }
        models.push(model);
      }

      // Merge sub-config models (TTS / embedding) that live on AI_PROVIDERS, not PROVIDER_MODELS
      const subConfigModels = [];
      if (kindFilter.includes("tts") && Array.isArray(providerInfo?.ttsConfig?.models)) {
        for (const m of providerInfo.ttsConfig.models) {
          if (m?.id) subConfigModels.push(m.id);
        }
      }
      if (kindFilter.includes("embedding") && Array.isArray(providerInfo?.embeddingConfig?.models)) {
        for (const m of providerInfo.embeddingConfig.models) {
          if (m?.id) subConfigModels.push(m.id);
        }
      }
      for (const subId of subConfigModels) {
        if (!isEnabled(outputAlias, subId) && !isEnabled(staticAlias, subId) && !isEnabled(providerId, subId)) continue;
        models.push({
          id: `${outputAlias}/${subId}`,
          object: "model",
          owned_by: outputAlias,
        });
      }

      // Web search/fetch — provider IS the model, expose as {alias}/search and/or {alias}/fetch with explicit kind
      if (kindFilter.includes("webSearch") && providerInfo?.searchConfig) {
        if (isEnabled(outputAlias, "search") || isEnabled(staticAlias, "search") || isEnabled(providerId, "search")) {
          models.push({
            id: `${outputAlias}/search`,
            object: "model",
            kind: "webSearch",
            owned_by: outputAlias,
          });
        }
      }
      if (kindFilter.includes("webFetch") && providerInfo?.fetchConfig) {
        if (isEnabled(outputAlias, "fetch") || isEnabled(staticAlias, "fetch") || isEnabled(providerId, "fetch")) {
          models.push({
            id: `${outputAlias}/fetch`,
            object: "model",
            kind: "webFetch",
            owned_by: outputAlias,
          });
        }
      }
    }
  }

  const dedupedModels = [];
  const seenModelIds = new Set();
  for (const model of models) {
    if (!model?.id || seenModelIds.has(model.id)) continue;
    seenModelIds.add(model.id);
    dedupedModels.push(model);
  }

  return dedupedModels;
}

async function fetchSuggestedModelIds(fetcher) {
  if (!fetcher?.url || !fetcher?.type) return [];
  const filter = SUGGESTED_MODEL_FILTERS[fetcher.type];
  if (!filter) return [];

  try {
    const response = await fetch(fetcher.url, { cache: "no-store", signal: AbortSignal.timeout(8000) });
    if (!response.ok) return [];
    const data = await response.json();
    const rawModels = parseOpenAIStyleModels(data);
    return Array.from(
      new Set(
        filter(Array.isArray(rawModels) ? rawModels : [])
          .filter((modelId) => typeof modelId === "string" && modelId.trim() !== ""),
      ),
    );
  } catch {
    return [];
  }
}

function getModelDisplayName(modelId, providerModels, customModels = [], aliasNamesByModelId = new Map()) {
  const staticModel = providerModels.find((model) => model.id === modelId);
  if (staticModel?.name) return staticModel.name;

  const customModel = customModels.find((model) => model.id === modelId);
  if (customModel?.name) return customModel.name;

  return aliasNamesByModelId.get(modelId) || modelId;
}

function getProviderDisplay(providerId, connection, outputAlias) {
  const providerInfo = AI_PROVIDERS[providerId] || {};
  return {
    id: providerId,
    alias: outputAlias,
    name: connection?.providerSpecificData?.nodeName || connection?.name || providerInfo.name || providerId,
    color: providerInfo.color || "#6b7280",
    textIcon: providerInfo.textIcon || outputAlias?.slice(0, 2).toUpperCase() || "AI",
    authType: connection?.authType || (providerInfo.noAuth ? "none" : "unknown"),
    apiType: connection?.providerSpecificData?.apiType,
  };
}

export async function buildModelManagementCatalog() {
  const dashboardProviderIds = await getDashboardModelsProviderIds();
  let connections = [];
  try {
    connections = await getProviderConnections();
    connections = connections.filter((connection) => connection.isActive !== false);
    connections = addNoAuthConnections(connections);
  } catch (error) {
    console.log("Could not fetch providers for model catalog:", error);
  }
  const savedModels = await loadSavedCatalogModels(connections);

  let customModels = [];
  try {
    customModels = await getCustomModels();
  } catch (error) {
    console.log("Could not fetch custom models");
  }

  let modelAliases = {};
  try {
    modelAliases = await getModelAliases();
  } catch (error) {
    console.log("Could not fetch model aliases");
  }

  let enabledByAlias = {};
  try {
    enabledByAlias = await getEnabledModels();
  } catch (error) {
    console.log("Could not fetch enabled models");
  }

  let enabledProviders = {};
  try {
    enabledProviders = await getEnabledProviders();
  } catch (error) {
    console.log("Could not fetch enabled providers");
  }

  const providers = [];
  const seenAliases = new Set();

  for (const conn of connections) {
    const providerId = conn.provider;
    if (!dashboardProviderIds.has(providerId)) continue;

    const staticAlias = PROVIDER_ID_TO_ALIAS[providerId] || providerId;
    const outputAlias = (
      conn?.providerSpecificData?.prefix
      || getProviderAlias(providerId)
      || staticAlias
    ).trim();

    // Each unique alias maps to its own routing prefix; skip duplicates.
    if (seenAliases.has(outputAlias)) continue;
    seenAliases.add(outputAlias);
    const providerModels = PROVIDER_MODELS[staticAlias] || [];
    const providerInfo = AI_PROVIDERS[providerId] || {};
    const providerDisabled = !isProviderEnabled(enabledProviders, outputAlias, staticAlias, providerId);
    let enabledModels = conn?.providerSpecificData?.enabledModels;
    // Same pooling as the /v1 list: this loop keeps only the first connection
    // per alias, so deployments pooled on later Azure connections would never
    // show up here to be enabled.
    if (providerId === "azure") {
      const pooledModels = connections.filter((connection) => connection.provider === providerId)
        .flatMap((connection) => getAzureDeploymentPool(connection.providerSpecificData));
      enabledModels = [...(Array.isArray(enabledModels) ? enabledModels : []), ...pooledModels];
    }
    const hasExplicitEnabledModels = Array.isArray(enabledModels) && enabledModels.length > 0;
    const isCompatibleProvider =
      isOpenAICompatibleProvider(providerId) || isAnthropicCompatibleProvider(providerId);

    let rawModelIds = hasExplicitEnabledModels
      ? Array.from(
          new Set(
            enabledModels.filter(
              (modelId) => typeof modelId === "string" && modelId.trim() !== "",
            ),
          ),
        )
      : providerModels.map((model) => model.id);

    if (rawModelIds.length === 0 && providerInfo?.modelsFetcher && !savedModels[providerId]?.length) {
      rawModelIds = await fetchSuggestedModelIds(providerInfo.modelsFetcher);
    }

    if (isCompatibleProvider && rawModelIds.length === 0 && !UPSTREAM_CONNECTION_RE.test(providerId)) {
      rawModelIds = await fetchCompatibleModelIds(selectCompatibleAccount(connections, providerId));
    }

    // Same source as /v1/models, so the models offered here are the ones it lists.
    const liveSource = liveCatalogSource(providerId, conn, savedModels);
    if (liveSource && !hasExplicitEnabledModels) {
      try {
        const live = await liveSource(conn);
        if (live?.models?.length) {
          rawModelIds = live.models.map((model) => model.id);
        }
      } catch (error) {
        console.log(`Live model fetch failed for ${providerId}: ${error?.message || error}`);
      }
    }

    const normalizeModelId = (modelId) => {
      if (typeof modelId !== "string") return "";
      if (modelId.startsWith(`${outputAlias}/`)) return modelId.slice(outputAlias.length + 1);
      if (modelId.startsWith(`${staticAlias}/`)) return modelId.slice(staticAlias.length + 1);
      if (modelId.startsWith(`${providerId}/`)) return modelId.slice(providerId.length + 1);
      return modelId;
    };

    const modelIds = rawModelIds
      .map(normalizeModelId)
      .filter((modelId) => typeof modelId === "string" && modelId.trim() !== "");

    const providerCustomModels = customModels.filter((model) => {
      if (!model?.id) return false;
      const alias = model.providerAlias;
      return alias === staticAlias || alias === outputAlias || alias === providerId;
    });

    const customModelIds = providerCustomModels
      .map((model) => String(model.id).trim())
      .filter((modelId) => modelId !== "");

    const aliasNamesByModelId = new Map();
    const aliasModelIds = Object.entries(modelAliases || {})
      .filter(([, fullModel]) => {
        if (typeof fullModel !== "string" || !fullModel.includes("/")) return false;
        return (
          fullModel.startsWith(`${outputAlias}/`) ||
          fullModel.startsWith(`${staticAlias}/`) ||
          fullModel.startsWith(`${providerId}/`)
        );
      })
      .map(([aliasName, fullModel]) => {
        const modelId = normalizeModelId(fullModel);
        if (modelId) aliasNamesByModelId.set(modelId, aliasName);
        return modelId;
      })
      .filter((modelId) => typeof modelId === "string" && modelId.trim() !== "");

    const byId = new Map();
    const addModel = ({ id, name, type = LLM_KIND, source = "provider" }) => {
      const modelId = normalizeModelId(id);
      if (!modelId || byId.has(modelId)) return;
      const disabled = !(
        isModelEnabled(enabledByAlias, outputAlias, modelId) ||
        isModelEnabled(enabledByAlias, staticAlias, modelId) ||
        isModelEnabled(enabledByAlias, providerId, modelId)
      );
      byId.set(modelId, {
        id: modelId,
        clientId: `${outputAlias}/${modelId}`,
        name: name || getModelDisplayName(modelId, providerModels, providerCustomModels, aliasNamesByModelId),
        type,
        source,
        disabled,
      });
    };

    for (const modelId of Array.from(new Set([...modelIds, ...customModelIds, ...aliasModelIds]))) {
      const staticModel = providerModels.find((model) => model.id === modelId);
      const kind = staticModel ? modelKind(staticModel) : inferKindFromUnknownModelId(modelId);
      addModel({
        id: modelId,
        name: getModelDisplayName(modelId, providerModels, providerCustomModels, aliasNamesByModelId),
        type: kind,
        source: staticModel ? "provider" : "custom",
      });
    }

    if (Array.isArray(providerInfo?.ttsConfig?.models)) {
      for (const model of providerInfo.ttsConfig.models) {
        if (model?.id) addModel({ id: model.id, name: model.name, type: "tts", source: "provider-config" });
      }
    }

    if (Array.isArray(providerInfo?.sttConfig?.models)) {
      for (const model of providerInfo.sttConfig.models) {
        if (model?.id) addModel({ id: model.id, name: model.name, type: "stt", source: "provider-config" });
      }
    }

    if (Array.isArray(providerInfo?.embeddingConfig?.models)) {
      for (const model of providerInfo.embeddingConfig.models) {
        if (model?.id) addModel({ id: model.id, name: model.name, type: "embedding", source: "provider-config" });
      }
    }

    if (providerInfo?.searchConfig || providerInfo?.searchViaChat) {
      addModel({ id: "search", name: "Web Search", type: "webSearch", source: "provider-config" });
    }

    if (providerInfo?.fetchConfig) {
      addModel({ id: "fetch", name: "Web Fetch", type: "webFetch", source: "provider-config" });
    }

    const models = Array.from(byId.values()).sort((a, b) => {
      if (a.disabled !== b.disabled) return Number(a.disabled) - Number(b.disabled);
      return a.clientId.localeCompare(b.clientId);
    });

    if (models.length > 0) {
      const modelDisabledCount = models.filter((model) => model.disabled).length;
      providers.push({
        provider: {
          ...getProviderDisplay(providerId, conn, outputAlias),
          disabled: providerDisabled,
          totalModels: models.length,
          disabledModels: modelDisabledCount,
          enabledModels: providerDisabled ? 0 : models.length - modelDisabledCount,
        },
        models,
      });
    }
  }

  providers.sort((a, b) => a.provider.name.localeCompare(b.provider.name));

  return {
    providers,
    enabled: enabledByAlias,
    enabledProviders,
    totals: {
      providers: providers.length,
      models: providers.reduce((sum, group) => sum + group.models.length, 0),
      disabled: providers.reduce(
        (sum, group) => sum + group.models.filter((model) => model.disabled).length,
        0,
      ),
      disabledProviders: providers.filter((group) => group.provider.disabled).length,
      enabledModels: providers.reduce((sum, group) => sum + group.provider.enabledModels, 0),
    },
  };
}

/**
 * Handle CORS preflight
 */
export async function OPTIONS() {
  return new Response(null, {
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "*",
    },
  });
}

/**
 * GET /v1/models - OpenAI compatible models list (LLM/chat models only by default).
 * For other capabilities use /v1/models/{kind} (image, tts, stt, embedding, image-to-text, web).
 */
export async function GET(request) {
  try {
    // Detect cross-instance recursive /models fetch (another 9router fetching our /models)
    const skipDynamicFetch = request?.headers?.get(INTERNAL_MODELS_FETCH_HEADER) === "1";
    const data = await filterModelsListForKey(
      await getKeyAccessContext(request),
      await buildModelsList([LLM_KIND], { skipDynamicFetch })
    );
    return Response.json({ object: "list", data }, {
      headers: { "Access-Control-Allow-Origin": "*" },
    });
  } catch (error) {
    console.log("Error fetching models:", error);
    return Response.json(
      { error: { message: error.message, type: "server_error" } },
      { status: 500 }
    );
  }
}
