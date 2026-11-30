-- Дополнительные таблицы для Telegram Stars. Существующие users и payments не удаляются.
create table if not exists public.star_orders (
  order_id text primary key,
  telegram_id bigint not null references public.users(telegram_id),
  amount bigint not null check (amount > 0),
  promo_code text,
  bonus_stars bigint not null default 0 check (bonus_stars >= 0),
  status text not null default 'pending' check (status in ('pending', 'paid')),
  created_at timestamptz not null default now()
);

create table if not exists public.promo_codes (
  code text primary key,
  bonus_stars bigint not null check (bonus_stars > 0),
  uses_left integer not null check (uses_left >= 0),
  created_at timestamptz not null default now()
);

alter table public.star_orders enable row level security;
alter table public.promo_codes enable row level security;

create or replace function public.process_star_payment(
  p_telegram_id bigint,
  p_amount bigint,
  p_charge_id text,
  p_order_id text,
  p_promo_code text,
  p_bonus_stars bigint
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_payment_id bigint;
  v_bonus bigint := 0;
  v_balance bigint;
  v_order public.star_orders%rowtype;
begin
  select * into v_order from public.star_orders
    where order_id = p_order_id and telegram_id = p_telegram_id
    for update;
  if not found then
    raise exception 'Order not found';
  end if;
  if v_order.status = 'paid' then
    select balance into v_balance from public.users where telegram_id = p_telegram_id;
    return jsonb_build_object('duplicate', true, 'bonus_stars', 0, 'balance', coalesce(v_balance, 0));
  end if;
  if v_order.amount <> p_amount then
    raise exception 'Payment amount mismatch';
  end if;

  insert into public.payments (telegram_id, amount, currency, telegram_payment_charge_id)
    values (p_telegram_id, p_amount, 'XTR', p_charge_id)
    on conflict (telegram_payment_charge_id) do nothing
    returning id into v_payment_id;
  if v_payment_id is null then
    select balance into v_balance from public.users where telegram_id = p_telegram_id;
    update public.star_orders set status = 'paid' where order_id = p_order_id;
    return jsonb_build_object('duplicate', true, 'bonus_stars', 0, 'balance', coalesce(v_balance, 0));
  end if;

  if p_promo_code is not null and p_bonus_stars > 0 then
    update public.promo_codes
      set uses_left = uses_left - 1
      where code = p_promo_code and bonus_stars = p_bonus_stars and uses_left > 0;
    if found then v_bonus := p_bonus_stars; end if;
  end if;

  insert into public.users (telegram_id, balance)
    values (p_telegram_id, p_amount + v_bonus)
    on conflict (telegram_id) do update
      set balance = public.users.balance + excluded.balance;
  update public.star_orders set status = 'paid' where order_id = p_order_id;
  select balance into v_balance from public.users where telegram_id = p_telegram_id;
  return jsonb_build_object('duplicate', false, 'bonus_stars', v_bonus, 'balance', v_balance);
end;
$$;

revoke all on function public.process_star_payment(bigint, bigint, text, text, text, bigint) from public, anon, authenticated;
grant execute on function public.process_star_payment(bigint, bigint, text, text, text, bigint) to service_role;
