/**
 * Actual production output provenance.
 *
 * Until 2026-11-25 the completion form pre-filled "actual quantity produced"
 * with the planned quantity, so historical actuals are what the form held when
 * the run was completed — not independent counts. From that release the actual
 * must be typed by staff, and completion writes this audit event
 * (vyron_cost_production_audit_log). A completed run WITH the event carries a
 * staff-entered actual; one without it carries an unverified historical figure.
 * No historical record is changed to make this distinction.
 */
export const ACTUAL_OUTPUT_RECORDED_EVENT = "Actual Output Recorded";

export type ActualOutputSource = "entered" | "unverified";
