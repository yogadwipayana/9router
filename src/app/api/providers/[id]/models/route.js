import { NextResponse } from "next/server";
import { getProviderConnectionById } from "@/models";
import { isOpenAICompatibleProvider, isAnthropicCompatibleProvider, isHostedGatewayProvider } from "@/shared/constants/providers";
import { PROVIDERS } from "open-sse/config/providers.js";
import { createConnectionFetch } from "@/lib/network/connectionFetch.js";
import { supportsLiveCatalog } from "@/shared/utils/selectableModels";
import { withModelCapabilities, discoverConnectionModels } from "@/lib/modelCatalog/discovery";
import { getProviderCatalog } from "@/lib/modelCatalog/sync";

// Every lookup below carries the account's credentials, so it goes through the
// connection's own proxy (strict pools included) and is bounded in time.
const MODELS_FETCH_TIMEOUT_MS = 15_000;

/**
 * Hosted 9Router gateways (9router, 9capn, 9router-go) serve a live, per-key
 * catalog at their registry validateUrl. They have no synced catalog, so the
 * account's list is read on every GET (the dashboard re-reads instead of POST).
 */
async function listHostedGatewayModels(connection) {
  const url = PROVIDERS[connection.provider]?.validateUrl;
  if (!url) return { error: "Model listing unavailable for this connection", status: 400 };
  const token = connection.apiKey || connection.accessToken;
  if (!token) return { error: "No valid token found", status: 401 };

  const connectionFetch = await createConnectionFetch(connection);
  const response = await connectionFetch(url, {
    method: "GET",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${token}`,
    },
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(MODELS_FETCH_TIMEOUT_MS),
  });
  if (!response.ok) {
    return { error: `Failed to fetch models: ${response.status}`, status: response.status };
  }

  const data = await response.json();
  const rows = Array.isArray(data) ? data : data?.data || data?.models || [];
  const models = Array.isArray(rows)
    ? rows.filter((model) => typeof model?.id === "string" && model.id.trim())
    : [];
  return { models: withModelCapabilities(connection.provider, models) };
}

/**
 * GET /api/providers/[id]/models - Get models list from provider
 */
async function listModels({ params }, forceRefresh) {
  try {
    const { id } = await params;
    const connection = await getProviderConnectionById(id);

    if (!connection) {
      return NextResponse.json({ error: "Connection not found" }, { status: 404 });
    }

    if (connection.isActive === false || (forceRefresh && !supportsLiveCatalog(connection))) {
      return NextResponse.json({ error: "No active catalog for this account" }, { status: 400 });
    }

    if (isOpenAICompatibleProvider(connection.provider)) {
      const baseUrl = connection.providerSpecificData?.baseUrl;
      if (!baseUrl) {
        return NextResponse.json({ error: "No base URL configured for OpenAI compatible provider" }, { status: 400 });
      }
      const url = `${baseUrl.replace(/\/$/, "")}/models`;
      const connectionFetch = await createConnectionFetch(connection);
      const response = await connectionFetch(url, {
        method: "GET",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${connection.apiKey}`,
        },
        signal: AbortSignal.timeout(MODELS_FETCH_TIMEOUT_MS),
      });

      if (!response.ok) {
        // Status only: the upstream body can echo the key, and console output
        // is readable from the dashboard.
        console.warn(`Failed to fetch models from ${connection.provider}: HTTP ${response.status}`);
        return NextResponse.json(
          { error: `Failed to fetch models: ${response.status}` },
          { status: response.status }
        );
      }

      const data = await response.json();
      const models = data.data || data.models || [];

      return NextResponse.json({
        provider: connection.provider,
        connectionId: connection.id,
        models: withModelCapabilities(connection.provider, models)
      });
    }

    if (isAnthropicCompatibleProvider(connection.provider)) {
      let baseUrl = connection.providerSpecificData?.baseUrl;
      if (!baseUrl) {
        return NextResponse.json({ error: "No base URL configured for Anthropic compatible provider" }, { status: 400 });
      }

      baseUrl = baseUrl.replace(/\/$/, "");
      if (baseUrl.endsWith("/messages")) {
        baseUrl = baseUrl.slice(0, -9);
      }

      const url = `${baseUrl}/models`;
      const connectionFetch = await createConnectionFetch(connection);
      const response = await connectionFetch(url, {
        method: "GET",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": connection.apiKey,
          "anthropic-version": "2023-06-01",
          "Authorization": `Bearer ${connection.apiKey}`
        },
        signal: AbortSignal.timeout(MODELS_FETCH_TIMEOUT_MS),
      });

      if (!response.ok) {
        console.warn(`Failed to fetch models from ${connection.provider}: HTTP ${response.status}`);
        return NextResponse.json(
          { error: `Failed to fetch models: ${response.status}` },
          { status: response.status }
        );
      }

      const data = await response.json();
      const models = data.data || data.models || [];

      return NextResponse.json({
        provider: connection.provider,
        connectionId: connection.id,
        models: withModelCapabilities(connection.provider, models)
      });
    }

    let result;
    if (isHostedGatewayProvider(connection.provider)) {
      result = await listHostedGatewayModels(connection);
    } else if (supportsLiveCatalog(connection)) {
      result = await getProviderCatalog(connection.provider, forceRefresh);
    } else {
      result = await discoverConnectionModels(connection);
    }
    if (result.error) return NextResponse.json({ error: result.error }, { status: result.status || 502 });
    const { provider } = connection;
    const prefix = ["nous", "qoder", "qoder-cn"].includes(provider);
    return NextResponse.json({
      provider, connectionId: id,
      models: prefix ? result.models.map((model) => ({ ...model, id: `${provider}/${model.id}` })) : result.models,
      syncedAt: result.syncedAt,
      unsaved: result.unsaved,
      warning: result.warning,
    });
  } catch (error) {
    console.warn("Failed to fetch provider models", error.name);
    return NextResponse.json({ error: "Failed to fetch provider models" }, { status: 500 });
  }
}

export function GET(request, context) {
  return listModels(context, false);
}

export function POST(request, context) {
  return listModels(context, true);
}
