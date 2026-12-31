import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { getSettings, getApiKeyAccessState } from "@/lib/localDb";
import { getConsistentMachineId } from "@/shared/utils/machineId";
import { verifyDashboardAuthToken } from "@/lib/auth/dashboardSession";
import { formatApiKeyAccessError, getApiKeyAccessStatus } from "@/shared/utils/apiKeyAccess.js";
import { hasTrustedPeerHeaders } from "@/lib/auth/trustedPeer";

const CLI_TOKEN_HEADER = "x-9r-cli-token";
const CLI_TOKEN_SALT = "9r-cli-auth";

let cachedCliToken = null;
async function getCliToken() {
  if (!cachedCliToken) cachedCliToken = await getConsistentMachineId(CLI_TOKEN_SALT);
  return cachedCliToken;
}

export async function hasValidCliToken(request) {
  const token = request.headers.get(CLI_TOKEN_HEADER);
  if (!token) return false;
  const provided = Buffer.from(token);
  const expected = Buffer.from(await getCliToken());
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

// Public API paths — no auth required (LLM API has its own key auth inside handler).
const PUBLIC_API_PATHS = [
  "/api/health",
  "/api/init",
  "/api/locale",
  "/api/auth/login",
  "/api/auth/logout",
  "/api/auth/status",
  "/api/auth/oidc",
  "/api/auth/saml",
  "/api/version",
  "/api/settings/require-login",
];

// Public top-level prefixes (LLM API endpoints with their own API key auth).
// Keep root-level rewrites here too: middleware runs before Next.js rewrites.
const PUBLIC_PREFIXES = ["/v1", "/v1beta", "/api/v1", "/api/v1beta", "/codex", "/responses"];
const PUBLIC_ADMIN_PREFIXES = ["/v1/admin", "/api/v1/admin"];
const PUBLIC_API_CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "*",
};

// Always require JWT token regardless of requireLogin setting
const ALWAYS_PROTECTED = [
  "/api/shutdown",
  "/api/settings/database",
  "/api/version/shutdown",
  "/api/version/update",
  "/api/oauth/cursor/auto-import",
  "/api/oauth/kiro/auto-import",
  "/api/oauth/xiaomi-mimo/auto-import",
  "/api/oauth/zed/auto-import",
  "/api/oauth/commandcode/auto-import",
  // CLI-tool settings routes write a live dashboard API key into host config
  // files and their GET handlers read those files back, so they must never be
  // anonymous even when requireLogin is disabled. The CLI launcher sends
  // x-9r-cli-token, which this list accepts, so `9router` keeps working.
  "/api/cli-tools",
  // web-login drives a headed browser on the host and harvests the live
  // session cookies of an already-signed-in Chrome profile, then writes them
  // into a connection credential. Same class as the oauth auto-import routes:
  // never anonymous, even when requireLogin is disabled.
  "/api/providers/web-login",
  "/api/oauth/minimax-code/lease",
  "/api/oauth/minimax-code-global/lease",
];

// Require auth, but allow through if requireLogin is disabled
const PROTECTED_API_PATHS = [
  "/api/settings",
  "/api/users",
  "/api/keys",
  "/api/providers",
  "/api/provider-nodes",
  "/api/proxy-pools",
  "/api/combos",
  "/api/models",
  "/api/usage",
  "/api/oauth",
  "/api/cloud",
  "/api/media-providers",
  "/api/pricing",
  "/api/tags",
  "/api/cli-tools",
  "/api/mcp",
  "/api/translator",
  "/api/tunnel",
];

// Routes that spawn child processes or read host secrets — restrict to localhost.
const LOCAL_ONLY_PATHS = [
  // all-statuses imports cowork-settings' GET and calls it in-process, so the
  // middleware only ever sees this path; without it the local-only gate on
  // cowork-settings below is bypassable through the aggregator.
  "/api/cli-tools/all-statuses",
  "/api/cli-tools/cowork-settings",
  "/api/providers/web-login",
  "/api/cli-tools/antigravity-mitm",
  "/api/cli-tools/deepseek-harness-settings",
  "/api/cli-tools/managed/",
  "/api/mcp/",
  "/api/tunnel/tailscale-install",
  "/api/tunnel/tailscale-enable",
  "/api/tunnel/tailscale-disable",
  "/api/tunnel/tailscale-check",
  "/api/tunnel/enable",
  "/api/tunnel/disable",
  "/api/oauth/cursor/auto-import",
  "/api/oauth/kiro/auto-import",
  "/api/oauth/xiaomi-mimo/auto-import",
  "/api/oauth/zed/auto-import",
  "/api/oauth/commandcode/auto-import",
  "/api/oauth/minimax-code/lease",
  "/api/oauth/minimax-code-global/lease",
  "/api/auth/reset-password",
  "/api/headroom/start",
  "/api/headroom/restart",
  "/api/headroom/stop",
  "/api/headroom/proxy",
];

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

