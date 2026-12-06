// Model keys: standalone /v1 keys locked to an allow list of models/combos,
// limited by TOTAL TOKENS (not $) and by a lifetime that starts on first use.
// Pure helpers (no DB, no request objects), shared by the repo, the API routes
// and the dashboard.
import { KEY_ACCESS_MAX_ENTRIES, KEY_ACCESS_MAX_ENTRY_LENGTH } from "@/shared/constants/keyAccess.js";
import { normalizeAllowList } from "@/shared/utils/keyAccess.js";

export const MODEL_KEY_MAX_QUANTITY = 100;
// Upper bound for one key's token limit: far above any realistic grant, and
// well inside Number.MAX_SAFE_INTEGER so the BIGINT column round-trips exactly.
export const MODEL_KEY_MAX_TOKEN_LIMIT = 1_000_000_000_000;
export const MODEL_KEY_MAX_NAME_LENGTH = 120;
export const MODEL_KEY_MAX_NOTE_LENGTH = 500;

// The one wildcard a model key's allow list may hold: "any model or combo,
// including ones added later". Only the token limit and lifetime still apply.
// It means nothing for dashboard keys — their allow lists stay exact-match.
export const MODEL_KEY_ALLOW_ALL = "*";

/** True when a (normalized) model-key allow list grants every model. */
export function isModelKeyAllowAll(list) {
  return Array.isArray(list) && list.includes(MODEL_KEY_ALLOW_ALL);
}

const toCount = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

/**
 * Tokens one request charges against a model key: ALL input (fresh + cache read
 * + cache write) plus ALL output.
 *
 * Usage reaches saveRequestUsage canonicalized by chatCore (prompt_tokens is
 * cache-inclusive and carries `cached_tokens`), but other handlers pass raw
 * provider shapes. Claude-shaped usage reports cache_read/cache_creation
 * OUTSIDE input_tokens, so fold them in when the canonical `cached_tokens`
 * marker is absent — the same discriminator canonicalizeUsage() uses, so a
 * canonical entry is never double-counted.
 */
export function modelKeyTotalTokens(tokens) {
  if (!tokens || typeof tokens !== "object" || Array.isArray(tokens)) return 0;
  let prompt = toCount(tokens.prompt_tokens ?? tokens.input_tokens);
  if (
    tokens.cached_tokens === undefined &&
    (tokens.cache_read_input_tokens !== undefined || tokens.cache_creation_input_tokens !== undefined)
  ) {
    prompt += toCount(tokens.cache_read_input_tokens) + toCount(tokens.cache_creation_input_tokens);
  }
  const completion = toCount(tokens.completion_tokens ?? tokens.output_tokens);
  const sum = prompt + completion;
  // Some endpoints (e.g. embeddings) may only report a total.
  return Math.round(sum > 0 ? sum : toCount(tokens.total_tokens));
}

/**
 * Parse the stored allow list. Fails CLOSED: a model key is always restricted,
 * so a corrupt or unparsable column yields [] (the key can call nothing), never
 * "no restriction".
 */
export function parseModelKeyAllow(col) {
  if (Array.isArray(col)) return normalizeAllowList(col);
  if (typeof col !== "string" || !col) return [];
  try {
    return normalizeAllowList(JSON.parse(col));
  } catch {
    return [];
  }
}

/** Presentation-only status; the authoritative gate is the repo's access state. */
export function deriveModelKeyStatus(key, now = Date.now()) {
  if (!key) return "disabled";
  if (key.isActive === 0 || key.isActive === false) return "disabled";
  if (Number(key.tokensUsed || 0) >= Number(key.tokenLimit || 0)) return "exhausted";
  if (key.expiresAt && now >= new Date(key.expiresAt).getTime()) return "expired";
  return "active";
}

function optionalText(value, max, label) {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (typeof value !== "string") return { ok: false, error: `${label} must be a string` };
  const trimmed = value.trim();
  if (trimmed.length > max) return { ok: false, error: `${label} must be at most ${max} characters` };
  return { ok: true, value: trimmed || null };
}

/**
 * Validate a create request. Rejects rather than repairs (wrong types, empty or
 * oversized allow list, non-integer limits), like validateKeyAccessInput.
 * @returns {{ ok: true, value: object } | { ok: false, error: string }}
 */
export function validateModelKeyInput(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: "Request body must be an object" };
  }

  const tokenLimit = Number(body.tokenLimit);
  if (!Number.isSafeInteger(tokenLimit) || tokenLimit <= 0) {
    return { ok: false, error: "Token limit must be a whole number greater than zero" };
  }
  if (tokenLimit > MODEL_KEY_MAX_TOKEN_LIMIT) {
    return { ok: false, error: `Token limit must be at most ${MODEL_KEY_MAX_TOKEN_LIMIT}` };
  }

  const durationSeconds = Number(body.durationSeconds);
  if (!Number.isSafeInteger(durationSeconds) || durationSeconds <= 0) {
    return { ok: false, error: "Duration must be a whole number of seconds greater than zero" };
  }
  // INTEGER column.
  if (durationSeconds > 2_147_483_647) {
    return { ok: false, error: "Duration is too long" };
  }

  const count = body.count === undefined ? 1 : Number(body.count);
  if (!Number.isSafeInteger(count) || count < 1 || count > MODEL_KEY_MAX_QUANTITY) {
    return { ok: false, error: `Quantity must be between 1 and ${MODEL_KEY_MAX_QUANTITY}` };
  }

  const rawAllow = body.allowModels;
  if (!Array.isArray(rawAllow) || rawAllow.some((e) => typeof e !== "string")) {
    return { ok: false, error: "allowModels must be an array of strings" };
  }
  if (rawAllow.length > KEY_ACCESS_MAX_ENTRIES) {
    return { ok: false, error: `allowModels has more than ${KEY_ACCESS_MAX_ENTRIES} entries` };
  }
  if (rawAllow.some((e) => e.trim().length > KEY_ACCESS_MAX_ENTRY_LENGTH)) {
    return { ok: false, error: `allowModels entries must be at most ${KEY_ACCESS_MAX_ENTRY_LENGTH} characters` };
  }
  let allowModels = normalizeAllowList(rawAllow);
  if (allowModels.length === 0) {
    return { ok: false, error: "Pick at least one model or combo" };
  }
  // "All models" makes any other entry redundant; store the wildcard alone.
  if (isModelKeyAllowAll(allowModels)) allowModels = [MODEL_KEY_ALLOW_ALL];

  const name = optionalText(body.name, MODEL_KEY_MAX_NAME_LENGTH, "Name");
  if (!name.ok) return name;
  const note = optionalText(body.note, MODEL_KEY_MAX_NOTE_LENGTH, "Note");
  if (!note.ok) return note;

  return {
    ok: true,
    value: { tokenLimit, durationSeconds, count, allowModels, name: name.value, note: note.value },
  };
}
