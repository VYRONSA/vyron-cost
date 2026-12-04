-- Supplier credit notes: posting is refused by the database until the company's accounting settings
-- are configured and verified.
--
-- WHY
-- Owner instruction (2026-12-04): do not enable financial posting of supplier credit notes until all
-- required accounting settings are configured and verified. The application refuses it too (commit
-- c02cc6e), but the database enforces it independently of which application version is deployed.
--
-- RULE
-- A credit note may move Draft -> Posting only when the company has a vyron_company_financial_settings
-- row whose default_inventory_asset_account_id AND default_stock_adjustment_account_id are both set and
-- each names a vyron_financial_accounts row OF THE SAME COMPANY. No account is assumed or created.
-- Drafts can still be captured, edited and deleted. Reversal (Posted -> Reversing) is not affected.
--
-- Additive only: one function and one trigger on the new table vyron_supplier_credit_notes
-- (migration 20261203120000). No existing table, row or column changes.
--
-- ROLLBACK:
--   drop trigger if exists trg_vyron_supplier_credit_notes_posting_gate on public.vyron_supplier_credit_notes;
--   drop function if exists public.vyron_supplier_credit_note_posting_gate();

create or replace function public.vyron_supplier_credit_note_posting_gate()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
declare
  inventory_id uuid;
  write_off_id uuid;
  missing text[] := '{}';
begin
  if new.status = 'Posting' and old.status is distinct from 'Posting' then
    select s.default_inventory_asset_account_id, s.default_stock_adjustment_account_id
      into inventory_id, write_off_id
      from public.vyron_company_financial_settings s
     where s.company_id = new.company_id
     limit 1;

    if inventory_id is null or not exists (
      select 1 from public.vyron_financial_accounts a where a.id = inventory_id and a.company_id = new.company_id
    ) then
      missing := array_append(missing, 'inventory asset account');
    end if;
    if write_off_id is null or not exists (
      select 1 from public.vyron_financial_accounts a where a.id = write_off_id and a.company_id = new.company_id
    ) then
      missing := array_append(missing, 'stock write-off / adjustment account');
    end if;

    if array_length(missing, 1) is not null then
      raise exception 'Posting is disabled until the accounting settings are configured and verified: % (Settings → Financial mapping).',
        array_to_string(missing, '; ')
        using errcode = '23514';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_vyron_supplier_credit_notes_posting_gate on public.vyron_supplier_credit_notes;
create trigger trg_vyron_supplier_credit_notes_posting_gate
  before update of status on public.vyron_supplier_credit_notes
  for each row execute function public.vyron_supplier_credit_note_posting_gate();

notify pgrst, 'reload schema';
