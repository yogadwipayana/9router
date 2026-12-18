"use client";

// Model keys: standalone /v1 keys locked to an allow list of models/combos and
// limited by TOTAL TOKENS (input incl. cache + output), with a lifetime that
// starts on first use. Mirrors the Temp Key page; models are picked with the
// same shared ModelSelectModal the combo editor and Endpoint page use.
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Button, Card, ConfirmModal, Input, Modal, ModelSelectModal, SegmentedControl, Select, Skeleton,
} from "@/shared/components";
import Pagination from "@/shared/components/Pagination";
import { useHeaderSearchStore } from "@/store/headerSearchStore";
import { useNotificationStore } from "@/store/notificationStore";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";
import { cn } from "@/shared/utils/cn";
import {
  MODEL_KEY_ALLOW_ALL, MODEL_KEY_MAX_QUANTITY, MODEL_KEY_MAX_TOKEN_LIMIT, isModelKeyAllowAll,
} from "@/shared/utils/modelKey.js";

const KEYS_PER_PAGE = 10;
const MAX_VISIBLE_MODELS = 3;

const DURATION_UNITS = [
  { value: "minutes", label: "Minutes", seconds: 60 },
  { value: "hours", label: "Hours", seconds: 3600 },
  { value: "days", label: "Days", seconds: 86400 },
];

const TOKEN_UNITS = [
  { value: "tokens", label: "Tokens", multiplier: 1 },
  { value: "k", label: "K tokens", multiplier: 1_000 },
  { value: "m", label: "M tokens", multiplier: 1_000_000 },
];

const STATUS_OPTIONS = [
  { value: "all", label: "All" },
  { value: "active", label: "Active" },
  { value: "expired", label: "Expired" },
  { value: "exhausted", label: "Exhausted" },
];

const SORT_OPTIONS = [
  { value: "newest", label: "Newest first" },
  { value: "oldest", label: "Oldest first" },
  { value: "limitHigh", label: "Token limit: high to low" },
  { value: "limitLow", label: "Token limit: low to high" },
  { value: "usedHigh", label: "Most tokens used" },
];

const STATUS_STYLES = {
  active: "bg-green-500/10 text-green-600 dark:text-green-400",
  expired: "bg-amber-500/10 text-amber-600 dark:text-amber-400",
  exhausted: "bg-surface-2 text-text-muted",
  disabled: "bg-surface-2 text-text-muted",
};

const compactFormatter = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 2 });
const fullFormatter = new Intl.NumberFormat("en-US");

function formatTokens(value) {
  return compactFormatter.format(Number(value || 0));
}

function formatDate(value) {
  if (!value) return "—";
  return new Date(value).toLocaleString();
}

function formatDuration(seconds) {
  const s = Number(seconds || 0);
  if (s % 86400 === 0) return `${s / 86400} day${s / 86400 === 1 ? "" : "s"}`;
  if (s % 3600 === 0) return `${s / 3600} hour${s / 3600 === 1 ? "" : "s"}`;
  if (s % 60 === 0) return `${s / 60} min`;
  return `${s}s`;
}

function timeLeft(expiresAt) {
  if (!expiresAt) return null;
  const ms = new Date(expiresAt).getTime() - Date.now();
  if (ms <= 0) return "expired";
  const mins = Math.floor(ms / 60000);
  if (mins < 60) return `${mins}m left`;
  const hours = Math.floor(mins / 60);
  if (hours < 48) return `${hours}h left`;
  return `${Math.floor(hours / 24)}d left`;
}

