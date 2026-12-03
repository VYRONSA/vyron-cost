import { NextRequest, NextResponse } from "next/server";
import {
  deleteSupplierCreditNoteDraft,
  getSupplierCreditNote,
  previewSupplierCreditNotePosting,
  updateSupplierCreditNoteDraft,
} from "@/lib/vyron-supplier-credit-notes";
import { creditNoteContext, creditNoteErrorResponse } from "@/lib/vyron-supplier-credit-notes-route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

/** GET the credit note (lines, stock movements, audit history); ?preview=1 adds what posting would do. */
export async function GET(request: NextRequest, context: RouteContext) {
  const { id } = await context.params;
  try {
    const ctx = await creditNoteContext("suppliers.view");
    if (!ctx.ok) return ctx.response;
    const detail = await getSupplierCreditNote(ctx.supabase, ctx.companyId, id);
    const preview = request.nextUrl.searchParams.get("preview") ? await previewSupplierCreditNotePosting(ctx.supabase, ctx.companyId, id) : null;
    return NextResponse.json({ ok: true, ...detail, preview }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return creditNoteErrorResponse(error, "Could not load the credit note.");
  }
}

/** PATCH: edit a draft (header and lines, including each line's stock treatment). */
export async function PATCH(request: NextRequest, context: RouteContext) {
  const { id } = await context.params;
  const body = await request.json().catch(() => ({}));
  try {
    const ctx = await creditNoteContext("suppliers.edit");
    if (!ctx.ok) return ctx.response;
    const result = await updateSupplierCreditNoteDraft(ctx.supabase, ctx.companyId, id, body, ctx.actor);
    return NextResponse.json({ ok: true, ...result });
  } catch (error) {
    return creditNoteErrorResponse(error, "Could not save the credit note.");
  }
}

/** DELETE: a draft only. A posted credit note is reversed, never deleted. */
export async function DELETE(_request: NextRequest, context: RouteContext) {
  const { id } = await context.params;
  try {
    const ctx = await creditNoteContext("suppliers.edit");
    if (!ctx.ok) return ctx.response;
    return NextResponse.json(await deleteSupplierCreditNoteDraft(ctx.supabase, ctx.companyId, id));
  } catch (error) {
    return creditNoteErrorResponse(error, "Could not delete the draft.");
  }
}
