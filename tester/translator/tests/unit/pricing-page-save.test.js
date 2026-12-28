// The Pricing page used to PATCH the whole merged table, so a default carrying
// `long_context` made every save fail with "Invalid pricing field".
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  applyEdits, buildPricingPayload, getFieldValue, removeEdit, setEdit,
} from "@/app/(dashboard)/dashboard/pricing/utils.js";

const LONG = { threshold: 272000, input: 4, output: 15 };
const DEFAULTS = {
  openai: {
    "gpt-6.1-sol": { input: 2, output: 10, cached: 0.1, long_context: LONG },
    "gpt-6.1-terra": { input: 1, output: 5, long_context: LONG },
  },
};

describe("pricing page edits", () => {
  it("sends only the edited model, without long_context", () => {
    const edits = setEdit({}, "openai", "gpt-6.1-sol", "input", 3);
    expect(buildPricingPayload(DEFAULTS, edits)).toEqual({
      openai: { "gpt-6.1-sol": { input: 3, output: 10, cached: 0.1 } },
    });
  });

  it("always sends input and output for a model without pricing", () => {
    const edits = setEdit({}, "9router", "gpt-5.6-sol", "input", 5);
    expect(buildPricingPayload(DEFAULTS, edits)).toEqual({
      "9router": { "gpt-5.6-sol": { input: 5, output: 0 } },
    });
  });

  it("overlays edits without mutating the loaded table", () => {
    const edits = setEdit({}, "openai", "gpt-6.1-sol", "output", 0);
    const shown = applyEdits(DEFAULTS, edits);
    expect(getFieldValue(shown, "openai", "gpt-6.1-sol", "output")).toBe(0);
    expect(getFieldValue(shown, "openai", "gpt-6.1-sol", "input")).toBe(2);
    expect(DEFAULTS.openai["gpt-6.1-sol"].output).toBe(10);
  });

  it("drops one model's edits and keeps the others", () => {
    let edits = setEdit({}, "openai", "a", "input", 1);
    edits = setEdit(edits, "openai", "b", "input", 2);
    edits = removeEdit(edits, "openai", "a");
    expect(edits).toEqual({ openai: { b: { input: 2 } } });
    expect(removeEdit(edits, "openai", "b")).toEqual({});
    expect(removeEdit(edits, "openai", "missing")).toBe(edits);
  });
});

describe("GET → edit → PATCH /api/pricing", () => {
  const saved = { DATA_DIR: process.env.DATA_DIR, DATABASE_URL: process.env.DATABASE_URL };
  let tempDir;
  let route;
  let db;

  beforeAll(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-pricing-save-"));
    process.env.DATA_DIR = tempDir;
    delete process.env.DATABASE_URL; // never touch a real Postgres
    vi.resetModules();
    db = await import("@/lib/db/index.js");
    await db.initDb();
    route = await import("@/app/api/pricing/route.js");
    await db.getPricing(); // first call loads the pricing constants, slow when cold
  }, 60_000);

  afterAll(() => {
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* db file still open on Windows */ }
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const patch = (body) => route.PATCH(new Request("http://localhost/api/pricing", {
    method: "PATCH", body: JSON.stringify(body),
  }));

  it("saves an edit to a long_context model and leaves other defaults unpinned", async () => {
    const table = await (await route.GET()).json();
    expect(table.openai["gpt-6.1-sol"].long_context).toBeTruthy();
    expect((await patch(table)).status).toBe(400); // what the page used to send

    const edits = setEdit({}, "openai", "gpt-6.1-sol", "input", 3);
    const res = await patch(buildPricingPayload(table, edits));
    expect(res.status).toBe(200);

    const after = await res.json();
    expect(after.openai["gpt-6.1-sol"].input).toBe(3);
    expect(after.openai["gpt-6.1-terra"]).toEqual(table.openai["gpt-6.1-terra"]);

    const used = await db.getPricingForModel("openai", "gpt-6.1-sol");
    expect(used).toMatchObject({ input: 3, output: 10 });
    expect(used.long_context).toBeUndefined();
    expect((await db.getPricingForModel("openai", "gpt-6.1-terra")).long_context).toBeTruthy();
  });
});
