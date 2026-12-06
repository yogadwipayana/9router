import { NextResponse } from "next/server";
import { deleteModelApiKey } from "@/lib/localDb";

export const dynamic = "force-dynamic";

export async function DELETE(request, { params }) {
  try {
    const { id } = await params;
    const deleted = await deleteModelApiKey(id);
    if (!deleted) {
      return NextResponse.json({ error: "Model key not found" }, { status: 404 });
    }
    return NextResponse.json({ message: "Model key deleted" });
  } catch (error) {
    console.error("Error deleting model key:", error);
    return NextResponse.json({ error: error.message || "Failed to delete model key" }, { status: 500 });
  }
}
