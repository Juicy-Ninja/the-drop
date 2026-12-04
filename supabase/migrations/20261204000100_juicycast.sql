-- Where a drop runs: The Drop app, JuicyCast venue screens (restaurants, bars, waiting rooms), or both.
-- A merchant chooses per drop. A JuicyCast-only drop stays off the app board and its launch alerts,
-- but its page is reachable from the screen QR and it stays on the business profile (invariant #11). A cast drop gets a large QR code and its title on screen,
-- 8-10 seconds each turn of the rotation, for as long as it is live.
--
-- The choice is part of the drop as published: set on draft or scheduled, frozen at go-live with
-- the rest of the drop (invariant #3). Distribution happens in Juicy Ninja Data (JNDC), which
-- receives snapshots of cast drops from lib/juicycast.ts; nothing here changes inventory.

alter table drops add column juicycast boolean not null default false;
alter table drops add column on_app boolean not null default true;
alter table drops add constraint drops_runs_somewhere check (on_app or juicycast);

-- Invariant #3: juicycast joins the frozen set. Whole body re-declared (migrations are append-only).
create or replace function enforce_live_immutability() returns trigger
language plpgsql as $$
begin
  if old.status in ('live', 'gone', 'expired') then
    if new.quantity_total    is distinct from old.quantity_total
    or new.price_cents       is distinct from old.price_cents
    or new.terms             is distinct from old.terms
    or new.redeem_from       is distinct from old.redeem_from
    or new.redeem_until      is distinct from old.redeem_until
    or new.redeem_days       is distinct from old.redeem_days
    or new.redeem_time_start is distinct from old.redeem_time_start
    or new.redeem_time_end   is distinct from old.redeem_time_end
    or new.title             is distinct from old.title
    or new.description       is distinct from old.description
    or new.juicycast         is distinct from old.juicycast
    or new.on_app            is distinct from old.on_app then
      raise exception 'Drop is immutable once live. Create an Encore instead.'
        using errcode = 'P0001';
    end if;
  end if;
  return new;
end $$;
