import { NextRequest, NextResponse } from "next/server";
import { reverseSupplierCreditNote } from "@/lib/vyron-supplier-credit-notes";
import { creditNoteContext, creditNoteErrorResponse } from "@/lib/vyron-supplier-credit-notes-route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** POST { reason }: reverse a posted credit note with reversing movements. A write-off reversal restores no stock. */
export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  const body = await request.json().catch(() => ({}));
  try {
    const ctx = await creditNoteContext("supplier_credit_notes.reverse");
    if (!ctx.ok) return ctx.response;
    const result = await reverseSupplierCreditNote(ctx.supabase, ctx.companyId, id, String(body?.reason || ""), ctx.actor);
    return NextResponse.json({ ok: true, ...result });
  } catch (error) {
    return creditNoteErrorResponse(error, "Could not reverse the credit note.");
  }
}
