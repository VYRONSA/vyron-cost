import { NextRequest, NextResponse } from "next/server";
import { memberDisplayName } from "@/lib/vyron-audit-actor";
import { getSupabaseAdmin, isSupabaseServiceRoleConfigured } from "@/lib/supabase-server";
import { requireApiCompanyId } from "@/lib/vyron-api-workspace";
import { requirePackageFeature, requireWorkspacePermission, workspaceAccessErrorResponse } from "@/lib/vyron-workspace-access";
import { createProductionRunsFromPlan, parsePlanRunsRequest, ProductionPlanError } from "@/lib/vyron-production-plan-runs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/production-planning/runs — create production runs from the
 * Production Plan. The company comes from the verified workspace session; the
 * body only says which products to plan and the production date. Quantities,
 * BOMs and costs are recomputed server-side (see vyron-production-plan-runs).
 */
export async function POST(request: NextRequest) {
  if (!isSupabaseServiceRoleConfigured()) {
    return NextResponse.json({ ok: false, error: "SUPABASE_SERVICE_ROLE_KEY is required." }, { status: 500 });
  }
  const supabase = getSupabaseAdmin();
  if (!supabase) return NextResponse.json({ ok: false, error: "Supabase unavailable." }, { status: 500 });

  const body = await request.json().catch(() => ({}));
  try {
    await requirePackageFeature("production_planning");
    const session = await requireWorkspacePermission("manufacturing.runs.create");
    const companyId = await requireApiCompanyId();
    const parsed = parsePlanRunsRequest(body);
    const result = await createProductionRunsFromPlan(supabase, companyId, parsed, await memberDisplayName(supabase, session));
    return NextResponse.json({ ok: true, ...result });
  } catch (error) {
    if (error instanceof ProductionPlanError) {
      return NextResponse.json({ ok: false, error: error.message }, { status: error.status });
    }
    return workspaceAccessErrorResponse(error, "Creating production runs failed.");
  }
}
