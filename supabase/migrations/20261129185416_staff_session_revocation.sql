-- Los tokens del personal pierden privilegios cuando Auth elimina su sesión.
create or replace function public.has_role(r public.app_role) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.account_roles
    where user_id = (select auth.uid()) and role = r
      and (
        r not in ('admin', 'moderator')
        or (
          (select auth.jwt() ->> 'aal') = 'aal2'
          and exists (
            select 1 from auth.sessions s
            where s.id = (select substring(auth.jwt() ->> 'session_id'
              from '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$')::uuid)
              and s.user_id = (select auth.uid())
              and (s.not_after is null or s.not_after > now())
          )
        )
      )
  );
$$;

create or replace function public.is_panel_staff() returns boolean
language sql stable security invoker set search_path = '' as $$
  select exists (
    select 1 from public.account_roles
    where user_id = (select auth.uid()) and role in ('admin', 'moderator')
      and ((select auth.jwt() ->> 'aal') is distinct from 'aal2' or public.has_role(role))
  );
$$;

notify pgrst, 'reload schema';
