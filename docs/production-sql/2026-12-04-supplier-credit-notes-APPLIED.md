# Supplier credit notes — migrations applied to production (2026-12-04)

Target: Supabase project `pnbstrqsrfoubdgcgimi` (live VOLORA production; verified by data: Handcrafted company
851d2acb present, 4 companies). Applied with owner authorisation (instruction of 2026-12-04) via
`supabase db query --linked -f`, one transaction per file, each recorded in `supabase_migrations.schema_migrations`
(statements = the exact SQL executed, created_by null).

| Version | Name | Applied |
|---|---|---|
| 20261203120000 | supplier_credit_notes | 2026-12-04 ~09:20 UTC |
| 20261204090000 | supplier_credit_note_posting_gate | 2026-12-04 ~09:21 UTC |

## Pre-migration checks (all passed)
- The three tables and both functions did not exist.
- `vyron_cost_stock_ledger` has no CHECK constraint or trigger that would refuse the new movement types.
- `vyron_company_financial_settings` account columns are foreign keys to `vyron_financial_accounts` (8 FKs).
- Financial settings rows: 0; financial accounts: 0 (no company has accounting configured).
- `service_role` exists; every table and column the credit-note code reads or writes exists (REST `limit=0` checks).

## Post-migration verification
- 3 tables, RLS enabled, 0 policies; anon/authenticated: no grants; service_role: full.
- 9 indexes incl. unique `(company_id, supplier_id, upper(btrim(credit_note_number)))`; 2 FKs (lines/events → note, cascade).
- 4 triggers: delete guard on notes/lines/events; posting gate on notes.
- Gate probe in a transaction that was rolled back: Draft → Posting refused with 23514; 0 rows left.
- Before/after fingerprint identical: stock ledger (3,718 rows, Σin/Σout, latest), stock items (561, Σqty, Σvalue),
  supplier invoices (36, Σtotal), documents (137), BOM lines (1,986), ingredients (564), production runs (265),
  customer invoices (547).
- PostgREST serves the tables (GET returns `[]`, no PGRST205): the credit-note screens no longer report
  "not installed".

## Posting
Posting is refused by the database until the company's inventory asset account and stock write-off / adjustment
account are configured and both belong to that company's chart of accounts. Capture (drafts) works.
The application-side gate (commit c02cc6e) shows the reason on the confirmation screen once deployed.

## Rollback (only while no credit note has been posted)
```sql
drop trigger if exists trg_vyron_supplier_credit_notes_posting_gate on public.vyron_supplier_credit_notes;
drop function if exists public.vyron_supplier_credit_note_posting_gate();
drop table if exists public.vyron_supplier_credit_note_events;
drop table if exists public.vyron_supplier_credit_note_lines;
drop table if exists public.vyron_supplier_credit_notes;
drop function if exists public.vyron_supplier_credit_note_guard_delete();
delete from supabase_migrations.schema_migrations where version in ('20261203120000', '20261204090000');
notify pgrst, 'reload schema';
```
