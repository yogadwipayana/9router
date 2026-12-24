// Header filter injected verbatim into every deployed relay (Cloudflare, Vercel,
// Deno, Netlify). Hosting platforms add the caller's address and their own request
// metadata to each incoming request; a relay that forwarded them would hand the
// upstream provider the 9Router server's real IP, which a relay pool exists to hide.
// Hop-by-hop headers and the relay's own routing headers never go upstream either.
const DROP_HEADERS = [
  "host", "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade", "content-length",
  "x-relay-target", "x-relay-path",
  "forwarded", "via", "x-real-ip", "true-client-ip", "x-client-ip", "client-ip",
  "x-cluster-client-ip", "fastly-client-ip", "fly-client-ip", "x-original-forwarded-for",
  "x-envoy-external-address", "x-amzn-trace-id", "x-country", "x-language",
  "cf-connecting-ip", "cf-connecting-ipv6", "cf-pseudo-ipv4", "cf-ipcountry", "cf-ray",
  "cf-visitor", "cf-worker", "cf-ew-via",
];
const DROP_PREFIXES = ["x-forwarded-", "x-vercel-", "x-nf-", "x-bb-", "x-deno-"];

// extraPrefixes: platform-wide prefixes one relay may drop on top (Cloudflare: "cf-").
export function relayHeaderFilterSource(extraPrefixes = []) {
  return `const RELAY_DROP_HEADERS = new Set(${JSON.stringify(DROP_HEADERS)});
const RELAY_DROP_PREFIXES = ${JSON.stringify([...DROP_PREFIXES, ...extraPrefixes])};
function relayForwardable(name) {
  const lower = String(name).toLowerCase();
  return !RELAY_DROP_HEADERS.has(lower) && !RELAY_DROP_PREFIXES.some((prefix) => lower.startsWith(prefix));
}
`;
}