// Accepts a Host header, a URL hostname or a raw socket address. Splitting on the first
// colon only works for IPv4 and would reduce every IPv6 form to "", so a dual-stack
// listener handing back ::ffff:127.0.0.1 would not read as loopback.
function isLoopbackHostname(h) {
  if (!h) return false;
  let name = String(h).trim().toLowerCase();
  if (name.startsWith("[")) {
    const end = name.indexOf("]");
    if (end === -1) return false;
    name = name.slice(1, end);
  } else if (name.indexOf(":") !== -1 && name.indexOf(":") === name.lastIndexOf(":")) {
    name = name.slice(0, name.indexOf(":"));
  }
  if (name.startsWith("::ffff:")) name = name.slice(7);
  return LOOPBACK_HOSTS.has(name);
}

function isLoopbackPeer(request) {
  if (hasTrustedPeerHeaders(request)) {
    return isLoopbackHostname(request.headers.get("x-9r-real-ip"));
  }
  // Bare `next dev` forks its server, so the wrapper never loads and no peer address
  // reaches us. Host is spoofable, so this stays confined to development.
  if (process.env.NODE_ENV === "development") {
    return isLoopbackHostname(request.headers.get("host"));
  }
  return false;
}

export function isLocalRequest(request) {
  // Stamped by custom-server.js when forwarding headers exist: request came through
  // a reverse proxy, so the loopback socket is the proxy hop, not the end-user.
  if (request.headers.get("x-9r-via-proxy")) return false;
  if (!isLoopbackPeer(request)) return false;
  const origin = request.headers.get("origin");
  if (origin) {
    try {
      if (!isLoopbackHostname(new URL(origin).hostname)) return false;
    } catch { return false; }
  }
  return true;
}

export function isLocalDashboardRequest(request) {
  if (!isLocalRequest(request)) return false;
  const host = request.headers.get("host");
  if (!isLoopbackHostname(host)) return false;
  const origin = request.headers.get("origin");
  if (!origin) return request.method === "GET";
  const site = request.headers.get("sec-fetch-site");
  if (site && site !== "same-origin") return false;
  const url = new URL(origin);
  return ["http:", "https:"].includes(url.protocol) && url.host === host.toLowerCase();
}

function isPublicLlmApi(pathname) {
  return PUBLIC_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

function isExternalAdminApi(pathname) {
  return PUBLIC_ADMIN_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

function extractApiKey(request) {
  const authHeader = request.headers.get("Authorization");
  if (authHeader?.startsWith("Bearer ")) return authHeader.slice(7);
  const apiKeyHeader = request.headers.get("x-api-key");
  if (apiKeyHeader) return apiKeyHeader;
  const googleApiKeyHeader = request.headers.get("x-goog-api-key");
  if (googleApiKeyHeader) return googleApiKeyHeader;
  return request.nextUrl.searchParams?.get("key") || null;
}

async function hasValidApiKey(request) {
  return (await getApiKeyAccessForRequest(request)).valid;
}

async function getApiKeyAccessForRequest(request) {
  const apiKey = extractApiKey(request);
  if (!apiKey) return { valid: false, reason: "missing" };
  return await getApiKeyAccessState(apiKey);
}

function getApiKeyAccessError(state) {
  return formatApiKeyAccessError(state, { fallback: "API key required" });
}

async function canAccessPublicLlmApi(request) {
  return await hasValidApiKey(request);
}

// Shared with route handlers that only touch host credentials on some branches
// (e.g. /api/usage for MiniMax desktop leases), so they can apply the
// LOCAL_ONLY_PATHS gate to that branch alone.
export async function canAccessLocalOnlyRoute(request) {
  if (await hasValidCliToken(request)) return true;
  // Browser on host: loopback Host + Origin (blocks tunnel/CSRF) + auth (JWT or requireLogin=false)
  if (isLocalRequest(request) && await isAuthenticated(request)) return true;
  return false;
}

export async function hasValidDashboardToken(request) {
  const token = request.cookies?.get("auth_token")?.value;
  return await verifyDashboardAuthToken(token);
}

// Read settings directly from DB to avoid self-fetch deadlock in proxy
async function loadSettings() {
  try {
    return await getSettings();
  } catch {
    return null;
  }
}

async function isAuthenticated(request) {
  if (await hasValidDashboardToken(request)) return true;
  const settings = await loadSettings();
  if (settings && settings.requireLogin === false) return true;
  return false;
}

export async function requireDashboardApiAccess(request, headers) {
  if (await hasValidCliToken(request) || await isAuthenticated(request)) return null;
  return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers });
}

export function isHeadroomInstallLog(request) {
  const url = request.nextUrl ?? new URL(request.url);
  return url.searchParams.get("log") === "1";
}

export async function requireHeadroomExtrasAccess(request) {
  const headers = { "Cache-Control": "no-store" };
  const readOnly = request.method === "GET" || request.method === "HEAD";
  if (readOnly && !isHeadroomInstallLog(request)) return requireDashboardApiAccess(request, headers);

  const site = request.headers.get("sec-fetch-site");
  if ((!site || site === "same-origin") && isLocalDashboardRequest(request)) {
    return requireDashboardApiAccess(request, headers);
  }
  if (!site && !request.headers.get("origin") && isLocalRequest(request) && await hasValidCliToken(request)) return null;
  return NextResponse.json({ error: "Manage Headroom packages on the 9Router host." }, { status: 403, headers });
}

