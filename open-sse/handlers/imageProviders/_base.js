// Shared helpers for image provider adapters

import { fetchPublic } from "../../../src/shared/utils/ssrfGuard.js";

export const POLL_INTERVAL_MS = 1500;
export const POLL_TIMEOUT_MS = 120000;

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Map OpenAI size to provider-specific aspect ratio
export function sizeToAspectRatio(size) {
  if (!size || typeof size !== "string") return "1:1";
  const map = {
    "1024x1024": "1:1",
    "1024x1792": "9:16",
    "1792x1024": "16:9",
    "1024x1536": "2:3",
    "1536x1024": "3:2",
  };
  return map[size] || "1:1";
}

// Fetch URL → base64 (for providers returning image URLs)
export async function urlToBase64(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Failed to fetch image: ${res.status}`);
  const buf = await res.arrayBuffer();
  return Buffer.from(buf).toString("base64");
}

const CLIENT_IMAGE_MAX_BYTES = 20 * 1024 * 1024;
const CLIENT_IMAGE_TIMEOUT_MS = 30 * 1000;

// Fetch a URL the CLIENT supplied (an image-to-image source) → base64. Unlike
// urlToBase64 (provider-returned URLs, which may point at a self-hosted endpoint),
// the target here is caller-chosen: public hosts only with every redirect re-checked,
// a bounded download and a timeout.
export async function clientUrlToBase64(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CLIENT_IMAGE_TIMEOUT_MS);
  try {
    const res = await fetchPublic(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`Failed to fetch image: ${res.status}`);
    const tooLarge = () => new Error(`Failed to fetch image: larger than ${CLIENT_IMAGE_MAX_BYTES} bytes`);
    const declared = Number(res.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > CLIENT_IMAGE_MAX_BYTES) {
      await res.body?.cancel?.().catch(() => {});
      throw tooLarge();
    }
    if (!res.body) return "";
    const chunks = [];
    let total = 0;
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > CLIENT_IMAGE_MAX_BYTES) {
        await reader.cancel().catch(() => {});
        throw tooLarge();
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks).toString("base64");
  } finally {
    clearTimeout(timer);
  }
}

const isTokenCount = (value) => Number.isSafeInteger(value) && value >= 0;

// Keep the original payload for API responses, but persist only verified counters.
export function readImageUsage(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const input = raw.input_tokens ?? raw.prompt_tokens ?? raw.promptTokenCount;
  const output = raw.output_tokens ?? raw.completion_tokens ?? raw.candidatesTokenCount;
  if (!isTokenCount(input) || !isTokenCount(output)) return null;

  const tokens = { prompt_tokens: input, completion_tokens: output };
  const total = raw.total_tokens ?? raw.totalTokenCount ?? (input + output);
  const cached = raw.input_tokens_details?.cached_tokens ?? raw.prompt_tokens_details?.cached_tokens ?? raw.cachedContentTokenCount;
  const reasoning = raw.output_tokens_details?.reasoning_tokens ?? raw.completion_tokens_details?.reasoning_tokens ?? raw.thoughtsTokenCount;
  if (isTokenCount(total)) tokens.total_tokens = total;
  if (isTokenCount(cached)) tokens.cached_tokens = cached;
  if (isTokenCount(reasoning)) tokens.reasoning_tokens = reasoning;
  return { reported: raw, tokens };
}

export function nowSec() {
  return Math.floor(Date.now() / 1000);
}
