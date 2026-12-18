import { AI_PROVIDERS } from "@/shared/constants/providers";

export function usesAwsCredentialForm(provider) {
  return AI_PROVIDERS[provider]?.credentialForm === "aws";
}

// Providers keep credentials of their own inside providerSpecificData (copilotToken,
// clientSecret, mimoPassToken, dpopJwk, ...). Match by name so one added by a new
// provider is withheld without having to be listed here.
const SECRET_FIELD = /token|secret|passw|cookie|jwk|jwt|private_?key|control_?key|agent_?key$|api_?key$|credential|authorization/i;

function withoutSecrets(value) {
  if (Array.isArray(value)) return value.map(withoutSecrets);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !SECRET_FIELD.test(key))
      .map(([key, nested]) => [key, withoutSecrets(nested)])
  );
}

export function toProviderConnectionResponse(connection) {
  const { apiKey, accessToken, refreshToken, idToken, ...safe } = connection;

  if (!connection.providerSpecificData) {
    return safe;
  }

  // Edits merge over the stored object, so a client echoing this back loses nothing.
  return { ...safe, providerSpecificData: withoutSecrets(connection.providerSpecificData) };
}
