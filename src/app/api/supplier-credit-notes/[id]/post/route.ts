import { NextRequest, NextResponse } from "next/server";
import { postSupplierCreditNote } from "@/lib/vyron-supplier-credit-notes";
import { creditNoteContext, creditNoteErrorResponse } from "@/lib/vyron-supplier-credit-notes-route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** POST { confirmedTotal, returnVerified }: post after the confirmation screen. */
export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  const body = await request.json().catch(() => ({}));
  try {
    const ctx = await creditNoteContext("supplier_credit_notes.post");
    if (!ctx.ok) return ctx.response;
    const result = await postSupplierCreditNote(
      ctx.supabase,
      ctx.companyId,
      id,
      { confirmedTotal: Number(body?.confirmedTotal), returnVerified: body?.returnVerified === true },
      ctx.actor
    );
    return NextResponse.json({ ok: true, ...result });
  } catch (error) {
    return creditNoteErrorResponse(error, "Could not post the credit note.");
  }
}