export default function ModelKeyPage() {
  const [keys, setKeys] = useState([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState("");
  const [allowModels, setAllowModels] = useState([]);
  const [tokenValue, setTokenValue] = useState("1");
  const [tokenUnit, setTokenUnit] = useState("m");
  const [durationValue, setDurationValue] = useState("24");
  const [durationUnit, setDurationUnit] = useState("hours");
  const [quantity, setQuantity] = useState("1");
  const [note, setNote] = useState("");
  const [createdKeys, setCreatedKeys] = useState([]);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [activeProviders, setActiveProviders] = useState([]);
  const [modelAliases, setModelAliases] = useState({});
  const [confirmState, setConfirmState] = useState(null);
  const [confirmLoading, setConfirmLoading] = useState(false);
  const [statusFilter, setStatusFilter] = useState("all");
  const [sortBy, setSortBy] = useState("newest");
  const [selectedIds, setSelectedIds] = useState(() => new Set());
  const [page, setPage] = useState(1);

  const { copied, copy } = useCopyToClipboard(2000);
  const notifySuccess = useNotificationStore((s) => s.success);
  const notifyError = useNotificationStore((s) => s.error);
  const searchQuery = useHeaderSearchStore((s) => s.query);
  const registerSearch = useHeaderSearchStore((s) => s.register);
  const unregisterSearch = useHeaderSearchStore((s) => s.unregister);

  useEffect(() => {
    registerSearch("Search model keys...");
    return () => unregisterSearch();
  }, [registerSearch, unregisterSearch]);

  const loadKeys = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/model-key", { cache: "no-store" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to load model keys");
      setKeys(data.keys || []);
    } catch (error) {
      notifyError(error.message || "Failed to load model keys");
    } finally {
      setLoading(false);
    }
  }, [notifyError]);

  useEffect(() => {
    loadKeys();
  }, [loadKeys]);

  const filteredKeys = useMemo(() => {
    const needle = searchQuery.trim().toLowerCase();
    let list = keys;
    if (needle) {
      list = list.filter((k) =>
        (k.name || "").toLowerCase().includes(needle) ||
        k.key.toLowerCase().includes(needle) ||
        (k.note || "").toLowerCase().includes(needle) ||
        (k.allowModels || []).some((m) => m.toLowerCase().includes(needle)) ||
        (isModelKeyAllowAll(k.allowModels) && "all models".includes(needle))
      );
    }
    if (statusFilter !== "all") {
      list = list.filter((k) => k.status === statusFilter);
    }
    const sorted = [...list];
    sorted.sort((a, b) => {
      switch (sortBy) {
        case "oldest":
          return new Date(a.createdAt) - new Date(b.createdAt);
        case "limitHigh":
          return Number(b.tokenLimit) - Number(a.tokenLimit);
        case "limitLow":
          return Number(a.tokenLimit) - Number(b.tokenLimit);
        case "usedHigh":
          return Number(b.tokensUsed) - Number(a.tokensUsed);
        case "newest":
        default:
          return new Date(b.createdAt) - new Date(a.createdAt);
      }
    });
    return sorted;
  }, [keys, searchQuery, statusFilter, sortBy]);

  const totalPages = Math.max(1, Math.ceil(filteredKeys.length / KEYS_PER_PAGE));
  const safePage = Math.min(page, totalPages);
  const pageStart = (safePage - 1) * KEYS_PER_PAGE;
  const pagedKeys = filteredKeys.slice(pageStart, pageStart + KEYS_PER_PAGE);

  useEffect(() => {
    setPage(1);
  }, [searchQuery, statusFilter, sortBy]);

  const summary = useMemo(() => {
    return keys.reduce((acc, k) => {
      acc.total += 1;
      if (k.status === "active") acc.active += 1;
      acc.limit += Number(k.tokenLimit || 0);
      acc.used += Number(k.tokensUsed || 0);
      return acc;
    }, { total: 0, active: 0, limit: 0, used: 0 });
  }, [keys]);

  const unit = TOKEN_UNITS.find((u) => u.value === tokenUnit) || TOKEN_UNITS[2];
  const tokenLimit = Math.round(Number(tokenValue) * unit.multiplier);
  const tokenLimitValid = tokenValue !== "" && Number.isSafeInteger(tokenLimit) && tokenLimit > 0 &&
    tokenLimit <= MODEL_KEY_MAX_TOKEN_LIMIT;
  const tokenError = tokenValue !== "" && !tokenLimitValid
    ? "Token limit must be greater than zero"
    : "";
  const durationNum = Math.floor(Number(durationValue));
  const durationError = durationValue !== "" && (!Number.isFinite(durationNum) || durationNum <= 0)
    ? "Duration must be greater than zero"
    : "";
  const quantityNum = Math.floor(Number(quantity));
  const quantityValid = Number.isFinite(quantityNum) && quantityNum >= 1 && quantityNum <= MODEL_KEY_MAX_QUANTITY;
  const quantityError = quantity !== "" && !quantityValid
    ? `Quantity must be between 1 and ${MODEL_KEY_MAX_QUANTITY}`
    : "";
  const allowAll = isModelKeyAllowAll(allowModels);
  const canCreate =
    allowModels.length > 0 &&
    tokenLimitValid &&
    durationValue !== "" && Number.isFinite(durationNum) && durationNum > 0 &&
    quantity !== "" && quantityValid;

  const openCreate = () => {
    setName("");
    setAllowModels([]);
    setTokenValue("1");
    setTokenUnit("m");
    setDurationValue("24");
    setDurationUnit("hours");
    setQuantity("1");
    setNote("");
    setCreatedKeys([]);
    setCreateOpen(true);
  };

  const openPicker = async () => {
    setPickerOpen(true);
    // Same sources the combo editor / Endpoint page feed the picker with.
    try {
      const [providersRes, aliasRes] = await Promise.all([fetch("/api/providers"), fetch("/api/models/alias")]);
      if (providersRes.ok) setActiveProviders((await providersRes.json()).connections || []);
      if (aliasRes.ok) setModelAliases((await aliasRes.json()).aliases || {});
    } catch (error) {
      console.log("Error loading picker data:", error);
    }
  };

  const addModel = (model) => {
    const value = model?.value;
    if (!value) return;
    setAllowModels((prev) =>
      prev.some((e) => e.toLowerCase() === value.toLowerCase()) ? prev : [...prev, value]
    );
  };
  const removeModel = (value) => {
    if (!value) return;
    setAllowModels((prev) => prev.filter((e) => e.toLowerCase() !== String(value).toLowerCase()));
  };

  const createKey = async () => {
    if (!canCreate) return;
    const dUnit = DURATION_UNITS.find((u) => u.value === durationUnit) || DURATION_UNITS[1];
    setSaving(true);
    try {
      const res = await fetch("/api/model-key", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: name.trim() || undefined,
          allowModels,
          tokenLimit,
          durationSeconds: durationNum * dUnit.seconds,
          count: quantityNum,
          note: note.trim() || undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to create model key");
      const created = data.keys || [];
      notifySuccess(created.length === 1 ? "Model key created" : `${created.length} model keys created`);
      setCreatedKeys(created.map((k) => k.key));
      await loadKeys();
    } catch (error) {
      notifyError(error.message || "Failed to create model key");
    } finally {
      setSaving(false);
    }
  };

  const deleteKey = (key) => {
    setConfirmState({
      title: "Delete Model Key",
      message: `Delete this model key${key.name ? ` (${key.name})` : ""}? This cannot be undone.`,
      onConfirm: async () => {
        setConfirmLoading(true);
        try {
          const res = await fetch(`/api/model-key/${key.id}`, { method: "DELETE" });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || "Failed to delete model key");
          notifySuccess("Model key deleted");
          setConfirmState(null);
          await loadKeys();
        } catch (error) {
          notifyError(error.message || "Failed to delete model key");
        } finally {
          setConfirmLoading(false);
        }
      },
    });
  };

  const toggleSelect = (id) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const visibleIds = useMemo(() => pagedKeys.map((k) => k.id), [pagedKeys]);
  const selectedVisibleCount = visibleIds.filter((id) => selectedIds.has(id)).length;
  const allVisibleSelected = visibleIds.length > 0 && selectedVisibleCount === visibleIds.length;

  const toggleSelectAll = () => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allVisibleSelected) visibleIds.forEach((id) => next.delete(id));
      else visibleIds.forEach((id) => next.add(id));
      return next;
    });
  };

  const bulkDelete = () => {
    const ids = visibleIds.filter((id) => selectedIds.has(id));
    if (ids.length === 0) return;
    setConfirmState({
      title: "Delete Model Keys",
      message: `Delete ${ids.length} selected model key${ids.length === 1 ? "" : "s"}? This cannot be undone.`,
      onConfirm: async () => {
        setConfirmLoading(true);
        try {
          const res = await fetch("/api/model-key", {
            method: "DELETE",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ids }),
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || "Failed to delete model keys");
          notifySuccess(`${data.deleted} model key${data.deleted === 1 ? "" : "s"} deleted`);
          setConfirmState(null);
          setSelectedIds(new Set());
          await loadKeys();
        } catch (error) {
          notifyError(error.message || "Failed to delete model keys");
        } finally {
          setConfirmLoading(false);
        }
      },
    });
  };

  if (loading) {
    return (
      <div className="flex flex-col gap-6 px-1 sm:px-0">
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Skeleton className="h-[84px]" />
          <Skeleton className="h-[84px]" />
          <Skeleton className="h-[84px]" />
          <Skeleton className="h-[84px]" />
        </div>
        <Skeleton className="h-[420px]" />
      </div>
    );
  }

  return (
    <div className="flex min-w-0 flex-col gap-6 px-1 sm:px-0">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <SummaryCard icon="token" label="Model Keys" value={summary.total} />
        <SummaryCard icon="check_circle" label="Active" value={summary.active} />
        <SummaryCard icon="data_usage" label="Total Token Limit" value={formatTokens(summary.limit)} />
        <SummaryCard icon="bolt" label="Total Tokens Used" value={formatTokens(summary.used)} />
      </div>

      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-2 rounded-[10px] border border-border-subtle bg-surface px-3 py-2.5">
          <span className="material-symbols-outlined shrink-0 text-[16px] text-primary">info</span>
          <p className="text-xs text-text-muted">
            Model keys work at the same <code className="font-mono">/v1</code> endpoint but can only call their allowed
            models. Every input token (cache included) and output token counts toward the limit.
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button variant="secondary" icon="refresh" size="sm" onClick={loadKeys}>
            Refresh
          </Button>
          <Button icon="add" size="sm" onClick={openCreate}>
            Create Model Key
          </Button>
        </div>
      </div>

      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <SegmentedControl
          options={STATUS_OPTIONS}
          value={statusFilter}
          onChange={setStatusFilter}
          size="sm"
          className="w-full sm:w-auto"
        />
        <Select
          value={sortBy}
          onChange={(e) => setSortBy(e.target.value)}
          options={SORT_OPTIONS}
          className="w-full sm:w-auto sm:min-w-[200px]"
        />
      </div>

      <Card padding="none" className="overflow-hidden">
        {filteredKeys.length === 0 ? (
          <div className="px-4 py-12 text-center">
            <span className="material-symbols-outlined mb-3 block text-[40px] text-text-muted">token</span>
            <p className="text-sm font-medium text-text-main">No model keys found</p>
            <p className="mt-1 text-xs text-text-muted">Create a key limited to specific models and a token budget</p>
          </div>
        ) : (
          <>
            <div className="flex items-center justify-between gap-3 border-b border-border-subtle px-4 py-2.5">
              <label className="flex cursor-pointer items-center gap-2 text-xs text-text-muted">
                <input
                  type="checkbox"
                  checked={allVisibleSelected}
                  onChange={toggleSelectAll}
                  className="h-4 w-4 rounded border-gray-300 text-primary focus:ring-primary"
                />
                {selectedVisibleCount > 0 ? `${selectedVisibleCount} selected` : "Select all"}
              </label>
              {selectedVisibleCount > 0 && (
                <Button variant="danger" size="sm" icon="delete" onClick={bulkDelete}>
                  Delete selected
                </Button>
              )}
            </div>
            <div className={cn("divide-y divide-border-subtle", totalPages > 1 && "md:min-h-[589px]")}>
              {pagedKeys.map((key) => (
                <ModelKeyRow
                  key={key.id}
                  modelKey={key}
                  onDelete={deleteKey}
                  selected={selectedIds.has(key.id)}
                  onToggleSelect={toggleSelect}
                />
              ))}
            </div>
          </>
        )}
      </Card>

      <Pagination
        currentPage={safePage}
        pageSize={KEYS_PER_PAGE}
        totalItems={filteredKeys.length}
        onPageChange={setPage}
      />

      {/* While the model picker is open, Escape/backdrop must close only the picker. */}
      <Modal isOpen={createOpen} inert={pickerOpen} title="Create Model Key" onClose={() => !pickerOpen && setCreateOpen(false)}>
        {createdKeys.length > 0 ? (
          <div className="flex flex-col gap-4">
            <div className="flex items-center gap-2 rounded-[10px] border border-green-500/30 bg-green-500/10 px-3 py-2.5">
              <span className="material-symbols-outlined shrink-0 text-[18px] text-green-500">check_circle</span>
              <p className="text-sm text-text-main">
                {createdKeys.length === 1 ? "Model key created" : `${createdKeys.length} model keys created`}
              </p>
            </div>
            <textarea
              readOnly
              value={createdKeys.join("\n")}
              rows={Math.min(createdKeys.length, 10)}
              onFocus={(e) => e.target.select()}
              className="w-full resize-none rounded-[10px] border border-transparent bg-surface-2 px-3 py-2.5 font-mono text-sm text-text-main focus:border-brand-500/40 focus:outline-none focus:ring-2 focus:ring-brand-500/30"
            />
            <div className="flex gap-2">
              <Button
                onClick={() => copy(createdKeys.join("\n"), "bulk")}
                fullWidth
                icon={copied === "bulk" ? "check" : "content_copy"}
              >
                {copied === "bulk" ? "Copied" : "Copy all keys"}
              </Button>
              <Button onClick={() => setCreateOpen(false)} variant="ghost" fullWidth>
                Done
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-4">
            <Input
              label="Name (optional)"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Demo key, trial user, etc."
            />

            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2">
                <label className="text-sm font-medium text-text-main">
                  Allowed models <span className="ml-1 text-red-500">*</span>
                </label>
                <button
                  type="button"
                  onClick={() => setAllowModels(allowAll ? [] : [MODEL_KEY_ALLOW_ALL])}
                  aria-pressed={allowAll}
                  className="flex items-center gap-1 rounded-lg px-1.5 py-0.5 text-xs font-medium text-primary hover:bg-primary/10"
                >
                  <span className="material-symbols-outlined leading-none" style={{ fontSize: "14px" }}>
                    {allowAll ? "tune" : "select_all"}
                  </span>
                  {allowAll ? "Choose models" : "Allow all models"}
                </button>
              </div>
              <div className="flex flex-wrap items-center gap-1.5 rounded-[10px] bg-surface-2 p-2">
                {allowAll ? (
                  <span className="flex items-center gap-1 rounded-xl border border-primary/30 bg-primary/10 px-2 py-0.5 text-xs font-medium text-text-main">
                    <span className="material-symbols-outlined leading-none text-primary" style={{ fontSize: "14px" }}>all_inclusive</span>
                    All models
                    <button
                      type="button"
                      onClick={() => setAllowModels([])}
                      className="rounded text-text-muted hover:text-red-500"
                      title="Remove all models"
                      aria-label="Remove all models"
                    >
                      <span className="material-symbols-outlined leading-none" style={{ fontSize: "12px" }}>close</span>
                    </button>
                  </span>
                ) : allowModels.map((entry) => (
                  <span
                    key={entry}
                    className="flex items-center gap-1 rounded-xl border border-primary/30 bg-primary/10 px-2 py-0.5 font-mono text-xs text-text-main"
                  >
                    {entry}
                    <button
                      type="button"
                      onClick={() => removeModel(entry)}
                      className="rounded text-text-muted hover:text-red-500"
                      title={`Remove ${entry}`}
                      aria-label={`Remove ${entry}`}
                    >
                      <span className="material-symbols-outlined leading-none" style={{ fontSize: "12px" }}>close</span>
                    </button>
                  </span>
                ))}
                {!allowAll && (
                  <button
                    type="button"
                    onClick={openPicker}
                    className="flex items-center gap-0.5 rounded-xl border border-dashed border-black/10 px-2 py-0.5 text-xs font-medium text-primary hover:border-primary/50 dark:border-white/10"
                  >
                    <span className="material-symbols-outlined leading-none" style={{ fontSize: "14px" }}>add</span>
                    Add combo or model
                  </button>
                )}
              </div>
              <p className="text-xs text-text-muted">
                {allowAll
                  ? "The key can call any model or combo, including ones added later. Only the token limit and lifetime apply."
                  : "The key can call only these. An allowed combo covers its members only when called through the combo."}
              </p>
            </div>

            <div className="flex flex-col gap-1.5">
              <label className="text-sm font-medium text-text-main">
                Token limit <span className="ml-1 text-red-500">*</span>
              </label>
              <div className="flex gap-2">
                <input
                  type="number"
                  min="0"
                  step="any"
                  value={tokenValue}
                  onChange={(e) => setTokenValue(e.target.value)}
                  placeholder="1"
                  className={cn(
                    "w-full rounded-[10px] border border-transparent bg-surface-2 py-2.5 px-3 text-[16px] text-text-main transition-all placeholder-text-muted/70 focus:border-brand-500/40 focus:outline-none focus:ring-2 focus:ring-brand-500/30 sm:text-sm",
                    tokenError && "border-red-500/40 ring-1 ring-red-500 focus:ring-red-500/40"
                  )}
                />
                <Select
                  value={tokenUnit}
                  onChange={(e) => setTokenUnit(e.target.value)}
                  options={TOKEN_UNITS.map((u) => ({ value: u.value, label: u.label }))}
                  className="w-[140px] shrink-0"
                />
              </div>
              {tokenError ? (
                <p className="flex items-center gap-1 text-xs text-red-500">
                  <span className="material-symbols-outlined text-[14px]">error</span>
                  {tokenError}
                </p>
              ) : (
                <p className="text-xs text-text-muted">
                  {tokenLimitValid ? `${fullFormatter.format(tokenLimit)} tokens. ` : ""}
                  Input (cache included) + output. The request that crosses the limit still completes.
                </p>
              )}
            </div>

            <div className="flex flex-col gap-1.5">
              <label className="text-sm font-medium text-text-main">
                Lifetime <span className="ml-1 text-red-500">*</span>
              </label>
              <div className="flex gap-2">
                <input
                  type="number"
                  min="1"
                  step="1"
                  value={durationValue}
                  onChange={(e) => setDurationValue(e.target.value)}
                  placeholder="24"
                  className={cn(
                    "w-full rounded-[10px] border border-transparent bg-surface-2 py-2.5 px-3 text-[16px] text-text-main transition-all placeholder-text-muted/70 focus:border-brand-500/40 focus:outline-none focus:ring-2 focus:ring-brand-500/30 sm:text-sm",
                    durationError && "border-red-500/40 ring-1 ring-red-500 focus:ring-red-500/40"
                  )}
                />
                <Select
                  value={durationUnit}
                  onChange={(e) => setDurationUnit(e.target.value)}
                  options={DURATION_UNITS.map((u) => ({ value: u.value, label: u.label }))}
                  className="w-[140px] shrink-0"
                />
              </div>
              {durationError ? (
                <p className="flex items-center gap-1 text-xs text-red-500">
                  <span className="material-symbols-outlined text-[14px]">error</span>
                  {durationError}
                </p>
              ) : (
                <p className="text-xs text-text-muted">Counts down from the first request made with the key.</p>
              )}
            </div>

            <Input
              label="Quantity"
              type="number"
              min="1"
              max={MODEL_KEY_MAX_QUANTITY}
              step="1"
              required
              value={quantity}
              onChange={(e) => setQuantity(e.target.value)}
              placeholder="1"
              error={quantityError}
              hint={`Creates up to ${MODEL_KEY_MAX_QUANTITY} keys at once, each with its own token limit and lifetime.`}
            />
            <Input
              label="Note (optional)"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="What is this key for?"
            />
            <div className="flex gap-2">
              <Button onClick={createKey} fullWidth disabled={!canCreate} loading={saving} icon="add">
                {quantityValid && quantityNum > 1 ? `Create ${quantityNum} keys` : "Create"}
              </Button>
              <Button onClick={() => setCreateOpen(false)} variant="ghost" fullWidth>
                Cancel
              </Button>
            </div>
          </div>
        )}
      </Modal>

      {pickerOpen && (
        <ModelSelectModal
          isOpen={pickerOpen}
          onClose={() => setPickerOpen(false)}
          onSelect={addModel}
          onDeselect={(model) => removeModel(model?.value)}
          activeProviders={activeProviders}
          modelAliases={modelAliases}
          title="Allowed models"
          addedModelValues={allowModels}
          closeOnSelect={false}
        />
      )}

      <ConfirmModal
        isOpen={!!confirmState}
        onClose={() => setConfirmState(null)}
        onConfirm={confirmState?.onConfirm}
        title={confirmState?.title || "Confirm"}
        message={confirmState?.message}
        confirmText="Delete"
        variant="danger"
        loading={confirmLoading}
      />
    </div>
  );
}

