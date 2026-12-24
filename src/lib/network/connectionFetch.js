import { proxyAwareFetch } from "open-sse/utils/proxyFetch.js";
import { toProxyOptions } from "open-sse/utils/credentialProxy.js";
import { resolveConnectionProxyConfig } from "./connectionProxy.js";

// fetch() bound to a connection's own proxy settings, strict pools included.
// An unreadable proxy setting fails closed: going direct would send the account's
// credentials from the server's own address.
export async function createConnectionFetch(connection) {
  const config = await resolveConnectionProxyConfig(connection?.providerSpecificData || {});
  if (config?.source === "error") {
    return () => Promise.reject(new Error("Could not resolve connection proxy"));
  }
  const proxyOptions = toProxyOptions(config);
  return (url, init) => proxyAwareFetch(url, init, proxyOptions);
}
