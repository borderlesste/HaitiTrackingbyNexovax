create table public.billing_lookup_limits (
  scope text not null check (scope in ('moncash_return', 'account')),
  subject bytea not null,
  window_started_at timestamptz not null,
  used integer not null check (used > 0),
  primary key (scope, subject)
);
alter table public.billing_lookup_limits enable row level security;
revoke all on public.billing_lookup_limits from public, anon, authenticated, service_role;
create index billing_lookup_limits_prune_idx on public.billing_lookup_limits (scope, window_started_at);

-- Return zero to allow provider access, positive seconds to retry, or -1 for a recorded MonCash receipt.
create function public.claim_billing_lookup(
  p_transaction text default null, p_account uuid default null
) returns integer language plpgsql security definer set search_path = '' as $$
declare
  v_scope text;
  v_subject bytea;
  v_capacity integer;
  v_now timestamptz;
  v_started_at timestamptz;
begin
  if p_transaction is not null and p_account is null and p_transaction ~ '^[0-9A-Za-z-]{1,40}$' then
    v_scope := 'moncash_return';
    v_subject := decode('00', 'hex');
    v_capacity := 120;
  elsif p_transaction is null and p_account is not null then
    v_scope := 'account';
    v_subject := sha256(convert_to(p_account::text, 'UTF8'));
    v_capacity := 12;
  else
    raise exception 'Invalid lookup scope' using errcode = '22023';
  end if;

  v_now := clock_timestamp();
  insert into public.billing_lookup_limits as quota (scope, subject, window_started_at, used)
  values (v_scope, v_subject, v_now, 1)
  on conflict (scope, subject) do update
    set used = case when quota.window_started_at <= v_now - interval '1 minute' then 1 else quota.used + 1 end,
        window_started_at = case when quota.window_started_at <= v_now - interval '1 minute' then v_now
                                 else quota.window_started_at end
  where quota.window_started_at <= v_now - interval '1 minute' or quota.used < v_capacity;

  if not found then
    select window_started_at into v_started_at
      from public.billing_lookup_limits where scope = v_scope and subject = v_subject;
    return greatest(1, ceil(extract(epoch from (v_started_at + interval '1 minute' - clock_timestamp())))::integer);
  end if;

  delete from public.billing_lookup_limits quota using (
    select scope, subject from public.billing_lookup_limits
     where scope = v_scope and window_started_at < v_now - interval '1 day'
     order by window_started_at limit 100 for update skip locked
  ) stale where quota.scope = stale.scope and quota.subject = stale.subject;

  if p_transaction is not null and exists (
    select 1 from public.payment_events where provider = 'moncash' and event_id = 'txn:' || p_transaction
      and result in ('paid', 'already_paid', 'refund_due')
  ) then
    return -1;
  end if;
  return 0;
end;
$$;
revoke all on function public.claim_billing_lookup(text, uuid) from public, anon, authenticated, service_role;
grant execute on function public.claim_billing_lookup(text, uuid) to service_role;

notify pgrst, 'reload schema';
