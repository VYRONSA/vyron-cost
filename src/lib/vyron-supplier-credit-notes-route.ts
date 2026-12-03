import { NextResponse } from "next/server";
import { getSupabaseAdmin, isSupabaseServiceRoleConfigured } from "@/lib/supabase-server";
import { resolveApiCompanyId } from "@/lib/vyron-api-workspace";
import { requireAuditActorName, requireWorkspacePermission, workspaceAccessErrorResponse } from "@/lib/vyron-workspace-access";
import { SupplierCreditNoteError, type Actor } from "@/lib/vyron-supplier-credit-notes";
import type { SupabaseClient } from "@supabase/supabase-js";

/** Shared preamble for the supplier credit note routes: service role, permission, company, verified actor. */
export async function creditNoteContext(permission: string): Promise<
  { ok: true; supabase: SupabaseClient; companyId: string; actor: Actor } | { ok: false; response: NextResponse }
> {
  if (!isSupabaseServiceRoleConfigured()) {
    return { ok: false, response: NextResponse.json({ ok: false, error: "SUPABASE_SERVICE_ROLE_KEY is required." }, { status: 500 }) };
  }
  const supabase = getSupabaseAdmin();
  if (!supabase) return { ok: false, response: NextResponse.json({ ok: false, error: "Supabase unavailable." }, { status: 500 }) };
  const session = await requireWorkspacePermission(permission);
  const companyId = await resolveApiCompanyId();
  if (!companyId) return { ok: false, response: NextResponse.json({ ok: false, error: "No active workspace company." }, { status: 400 }) };
  const name = await requireAuditActorName();
  return { ok: true, supabase, companyId, actor: { name, userId: session.userId ?? null } };
}

export function creditNoteErrorResponse(error: unknown, fallback: string) {
  if (error instanceof SupplierCreditNoteError) {
    return NextResponse.json({ ok: false, error: error.message }, { status: error.status });
  }
  return workspaceAccessErrorResponse(error, fallback);
}
