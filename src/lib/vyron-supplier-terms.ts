/**
 * Supplier payment terms are retired in VOLORA COST.
 *
 * Suppliers no longer carry Terms, and purchase orders never show them. The
 * `payment_terms` column still exists on vyron_cost_suppliers (no schema change
 * was made), and the database gives it a default of '30 Days' — so a row
 * inserted without the column would silently receive Terms again. Every code
 * path that creates a supplier therefore spreads this object into its insert,
 * and no code path writes any other value into the column.
 *
 * Updates simply never include the column: request bodies that send Terms are
 * ignored, not rejected, so older cached screens keep saving everything else.
 */
export const SUPPLIER_TERMS_CLEARED = { payment_terms: null } as const;
