alter table public.invoice_payments
  add column checkout_expires_at timestamptz,
  add column checkout_retired_at timestamptz;

create function public.begin_invoice_checkout(p_invoice uuid, p_provider text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  inv public.invoices;
  pay public.invoice_payments;
  v_user uuid := auth.uid();
  v_cfg jsonb;
  v_rate numeric;
  v_amount numeric(12, 2);
  v_currency text;
  v_expiry timestamptz;
  v_state text := 'create';
begin
  if v_user is null or coalesce(auth.jwt() ->> 'is_anonymous', 'false') = 'true' then
    raise exception 'Sesión requerida' using errcode = '42501';
  end if;
  if p_provider is null or p_provider not in ('moncash', 'stripe') then
    raise exception 'Método de pago no válido';
  end if;

  select * into inv from public.invoices where id = p_invoice for update;
  if not found or not ((inv.org_id is null and inv.owner_id = v_user)
                       or (inv.org_id is not null and public.is_org_member(inv.org_id))) then
    raise exception 'Factura no encontrada' using errcode = '42501';
  end if;
  if inv.status <> 'PENDING' then raise exception 'Esta factura ya no está pendiente'; end if;
  if inv.amount_usd <= 0 then raise exception 'Esta factura no requiere pago'; end if;

  select value into v_cfg from public.platform_settings where key = 'payments';
  if not coalesce((v_cfg -> 'providers' ->> p_provider)::boolean, false) then
    raise exception 'Este método de pago no está disponible';
  end if;

  select * into pay from public.invoice_payments
   where invoice_id = inv.id and checkout_retired_at is null
     and ((checkout_url is null and status = 'CREATED')
          or (checkout_url is not null and status not in ('PAID', 'REFUND_DUE')))
   order by (checkout_url is not null) desc,
            coalesce(checkout_expires_at, created_at + interval '62 minutes') desc
   limit 1 for update;

  if found then
    if pay.checkout_url is not null then
      v_expiry := coalesce(pay.checkout_expires_at, pay.created_at + interval '62 minutes');
      if v_expiry > now() then
        if pay.provider <> p_provider or pay.created_by <> v_user or pay.status <> 'CREATED' then
          return jsonb_build_object('state', 'active');
        end if;
        v_state := 'reuse';
      elsif pay.provider = 'moncash' and v_expiry + interval '2 minutes' > now() then
        return jsonb_build_object('state', 'active');
      else
        return jsonb_build_object('state', 'reconcile', 'payment_id', pay.id, 'provider', pay.provider,
                                  'order_id', pay.order_id, 'provider_ref', pay.provider_ref);
      end if;
    elsif pay.created_at > now() - interval '1 minute' then
      return jsonb_build_object('state', 'active');
    else
      update public.invoice_payments set status = 'EXPIRED', checkout_retired_at = now() where id = pay.id;
    end if;
  end if;

  if v_state = 'create' then
    if (select count(*) from public.invoice_payments
          where invoice_id = inv.id and created_at > now() - interval '1 hour') >= 10 then
      raise exception 'Demasiados intentos. Espera unos minutos.';
    end if;
    if p_provider = 'moncash' then
      v_rate := (v_cfg ->> 'usd_htg_rate')::numeric;
      if v_rate is null or v_rate <= 0 then raise exception 'Tasa de cambio no configurada'; end if;
      v_amount := round(inv.amount_usd * v_rate, 0);
      v_currency := 'HTG';
    else
      v_amount := inv.amount_usd;
      v_currency := 'USD';
    end if;

    insert into public.invoice_payments (invoice_id, provider, order_id, amount, currency, usd_htg_rate, created_by)
    values (inv.id, p_provider, to_char(now(), 'YYYYMMDD') || lpad(nextval('public.payment_order_seq')::text, 8, '0'),
            v_amount, v_currency, v_rate, v_user)
    returning * into pay;
  end if;

  return jsonb_build_object('state', v_state, 'payment_id', pay.id, 'order_id', pay.order_id, 'amount', pay.amount::text,
                            'currency', pay.currency, 'invoice_number', inv.number, 'description', inv.description,
                            'checkout_url', pay.checkout_url);
end;
$$;
revoke all on function public.begin_invoice_checkout(uuid, text) from public, anon, authenticated, service_role;
grant execute on function public.begin_invoice_checkout(uuid, text) to authenticated;

-- The prior Edge entry point can start a fresh attempt during deployment, but never an overlapping one.
create or replace function public.start_invoice_payment(p_invoice uuid, p_provider text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_checkout jsonb;
begin
  v_checkout := public.begin_invoice_checkout(p_invoice, p_provider);
  if v_checkout ->> 'state' <> 'create' then raise exception 'Ya hay un pago en curso'; end if;
  return v_checkout;
end;
$$;

create function public.store_invoice_checkout(p_payment uuid, p_provider_ref text, p_url text, p_expires_at timestamptz)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if p_url is null or p_url not like 'https://%' or length(p_url) > 4096
     or p_expires_at is null or p_expires_at <= now() or p_expires_at > now() + interval '1 day' then
    raise exception 'Enlace o vencimiento inválido';
  end if;

  update public.invoice_payments set provider_ref = p_provider_ref, checkout_url = p_url, checkout_expires_at = p_expires_at
   where id = p_payment and status = 'CREATED' and checkout_retired_at is null and checkout_url is null
     and created_at > now() - interval '1 minute';
  if not found then raise exception 'El intento ya no acepta un enlace'; end if;
end;
$$;
revoke all on function public.store_invoice_checkout(uuid, text, text, timestamptz) from public, anon, authenticated, service_role;
grant execute on function public.store_invoice_checkout(uuid, text, text, timestamptz) to service_role;

create or replace function public.attach_payment_checkout(p_payment uuid, p_provider_ref text, p_url text)
returns void language sql security definer set search_path = '' as $$
  select public.store_invoice_checkout(p_payment, p_provider_ref, p_url, now() + interval '62 minutes');
$$;

create function public.retire_invoice_checkout(p_payment uuid)
returns void language plpgsql security definer set search_path = '' as $$
begin
  update public.invoice_payments
     set status = case when status = 'CREATED' then 'EXPIRED' else status end,
         checkout_retired_at = now()
   where id = p_payment and status not in ('PAID', 'REFUND_DUE') and checkout_retired_at is null
     and (checkout_url is null or coalesce(checkout_expires_at, created_at + interval '62 minutes') +
          case when provider = 'moncash' then interval '2 minutes' else interval '0' end <= now());
end;
$$;
revoke all on function public.retire_invoice_checkout(uuid) from public, anon, authenticated, service_role;
grant execute on function public.retire_invoice_checkout(uuid) to service_role;

create function public.confirm_invoice_checkout_closed(p_provider text, p_order_id text, p_status text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if p_status is null or p_status not in ('FAILED', 'EXPIRED') then raise exception 'Estado no válido'; end if;
  update public.invoice_payments
     set status = p_status, checkout_retired_at = now(),
         error = case when p_status = 'FAILED' then 'Rechazado por el proveedor' else 'Venció sin pagar' end
   where provider = p_provider and order_id = p_order_id and status not in ('PAID', 'REFUND_DUE')
     and checkout_retired_at is null;
end;
$$;
revoke all on function public.confirm_invoice_checkout_closed(text, text, text) from public, anon, authenticated, service_role;
grant execute on function public.confirm_invoice_checkout_closed(text, text, text) to service_role;

-- Settlement and checkout both lock the invoice before locking an attempt.
alter function public.record_invoice_payment(text, text, text, numeric, text, text, text, jsonb)
  rename to record_invoice_payment_locked;
revoke all on function public.record_invoice_payment_locked(text, text, text, numeric, text, text, text, jsonb)
  from public, anon, authenticated, service_role;

create function public.record_invoice_payment(
  p_provider text, p_order_id text, p_provider_ref text, p_amount numeric, p_currency text,
  p_payer text default null, p_event_id text default null, p_payload jsonb default '{}'::jsonb)
returns text language plpgsql security definer set search_path = '' as $$
declare v_provider_ref text;
begin
  perform 1 from public.invoices where id =
    (select invoice_id from public.invoice_payments where provider = p_provider and order_id = p_order_id)
    for update;
  select provider_ref into v_provider_ref from public.invoice_payments
   where provider = p_provider and order_id = p_order_id for update;
  if p_provider = 'stripe' and v_provider_ref is not null and p_provider_ref is distinct from v_provider_ref then
    return 'reference_mismatch';
  end if;
  return public.record_invoice_payment_locked(p_provider, p_order_id, p_provider_ref, p_amount, p_currency,
                                               p_payer, p_event_id, p_payload);
end;
$$;
revoke all on function public.record_invoice_payment(text, text, text, numeric, text, text, text, jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.record_invoice_payment(text, text, text, numeric, text, text, text, jsonb)
  to service_role;

revoke select (payer) on public.invoice_payments from authenticated;
create or replace view public.invoice_payments_view with (security_invoker = false, security_barrier = true) as
select ip.id, ip.invoice_id, ip.provider, ip.status, ip.order_id, ip.amount, ip.currency, ip.usd_htg_rate,
       ip.provider_ref, ip.payer, ip.error, ip.created_at, ip.paid_at,
       i.number as invoice_number, i.amount_usd, i.audience, o.name as org_name,
       coalesce(nullif(p.full_name, ''), trim(coalesce(p.first_name, '') || ' ' || coalesce(p.last_name, ''))) as owner_name
from public.invoice_payments ip
join public.invoices i on i.id = ip.invoice_id
left join public.organizations o on o.id = i.org_id
left join public.profiles p on p.id = i.owner_id
where public.has_role('admin');

notify pgrst, 'reload schema';