// Second check inside the desktop auto-import handlers; proxy() gates the same
// paths through LOCAL_ONLY_PATHS and ALWAYS_PROTECTED.
export async function requireLocalAutoImport(request) {
  const headers = { "Cache-Control": "no-store" };
  if (!request || !isLocalRequest(request)) {
    return NextResponse.json(
      { found: false, error: "Auto-import is only available on the machine running 9Router." },
      { status: 403, headers }
    );
  }
  // The response carries credentials read from the host. Same rule as
  // ALWAYS_PROTECTED: never anonymous, even when requireLogin is disabled.
  if (await hasValidCliToken(request) || await hasValidDashboardToken(request)) return null;
  return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers });
}

function isPublicApi(pathname) {
  if (isPublicLlmApi(pathname)) return true;
  return PUBLIC_API_PATHS.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

// Shared with src/proxy.js — the mimo login branch must respect dashboard auth.
export { isAuthenticated };

export const __test__ = {
  isLocalRequest,
  isPublicLlmApi,
  isExternalAdminApi,
  extractApiKey,
  canAccessPublicLlmApi,
  canAccessLocalOnlyRoute,
};

export async function proxy(request) {
  // Next.js routes on the DECODED path (route-matcher / filesystem both
  // decodeURIComponent), but the lists below match with startsWith on the raw
  // pathname. Decode first so e.g. "/api/settings/databas%65" cannot dodge a
  // gate here yet still resolve to the real handler. Reject malformed escapes.
  let pathname;
  try {
    pathname = decodeURIComponent(request.nextUrl.pathname);
  } catch {
    return NextResponse.json({ error: "Bad request" }, { status: 400 });
  }

  if (pathname === "/api/headroom/extras") {
    return (await requireHeadroomExtrasAccess(request)) ?? NextResponse.next();
  }

  // Local-only gate for spawn-capable / host-secret routes.
  if (LOCAL_ONLY_PATHS.some((p) => pathname.startsWith(p))) {
    if (!(await canAccessLocalOnlyRoute(request))) {
      return NextResponse.json({ error: "Local only: CLI token required" }, { status: 403 });
    }
  }

  // Always protected - require valid JWT or local CLI token (machineId-based)
  if (ALWAYS_PROTECTED.some((p) => pathname.startsWith(p))) {
    if (await hasValidCliToken(request) || await hasValidDashboardToken(request))
      return NextResponse.next();
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  if (isExternalAdminApi(pathname)) {
    return NextResponse.next();
  }

  if (isPublicLlmApi(pathname)) {
    if (request.method === "OPTIONS") {
      return new NextResponse(null, { status: 204, headers: PUBLIC_API_CORS_HEADERS });
    }
    const apiKeyState = await getApiKeyAccessForRequest(request);
    if (apiKeyState.valid) return NextResponse.next();
    return NextResponse.json(
      { error: getApiKeyAccessError(apiKeyState) },
      { status: getApiKeyAccessStatus(apiKeyState), headers: PUBLIC_API_CORS_HEADERS }
    );
  }

  // Deny-by-default for /api/* — public allow-list bypasses, everything else requires auth.
  if (pathname.startsWith("/api/")) {
    if (isPublicApi(pathname)) return NextResponse.next();
    return (await requireDashboardApiAccess(request)) ?? NextResponse.next();
  }

  // Protect all dashboard routes
  if (pathname.startsWith("/dashboard")) {
    let requireLogin = true;
    let tunnelDashboardAccess = true;

    try {
      const settings = await loadSettings();
      if (settings) {
        requireLogin = settings.requireLogin !== false;
        tunnelDashboardAccess = settings.tunnelDashboardAccess === true;

        // Block tunnel/tailscale access if disabled (redirect to login)
        if (!tunnelDashboardAccess) {
          const host = (request.headers.get("host") || "").split(":")[0].toLowerCase();
          const tunnelHost = settings.tunnelUrl ? new URL(settings.tunnelUrl).hostname.toLowerCase() : "";
          const tailscaleHost = settings.tailscaleUrl ? new URL(settings.tailscaleUrl).hostname.toLowerCase() : "";
          if ((tunnelHost && host === tunnelHost) || (tailscaleHost && host === tailscaleHost)) {
            return NextResponse.redirect(new URL("/login", request.url));
          }
        }
      }
    } catch {
      // On error, keep defaults (require login, block tunnel)
    }

    // If login not required, allow through
    if (!requireLogin) return NextResponse.next();

    // Verify JWT token
    const token = request.cookies.get("auth_token")?.value;
    if (token) {
      if (await verifyDashboardAuthToken(token)) {
        return NextResponse.next();
      } else {
        return NextResponse.redirect(new URL("/login", request.url));
      }
    }

    return NextResponse.redirect(new URL("/login", request.url));
  }

  // Redirect / to /dashboard if logged in, or /dashboard if it's the root
  if (pathname === "/") {
    return NextResponse.redirect(new URL("/dashboard", request.url));
  }

  return NextResponse.next();
}
