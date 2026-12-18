import { validateKeyLimitInput } from "@/shared/utils/keyLimits.js";
import { POSTGRES_KEY_LIMITS_UNSUPPORTED } from "@/lib/db/repos/apiKeysRepo.js";

// Limits and expiry requested through the admin API. Anything that cannot be stored
// is refused: dropping it silently would hand out an uncapped key.
export function readKeyPolicy(body) {
  if (body?.access?.restricted) {
    return { error: "Per-key access restrictions are not supported by the admin API", status: 501 };
  }
  const limits = validateKeyLimitInput(body);
  if (!limits.ok) return { error: limits.error, status: 400 };
  return { limits: limits.value };
}

export function isUnsupportedPolicyError(error) {
  return error?.message === POSTGRES_KEY_LIMITS_UNSUPPORTED;
}
