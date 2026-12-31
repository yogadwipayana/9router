import { NextResponse } from "next/server";
import { getModelAliases, setModelAlias, getCustomModels, getProviderNodes } from "@/models";
import { getEnabledModels, getEnabledProviders, isProviderEnabled } from "@/lib/disabledModelsDb";
import { fetchOpencodeLiveModels, openCodeFreeLimits } from "@/app/api/providers/suggested-models/filters.js";
import openCode from "open-sse/providers/registry/opencode.js";
import { AI_MODELS } from "@/shared/constants/models";
import { getProviderAlias, ALIAS_TO_ID } from "@/shared/constants/providers";
import { buildModelManagementCatalog } from "@/app/api/v1/models/route.js";
import { getCapabilitiesForModel } from "open-sse/providers/capabilities.js";
import { getThinkingLevels } from "open-sse/providers/thinkingLevels.js";

// The dashboard stores enablement under the UI alias or the provider id, and for
// compatible nodes under the node's prefix.
async function getNodePrefixes() {
  try {
    return new Map((await getProviderNodes()).map((node) => [node.id, node.prefix]));
  } catch {
    return new Map();
  }
}

// GET /api/models - Get models with aliases
export async function GET(request) {
  try {
    const { searchParams } = new URL(request.url);
    if (searchParams.get("view") === "management") {
      const catalog = await buildModelManagementCatalog();
      return NextResponse.json(catalog);
    }

    const modelAliases = await getModelAliases();
    const [enabledModels, enabledProviders, nodePrefixes] = await Promise.all([
      getEnabledModels(),
      getEnabledProviders(),
      getNodePrefixes(),
    ]);
    // Fail closed, like /v1/models: a model is listed only when its provider is
    // switched on and the model itself is on that provider's allowlist.
    const allowlistFor = (provider) => {
      const providerId = ALIAS_TO_ID[provider] || provider;
      const keys = [provider, providerId, getProviderAlias(providerId), nodePrefixes.get(providerId)].filter(Boolean);
      if (!isProviderEnabled(enabledProviders, ...keys)) return [];
      return keys.flatMap((key) => (Array.isArray(enabledModels[key]) ? enabledModels[key] : []));
    };
    const allowlists = new Map();
    const isListed = (provider, modelId) => {
      if (!allowlists.has(provider)) allowlists.set(provider, new Set(allowlistFor(provider)));
      return allowlists.get(provider).has(modelId);
    };

    const freeAlias = getProviderAlias(openCode.id);
    // No request to the vendor while none of its models can be listed.
    const catalog = allowlistFor(openCode.id).length ? await fetchOpencodeLiveModels() : null;
    const live = new Map((catalog?.models || []).map((model) => [model.id, model]));
    const known = new Set(openCode.models.map((model) => model.id));
    const extra = [...live.values()].filter((model) => !known.has(model.id))
      .map(({ id, name }) => ({ provider: freeAlias, model: id, name }));
    const models = AI_MODELS.concat(extra)
      .filter((m) => isListed(m.provider, m.model))
      .map((m) => {
        const fullModel = `${m.provider}/${m.model}`;
        const providerAlias = getProviderAlias(m.provider) || m.provider;
        const routedModel = `${providerAlias}/${m.model}`;
        // Capability tables are keyed by provider *id* (`qoder`), while the
        // roster — and therefore `AI_MODELS` — is keyed by the UI alias (`qd`).
        // Looking the alias up misses every provider-scoped entry and falls
        // through to the name heuristics, which is why Qoder's models reported
        // vision:false and the "Add Vision Model" picker listed almost nothing.
        // Thinking levels are keyed the same way.
        const capsProvider = ALIAS_TO_ID[m.provider] || m.provider;
        const c = (capsProvider === openCode.id && live.get(m.model)?.capabilities)
          || getCapabilitiesForModel(capsProvider, m.model);
        const thinkingLevels = getThinkingLevels(capsProvider, m.model);
        return {
          ...m,
          fullModel,
          routedModel,
          alias: modelAliases[fullModel] || m.model,
          // Same per-model set /v1/models already publishes, so CLI-tool cards can
          // seed thinking levels instead of guessing them (Pi, opencode).
          ...(Array.isArray(thinkingLevels) && thinkingLevels.length > 0 ? { thinking_levels: thinkingLevels } : {}),
          caps: {
            vision: c.vision,
            search: c.search,
            reasoning: c.reasoning,
            contextWindow: c.contextWindow,
            maxOutput: c.maxOutput,
          },
        };
      });

    // Custom models ride along; their stored caps override the name heuristic.
    // A custom row whose provider alias routes to an already-listed model is a
    // pure shadow: the real entry wins (and is listed first), but this row would
    // land later with the same routedModel key and the client's last-write-wins
    // map then serves its thinner caps (a pre-registry "add custom model" row
    // stores {vision, reasoning} only — no contextWindow). Drop the shadow and
    // resolve the survivors' provider id, not the UI alias: the capability
    // tables are keyed by provider id, and an alias like `ocg` misses the
    // provider-scoped entries and falls back to the generic patterns.
    const seenFull = new Set(models.map((m) => m.fullModel));
    const seenRouted = new Set(models.map((m) => m.routedModel));
    const customModels = (await getCustomModels()).filter((m) => {
      if (!m?.id || (m.kind || m.type || "llm") !== "llm") return false;
      if (!isListed(m.providerAlias, m.id)) return false;
      const providerId = ALIAS_TO_ID[m.providerAlias] || m.providerAlias;
      if (providerId === openCode.id && seenRouted.has(`${freeAlias}/${m.id}`)) return false;
      if (seenRouted.has(`${m.providerAlias}/${m.id}`)) return false;
      return !seenFull.has(`${m.providerAlias}/${m.id}`);
    });
    for (const m of customModels) {
      const fullModel = `${m.providerAlias}/${m.id}`;
      const providerId = ALIAS_TO_ID[m.providerAlias] || m.providerAlias;
      const c = getCapabilitiesForModel(providerId, m.id);
      const thinkingLevels = getThinkingLevels(providerId, m.id);
      models.push({
        provider: m.providerAlias,
        model: m.id,
        name: m.name || m.id,
        fullModel,
        routedModel: fullModel,
        alias: modelAliases[fullModel] || m.id,
        ...(Array.isArray(thinkingLevels) && thinkingLevels.length > 0 ? { thinking_levels: thinkingLevels } : {}),
        caps: {
          vision: c.vision,
          search: c.search,
          reasoning: c.reasoning,
          contextWindow: c.contextWindow,
          maxOutput: c.maxOutput,
          ...(m.caps || {}),
          ...(providerId === openCode.id && openCodeFreeLimits(m.id, live.get(m.id))),
        },
      });
    }

    return NextResponse.json({ models });
  } catch (error) {
    console.log("Error fetching models:", error);
    return NextResponse.json({ error: "Failed to fetch models" }, { status: 500 });
  }
}

// PUT /api/models - Update model alias
export async function PUT(request) {
  try {
    const body = await request.json();
    const { model, alias } = body;

    if (!model || !alias) {
      return NextResponse.json({ error: "Model and alias required" }, { status: 400 });
    }

    const modelAliases = await getModelAliases();

    // Check if alias already exists for different model
    const existingModel = Object.entries(modelAliases).find(
      ([key, val]) => val === alias && key !== model
    );

    if (existingModel) {
      return NextResponse.json({ error: "Alias already in use" }, { status: 400 });
    }

    // Update alias
    await setModelAlias(model, alias);

    return NextResponse.json({ success: true, model, alias });
  } catch (error) {
    console.log("Error updating alias:", error);
    return NextResponse.json({ error: "Failed to update alias" }, { status: 500 });
  }
}
