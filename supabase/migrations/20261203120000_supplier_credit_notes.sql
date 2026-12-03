-- Supplier credit notes, with a stock treatment chosen per line.
--
-- WHY
-- VOLORA had no way to capture a supplier credit note. Supplier reconciliation could only report
-- "Supplier credit note — not captured in VOLORA". When goods go back to a supplier the financial
-- credit and the physical stock are two different things: some returned goods come back into usable
-- stock, most are discarded (damaged, expired, contaminated). A credit note therefore records, per
-- line, how its goods are treated:
--   return_to_stock  goods physically back and usable: stock is increased when the note is posted,
--                    and only after the poster confirms the goods were received back and inspected;
--   write_off        goods discarded: stock is NOT increased; the quantity, value, reason, date and
--                    user are recorded as a write-off;
--   no_goods         a price/financial credit with no goods (e.g. an overcharge): no stock effect.
-- Capturing (Draft) never moves stock. Posting is a status claim (Draft -> Posting -> Posted) so two
-- people cannot post the same note twice; reversal (Posted -> Reversing -> Reversed) posts reversing
-- movements and never deletes the original. A posted or reversed note cannot be deleted (trigger).
--
-- SECURITY: company scoped; RLS on with no policies (service role only, like every newer table).
-- Additive only: three new tables; no existing table, row or column changes.
--
-- ROLLBACK (only while no credit note has been posted):
--   drop table if exists public.vyron_supplier_credit_note_events;
--   drop table if exists public.vyron_supplier_credit_note_lines;
--   drop table if exists public.vyron_supplier_credit_notes;
--   drop function if exists public.vyron_supplier_credit_note_guard_delete();

create table if not exists public.vyron_supplier_credit_notes (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null,
  supplier_id uuid not null,
  supplier_name text not null,
  credit_note_number text not null,
  credit_note_date date not null,
  -- The supplier invoice being credited: a register invoice or an invoice approved in Invoice Intelligence.
  original_invoice_origin text null,
  original_invoice_id uuid null,
  original_invoice_number text null,
  goods_receipt_id uuid null,
  goods_receipt_number text null,
  status text not null default 'Draft',
  source text not null default 'manual',
  subtotal numeric(14,2) not null default 0,
  vat numeric(14,2) not null default 0,
  total numeric(14,2) not null default 0,
  notes text null,
  -- The accounts configured when it was posted (or what was missing), kept with the note.
  accounting_snapshot jsonb not null default '{}'::jsonb,
  created_by text not null,
  created_by_user_id text null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  posted_by text null,
  posted_by_user_id text null,
  posted_at timestamptz null,
  reversed_by text null,
  reversed_by_user_id text null,
  reversed_at timestamptz null,
  reversal_reason text null,
  constraint vyron_supplier_credit_notes_status check (status in ('Draft', 'Posting', 'Posted', 'Reversing', 'Reversed')),
  constraint vyron_supplier_credit_notes_source check (source in ('manual', 'import')),
  constraint vyron_supplier_credit_notes_origin check (original_invoice_origin is null or original_invoice_origin in ('register', 'document')),
  constraint vyron_supplier_credit_notes_number_present check (length(btrim(credit_note_number)) > 0),
  constraint vyron_supplier_credit_notes_amounts check (subtotal >= 0 and vat >= 0 and total >= 0)
);
-- One credit note number per supplier per company: a second import or capture of the same note is refused.
create unique index if not exists uq_vyron_supplier_credit_notes_number
  on public.vyron_supplier_credit_notes (company_id, supplier_id, upper(btrim(credit_note_number)));
create index if not exists ix_vyron_supplier_credit_notes_company on public.vyron_supplier_credit_notes (company_id, credit_note_date desc);
create index if not exists ix_vyron_supplier_credit_notes_invoice on public.vyron_supplier_credit_notes (company_id, original_invoice_id);

