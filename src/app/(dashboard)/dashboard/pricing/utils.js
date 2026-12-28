// Flat per-1M rates PATCH /api/pricing accepts. Defaults can also carry nested
// data such as `long_context`, which is not something an override can store.
const OVERRIDE_FIELDS = ["input", "output", "cached", "reasoning", "cache_creation"];

export function getFieldValue(pricingData, providerAlias, modelId, field) {
  return pricingData?.[providerAlias]?.[modelId]?.[field] ?? 0;
}

export function setEdit(edits, providerAlias, modelId, field, value) {
  return {
    ...edits,
    [providerAlias]: {
      ...edits[providerAlias],
      [modelId]: { ...edits[providerAlias]?.[modelId], [field]: value },
    },
  };
}

export function removeEdit(edits, providerAlias, modelId) {
  if (!edits[providerAlias]?.[modelId]) return edits;
  const { [modelId]: _model, ...models } = edits[providerAlias];
  const { [providerAlias]: _provider, ...rest } = edits;
  return Object.keys(models).length > 0 ? { ...rest, [providerAlias]: models } : rest;
}

export function applyEdits(pricingData, edits) {
  const out = { ...pricingData };
  for (const [alias, models] of Object.entries(edits)) {
    out[alias] = { ...out[alias] };
    for (const [modelId, fields] of Object.entries(models)) {
      out[alias][modelId] = { ...out[alias][modelId], ...fields };
    }
  }
  return out;
}

// Only edited models are sent: everything in the payload is stored as an
// override, so sending untouched defaults would pin them and hide later price
// updates. Input and output are always included because an override replaces the
// default entirely, and a missing rate would make the request cost 0.
export function buildPricingPayload(pricingData, edits) {
  const merged = applyEdits(pricingData, edits);
  const payload = {};
  for (const [alias, models] of Object.entries(edits)) {
    payload[alias] = {};
    for (const modelId of Object.keys(models)) {
      const rates = { input: 0, output: 0 };
      for (const field of OVERRIDE_FIELDS) {
        const value = merged[alias][modelId][field];
        if (typeof value === "number") rates[field] = value;
      }
      payload[alias][modelId] = rates;
    }
  }
  return payload;
}
