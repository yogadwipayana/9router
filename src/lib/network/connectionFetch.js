import { proxyAwareFetch } from "open-sse/utils/proxyFetch.js";
import { toProxyOptions } from "open-sse/utils/credentialProxy.js";
import { resolveConnectionProxyConfig } from "./connectionProxy.js";

// fetch() bound to a connection's own proxy settings, strict pools included.
export async function createConnectionFetch(connection) {
  const proxyOptions = toProxyOptions(await resolveConnectionProxyConfig(connection?.providerSpecificData || {}));
  return (url, init) => proxyAwareFetch(url, init, proxyOptions);
}
