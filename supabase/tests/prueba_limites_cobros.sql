begin;
do $$
declare
  cuenta uuid := gen_random_uuid();
  otra_cuenta uuid := gen_random_uuid();
  espera integer;
begin
  if has_function_privilege('anon', 'public.claim_billing_lookup(text,uuid)', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.claim_billing_lookup(text,uuid)', 'EXECUTE')
     or has_table_privilege('service_role', 'public.billing_lookup_limits', 'SELECT') then
    raise exception 'No restringe el acceso a contadores';
  end if;

  insert into public.payment_events (provider, event_id, result) values ('moncash', 'txn:fixture-registrado', 'paid');
  execute 'set local role service_role';
  if public.claim_billing_lookup(p_transaction => 'fixture-registrado') <> -1 then
    raise exception 'No reconoce un aviso existente';
  end if;
  for i in 1..119 loop
    if public.claim_billing_lookup(p_transaction => 'fixture-pendiente-' || i) <> 0 then
      raise exception 'Agotó antes de tiempo el límite de MonCash';
    end if;
  end loop;
  espera := public.claim_billing_lookup(p_transaction => 'fixture-pendiente');
  if espera not between 1 and 60
     or public.claim_billing_lookup(p_transaction => 'fixture-registrado') not between 1 and 60 then
    raise exception 'No limita avisos distintos y registrados con la misma regla';
  end if;

  for i in 1..12 loop
    if public.claim_billing_lookup(p_account => cuenta) <> 0 then
      raise exception 'El límite de MonCash afectó la verificación autenticada';
    end if;
  end loop;
  if public.claim_billing_lookup(p_account => cuenta) not between 1 and 60
     or public.claim_billing_lookup(p_account => otra_cuenta) <> 0 then
    raise exception 'No aísla el límite por cuenta';
  end if;
  execute 'reset role';

  if (select count(*) from public.billing_lookup_limits where scope = 'moncash_return') <> 1 then
    raise exception 'Los avisos crearon contadores por referencia';
  end if;
  update public.billing_lookup_limits set window_started_at = clock_timestamp() - interval '61 seconds'
    where scope = 'moncash_return';
  update public.billing_lookup_limits set window_started_at = clock_timestamp() - interval '25 hours'
    where scope = 'account' and subject = sha256(convert_to(otra_cuenta::text, 'UTF8'));
  execute 'set local role service_role';
  if public.claim_billing_lookup(p_transaction => 'fixture-tardio') <> 0 then
    raise exception 'La ventana agotada impide un aviso tardío válido';
  end if;
  perform public.claim_billing_lookup(p_account => gen_random_uuid());
  execute 'reset role';
  if exists (select 1 from public.billing_lookup_limits where scope = 'account' and subject = sha256(convert_to(otra_cuenta::text, 'UTF8'))) then
    raise exception 'Conservó un contador vencido';
  end if;
end $$;
rollback;
