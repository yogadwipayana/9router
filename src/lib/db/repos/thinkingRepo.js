import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "../../dataDir.js";
import { getAdapterSync } from "../driver.js";
import { THINKING_LIMITS } from "../../../../open-sse/config/runtimeConfig.js";

const {
  ttlMs: TTL_MS, cleanupMs: CLEANUP_MS, maxRows: MAX_ROWS, maxBytes: MAX_BYTES,
  maxSqlJsBytes: MAX_SQLJS_BYTES, entryBytes: MAX_ITEM_BYTES,
} = THINKING_LIMITS;
const ALGORITHM = "aes-256-gcm";
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_FILE = path.join(DATA_DIR, "auth", "thinking-cache.key");
let secret;
let warned = false;

// The key file sits next to the database, so anyone who can read DATA_DIR (or a
// copy of it) can read the cache. Operators can keep the key elsewhere
// (THINKING_CACHE_KEY: 32 bytes as 64 hex chars or base64) or keep replay data in
// memory only (THINKING_CACHE=memory). A malformed key disables the cache rather
// than falling back to the key file.
const MEMORY_ONLY = String(process.env.THINKING_CACHE || "").trim().toLowerCase() === "memory";
const memoryCache = new Map();
let memoryBytes = 0;
let diskCleared = false;

function envKey() {
  const raw = String(process.env.THINKING_CACHE_KEY || "").trim();
  if (!raw) return null;
  const key = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, "hex") : Buffer.from(raw, "base64");
  if (key.length !== KEY_BYTES) throw new Error("THINKING_CACHE_KEY must be 32 bytes (64 hex chars or base64)");
  return key;
}

function memoryDelete(key) {
  const entry = memoryCache.get(key);
  if (!entry) return;
  memoryBytes -= entry.json.length;
  memoryCache.delete(key);
}

function memoryPrune(now) {
  for (const [key, entry] of memoryCache) {
    if (entry.expiresAt <= now) memoryDelete(key);
  }
  // Map keeps insertion order, and writes re-insert, so the first entries are the oldest.
  for (const key of memoryCache.keys()) {
    if (memoryCache.size <= MAX_ROWS && memoryBytes <= MAX_BYTES) break;
    memoryDelete(key);
  }
}

// Switching to memory-only must not leave earlier replay data on disk.
function clearDiskOnce() {
  if (diskCleared) return;
  diskCleared = true;
  try {
    getAdapterSync().run("DELETE FROM thinkingCache");
  } catch {}
}

