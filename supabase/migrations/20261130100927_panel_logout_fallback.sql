-- Permite cerrar la sesión del JWT autenticado cuando la API de Auth falla.
create function public.revoke_panel_session() returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  caller_id uuid := auth.uid();
  target_id uuid := substring(auth.jwt() ->> 'session_id'
    from '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$')::uuid;
begin
  if caller_id is null or target_id is null then return false; end if;

  delete from auth.sessions as s where s.id = target_id and s.user_id = caller_id;
  return not exists (select 1 from auth.sessions as s where s.id = target_id);
end;
$$;

revoke all on function public.revoke_panel_session() from public, anon, authenticated, service_role;
grant execute on function public.revoke_panel_session() to authenticated;

notify pgrst, 'reload schema';