create table if not exists public.vyron_supplier_credit_note_lines (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null,
  credit_note_id uuid not null references public.vyron_supplier_credit_notes (id) on delete cascade,
  sort_order integer not null default 0,
  stock_item_id uuid null,
  original_invoice_line_id uuid null,
  goods_receipt_line_id uuid null,
  item_name text not null,
  quantity numeric(18,6) not null,
  unit text null,
  unit_cost numeric(14,4) not null,
  vat_rate numeric(5,2) not null default 0,
  line_excl numeric(14,2) not null default 0,
  line_vat numeric(14,2) not null default 0,
  line_total numeric(14,2) not null default 0,
  stock_treatment text null,
  write_off_reason text null,
  created_at timestamptz not null default now(),
  constraint vyron_supplier_credit_note_lines_qty check (quantity > 0),
  constraint vyron_supplier_credit_note_lines_cost check (unit_cost >= 0),
  constraint vyron_supplier_credit_note_lines_vat check (vat_rate >= 0 and vat_rate <= 100),
  constraint vyron_supplier_credit_note_lines_treatment check (stock_treatment is null or stock_treatment in ('return_to_stock', 'write_off', 'no_goods')),
  constraint vyron_supplier_credit_note_lines_write_off_reason check (stock_treatment is distinct from 'write_off' or length(btrim(coalesce(write_off_reason, ''))) > 0),
  constraint vyron_supplier_credit_note_lines_return_item check (stock_treatment is distinct from 'return_to_stock' or stock_item_id is not null)
);
create index if not exists ix_vyron_supplier_credit_note_lines_note on public.vyron_supplier_credit_note_lines (credit_note_id, sort_order);
create index if not exists ix_vyron_supplier_credit_note_lines_invoice_line on public.vyron_supplier_credit_note_lines (company_id, original_invoice_line_id);

create table if not exists public.vyron_supplier_credit_note_events (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null,
  credit_note_id uuid not null references public.vyron_supplier_credit_notes (id) on delete cascade,
  event text not null,
  actor text not null,
  actor_user_id text null,
  detail jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists ix_vyron_supplier_credit_note_events_note on public.vyron_supplier_credit_note_events (credit_note_id, created_at);

-- A credit note that has reached stock or the register is never deleted, and neither are its lines or history.
create or replace function public.vyron_supplier_credit_note_guard_delete()
returns trigger
language plpgsql
as $$
declare
  note_status text;
begin
  if tg_table_name = 'vyron_supplier_credit_notes' then
    note_status := old.status;
  else
    select status into note_status from public.vyron_supplier_credit_notes where id = old.credit_note_id;
  end if;
  if note_status is not null and note_status <> 'Draft' then
    raise exception 'A % supplier credit note cannot be deleted; reverse it instead.', note_status using errcode = '23514';
  end if;
  return old;
end;
$$;

drop trigger if exists trg_vyron_supplier_credit_notes_guard_delete on public.vyron_supplier_credit_notes;
create trigger trg_vyron_supplier_credit_notes_guard_delete
  before delete on public.vyron_supplier_credit_notes
  for each row execute function public.vyron_supplier_credit_note_guard_delete();
drop trigger if exists trg_vyron_supplier_credit_note_lines_guard_delete on public.vyron_supplier_credit_note_lines;
create trigger trg_vyron_supplier_credit_note_lines_guard_delete
  before delete on public.vyron_supplier_credit_note_lines
  for each row execute function public.vyron_supplier_credit_note_guard_delete();
drop trigger if exists trg_vyron_supplier_credit_note_events_guard_delete on public.vyron_supplier_credit_note_events;
create trigger trg_vyron_supplier_credit_note_events_guard_delete
  before delete on public.vyron_supplier_credit_note_events
  for each row execute function public.vyron_supplier_credit_note_guard_delete();

alter table public.vyron_supplier_credit_notes enable row level security;
alter table public.vyron_supplier_credit_note_lines enable row level security;
alter table public.vyron_supplier_credit_note_events enable row level security;
revoke all on public.vyron_supplier_credit_notes from anon, authenticated;
revoke all on public.vyron_supplier_credit_note_lines from anon, authenticated;
revoke all on public.vyron_supplier_credit_note_events from anon, authenticated;
grant select, insert, update, delete on public.vyron_supplier_credit_notes to service_role;
grant select, insert, update, delete on public.vyron_supplier_credit_note_lines to service_role;
grant select, insert, update, delete on public.vyron_supplier_credit_note_events to service_role;

notify pgrst, 'reload schema';