function SummaryCard({ icon, label, value }) {
  return (
    <Card padding="sm">
      <div className="flex items-center gap-3">
        <div className="flex size-10 shrink-0 items-center justify-center rounded-[10px] bg-primary/10 text-primary">
          <span className="material-symbols-outlined text-[22px]">{icon}</span>
        </div>
        <div className="min-w-0">
          <div className="truncate text-2xl font-bold leading-none text-text-main tabular-nums">{value}</div>
          <div className="mt-0.5 truncate text-xs text-text-muted">{label}</div>
        </div>
      </div>
    </Card>
  );
}

function ModelKeyRow({ modelKey, onDelete, selected, onToggleSelect }) {
  const { copied, copy } = useCopyToClipboard(2000);
  const usedPct = modelKey.tokenLimit > 0
    ? Math.min(100, (Number(modelKey.tokensUsed) / Number(modelKey.tokenLimit)) * 100)
    : 0;
  const remaining = timeLeft(modelKey.expiresAt);
  const statusLabel = modelKey.status.charAt(0).toUpperCase() + modelKey.status.slice(1);
  const models = modelKey.allowModels || [];
  const hiddenModels = models.slice(MAX_VISIBLE_MODELS);

  return (
    <div className={cn("group px-4 py-3 transition-colors hover:bg-surface-2/30", selected && "bg-surface-2/40")}>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 items-center gap-3">
          <input
            type="checkbox"
            checked={selected}
            onChange={() => onToggleSelect(modelKey.id)}
            aria-label="Select model key"
            className="h-4 w-4 shrink-0 rounded border-gray-300 text-primary focus:ring-primary"
          />
          <div className="flex min-w-0 flex-col gap-1">
            {modelKey.name && <span className="truncate text-sm font-medium text-text-main">{modelKey.name}</span>}
            <button
              type="button"
              onClick={() => copy(modelKey.key)}
              title="Copy key"
              className="flex w-fit max-w-full items-center gap-2 rounded-[8px] bg-surface-2 px-2.5 py-1.5 font-mono text-xs font-semibold text-text-main transition-colors hover:bg-surface-3"
            >
              <span className="truncate">{modelKey.key}</span>
              <span className="material-symbols-outlined shrink-0 text-[16px] text-text-muted">
                {copied ? "check" : "content_copy"}
              </span>
            </button>
            {modelKey.note && <span className="truncate text-xs text-text-muted">{modelKey.note}</span>}
          </div>
        </div>

        <div className="flex items-center justify-between gap-4 sm:justify-end">
          <div className="flex flex-col items-end gap-1">
            <span
              className="text-sm font-semibold text-text-main tabular-nums"
              title={`${fullFormatter.format(modelKey.tokensUsed)} / ${fullFormatter.format(modelKey.tokenLimit)} tokens`}
            >
              {formatTokens(modelKey.tokensUsed)} <span className="text-text-muted">/ {formatTokens(modelKey.tokenLimit)}</span>
            </span>
            <div className="h-1.5 w-28 overflow-hidden rounded-full bg-surface-2">
              <div
                className={cn("h-full rounded-full", usedPct >= 100 ? "bg-red-500" : "bg-primary")}
                style={{ width: `${usedPct}%` }}
              />
            </div>
          </div>
          <span className={cn("rounded-full px-2 py-1 text-[11px] font-semibold", STATUS_STYLES[modelKey.status] || STATUS_STYLES.disabled)}>
            {statusLabel}
          </span>
          <button
            type="button"
            aria-label="Delete model key"
            onClick={() => onDelete(modelKey)}
            className="inline-flex size-8 shrink-0 items-center justify-center rounded-[8px] text-text-muted transition-colors hover:bg-red-500/10 hover:text-red-500 focus:outline-none focus:ring-2 focus:ring-red-500/30"
          >
            <span className="material-symbols-outlined text-[20px]">delete</span>
          </button>
        </div>
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        {isModelKeyAllowAll(models) ? (
          <span className="flex items-center gap-1 rounded-xl border border-primary/30 bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-text-main">
            <span className="material-symbols-outlined leading-none text-primary" style={{ fontSize: "13px" }}>all_inclusive</span>
            All models
          </span>
        ) : models.length === 0 ? (
          <span className="text-xs text-orange-500">No models allowed — this key can call nothing.</span>
        ) : (
          <>
            {models.slice(0, MAX_VISIBLE_MODELS).map((m) => (
              <span key={m} className="rounded-xl border border-primary/30 bg-primary/10 px-2 py-0.5 font-mono text-[11px] text-text-main">
                {m}
              </span>
            ))}
            {hiddenModels.length > 0 && (
              <span className="text-[11px] text-text-muted" title={hiddenModels.join("\n")}>
                +{hiddenModels.length} more
              </span>
            )}
          </>
        )}
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-text-muted">
        <span className="flex items-center gap-1">
          <span className="material-symbols-outlined text-[14px]">hourglass_empty</span>
          {formatDuration(modelKey.durationSeconds)} lifetime
        </span>
        {modelKey.firstUsedAt ? (
          <span>
            Started {formatDate(modelKey.firstUsedAt)}
            {remaining && modelKey.status === "active" && <span className="ml-1 text-text-main">· {remaining}</span>}
            {modelKey.status === "expired" && <span className="ml-1 text-amber-500">· expired {formatDate(modelKey.expiresAt)}</span>}
          </span>
        ) : (
          <span className="italic">Not used yet — clock not started</span>
        )}
        <span>{modelKey.requestCount} request{modelKey.requestCount === 1 ? "" : "s"}</span>
      </div>
    </div>
  );
}