// Only the installation key stays in memory; never put it in SQLite or exported settings.
function keyMaterial() {
  if (secret) return secret;
  const fromEnv = envKey();
  if (fromEnv) {
    secret = fromEnv;
    return secret;
  }
  fs.mkdirSync(path.dirname(KEY_FILE), { recursive: true, mode: 0o700 });
  if (!fs.existsSync(KEY_FILE)) {
    try {
      fs.writeFileSync(KEY_FILE, randomBytes(KEY_BYTES), { flag: "wx", mode: 0o600 });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  }
  const key = fs.readFileSync(KEY_FILE);
  if (key.length !== KEY_BYTES) throw new Error("Invalid local cache key");
  secret = key;
  return key;
}

function cacheKey(kind, id) {
  return createHash("sha256").update(JSON.stringify([kind, id])).digest("hex");
}

function warnUnavailable() {
  if (warned) return;
  warned = true;
  console.warn("[THINKING] Local replay storage unavailable; skipping cached thinking");
}

export function readThinking(kind, id) {
  if (!id) return null;
  if (MEMORY_ONLY) {
    clearDiskOnce();
    const entry = memoryCache.get(cacheKey(kind, id));
    if (!entry || entry.expiresAt <= Date.now()) return null;
    return JSON.parse(entry.json);
  }
  try {
    const key = cacheKey(kind, id);
    const row = getAdapterSync().get(
      "SELECT payload, expiresAt FROM thinkingCache WHERE key = ? AND expiresAt > ? AND sizeBytes <= ?",
      [key, Date.now(), MAX_ITEM_BYTES]
    );
    if (!row) return null;
    const data = Buffer.from(row.payload, "base64");
    const decipher = createDecipheriv(ALGORITHM, keyMaterial(), data.subarray(0, IV_BYTES));
    decipher.setAAD(Buffer.from(`${key}:${row.expiresAt}`));
    decipher.setAuthTag(data.subarray(-TAG_BYTES));
    const plaintext = Buffer.concat([decipher.update(data.subarray(IV_BYTES, -TAG_BYTES)), decipher.final()]);
    return JSON.parse(plaintext.toString("utf8"));
  } catch {
    warnUnavailable();
    return null;
  }
}

function prune(db, now) {
  db.run("DELETE FROM thinkingCache WHERE expiresAt <= ?", [now]);
  const limit = db.driver === "sql.js" ? MAX_SQLJS_BYTES : MAX_BYTES;
  const usage = db.get("SELECT COUNT(*) AS n, SUM(sizeBytes) AS bytes FROM thinkingCache");
  if (usage.n <= MAX_ROWS && usage.bytes <= limit) return;
  db.run(`DELETE FROM thinkingCache WHERE rowid IN (
    SELECT id FROM (
      SELECT rowid AS id, ROW_NUMBER() OVER recent AS position, SUM(sizeBytes) OVER recent AS bytes
      FROM thinkingCache WINDOW recent AS (ORDER BY expiresAt DESC, rowid DESC)
    ) WHERE position > ? OR bytes > ?
  )`, [MAX_ROWS, limit]);
}

// One transaction per completed turn. Null deletes a previously stored entry.
export function writeThinking(changes) {
  if (!changes.length) return false;
  if (MEMORY_ONLY) {
    clearDiskOnce();
    const now = Date.now();
    for (const { kind, id, value } of changes) {
      const key = cacheKey(kind, id);
      memoryDelete(key);
      if (value === null) continue;
      const json = JSON.stringify(value);
      if (json.length > MAX_ITEM_BYTES) continue;
      memoryCache.set(key, { json, expiresAt: now + TTL_MS });
      memoryBytes += json.length;
    }
    memoryPrune(now);
    return true;
  }
  try {
    const db = getAdapterSync();
    const now = Date.now();
    const expiresAt = now + TTL_MS;
    db.transaction(() => {
      for (const { kind, id, value } of changes) {
        const key = cacheKey(kind, id);
        if (value === null) {
          db.run("DELETE FROM thinkingCache WHERE key = ?", [key]);
          continue;
        }
        const iv = randomBytes(IV_BYTES);
        const cipher = createCipheriv(ALGORITHM, keyMaterial(), iv);
        cipher.setAAD(Buffer.from(`${key}:${expiresAt}`));
        const payload = Buffer.concat([iv, cipher.update(JSON.stringify(value)), cipher.final(), cipher.getAuthTag()]).toString("base64");
        if (payload.length > MAX_ITEM_BYTES) throw new Error("Oversized thinking entry");
        db.run("INSERT OR REPLACE INTO thinkingCache(key, kind, expiresAt, sizeBytes, payload) VALUES(?, ?, ?, ?, ?)",
          [key, kind, expiresAt, payload.length, payload]);
      }
      prune(db, now);
    });
    return true;
  } catch {
    warnUnavailable();
    return false;
  }
}

// Do not open a DB or dirty an idle sql.js database just to check expiry.
setInterval(() => {
  if (MEMORY_ONLY) {
    memoryPrune(Date.now());
    return;
  }
  try {
    const db = getAdapterSync();
    const now = Date.now();
    if (db.get("SELECT 1 FROM thinkingCache WHERE expiresAt <= ? LIMIT 1", [now])) prune(db, now);
  } catch {
    warnUnavailable();
  }
}, CLEANUP_MS).unref?.();
