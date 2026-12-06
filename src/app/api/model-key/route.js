import { NextResponse } from "next/server";
import { getModelApiKeys, createModelApiKey, deleteModelApiKeys } from "@/lib/localDb";
import { validateModelKeyInput } from "@/shared/utils/modelKey.js";

// Dashboard-only (deny-by-default /api/* gate in src/dashboardGuard.js).
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const keys = await getModelApiKeys();
    return NextResponse.json({ keys });
  } catch (error) {
    console.error("Error fetching model keys:", error);
    return NextResponse.json({ error: error.message || "Failed to fetch model keys" }, { status: 500 });
  }
}

export async function POST(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const checked = validateModelKeyInput(body);
  if (!checked.ok) return NextResponse.json({ error: checked.error }, { status: 400 });
  const { count, ...input } = checked.value;

  try {
    const keys = [];
    for (let i = 0; i < count; i += 1) {
      keys.push(await createModelApiKey(input));
    }
    return NextResponse.json({ keys }, { status: 201 });
  } catch (error) {
    console.error("Error creating model key:", error);
    return NextResponse.json({ error: error.message || "Failed to create model key" }, { status: 500 });
  }
}

export async function DELETE(request) {
  try {
    const body = await request.json();
    const ids = Array.isArray(body?.ids) ? body.ids : [];
    if (ids.length === 0) {
      return NextResponse.json({ error: "No model key ids provided" }, { status: 400 });
    }
    const deleted = await deleteModelApiKeys(ids);
    return NextResponse.json({ deleted });
  } catch (error) {
    console.error("Error deleting model keys:", error);
    return NextResponse.json({ error: error.message || "Failed to delete model keys" }, { status: 500 });
  }
}
