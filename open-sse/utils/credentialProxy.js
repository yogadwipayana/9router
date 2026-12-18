// Proxy options for calls made on behalf of one connection outside an executor
// request (token refreshes). Callers that resolved the proxy themselves pass it as
// `credentials.proxyOptions`; request-time credentials carry the resolved fields in
// providerSpecificData.
export function proxyOptionsFromCredentials(credentials) {
  if (credentials?.proxyOptions !== undefined) return credentials.proxyOptions;
  const psd = credentials?.providerSpecificData;
  if (!psd) return null;
  return toProxyOptions(psd, psd.connectionProxyPoolId);
}

// Same shape chatCore builds. Returns null when the connection has no proxy at all,
// so env-level proxies keep applying.
export function toProxyOptions(config, proxyPoolId = config?.proxyPoolId) {
  const options = {
    connectionProxyEnabled: config?.connectionProxyEnabled === true,
    connectionProxyUrl: config?.connectionProxyUrl || "",
    connectionNoProxy: config?.connectionNoProxy || "",
    vercelRelayUrl: config?.vercelRelayUrl || "",
    proxyPoolId: proxyPoolId || null,
    strictProxy: config?.strictProxy === true,
  };
  const configured = (options.connectionProxyEnabled && options.connectionProxyUrl)
    || options.vercelRelayUrl
    || (options.strictProxy && options.proxyPoolId);
  return configured ? options : null;
}
