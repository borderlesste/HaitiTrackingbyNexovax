create or replace function public.block_restricted_user() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is not null and new.user_id is distinct from auth.uid() then
    raise exception 'La cuenta debe coincidir con la sesión' using errcode = '42501';
  end if;
  if public.is_restricted(new.user_id) then
    raise exception 'Tu cuenta está restringida. Contacta con soporte.' using errcode = '42501';
  end if;
  return new;
end;
$$;
revoke all on function public.block_restricted_user() from public, anon, authenticated;

create or replace function public.limit_open_contributions() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if exists (select 1 from public.missions where id = new.mission_id and open_contribution) then
    perform pg_advisory_xact_lock(hashtextextended('open_contributions:' || new.user_id::text, 0));

    -- El móvil reconoce la colisión UUID como confirmación de un reintento.
    if (select count(*) from public.mission_contributions
         where user_id = new.user_id and mission_id = new.mission_id
           and created_at > now() - interval '24 hours') >= 30
       and not exists (select 1 from public.mission_contributions
                        where idempotency_key = new.idempotency_key
                          and user_id = new.user_id and mission_id = new.mission_id) then
      raise exception 'Alcanzaste el límite diario de aportes libres' using errcode = 'P0001';
    end if;
  end if;
  return new;
end;
$$;

create function public.validate_contribution_photos() returns trigger
language plpgsql security invoker set search_path = '' as $$
begin
  if auth.uid() is null or (tg_op = 'UPDATE' and new.photo_paths is not distinct from old.photo_paths) then
    return new;
  end if;

  if cardinality(new.photo_paths) = 0 or exists (
    select 1 from unnest(new.photo_paths) as photo(path)
    where path is null or path !~ ('^' || new.user_id::text || '/[^/]+\.(jpg|jpeg|png)$')
      or not exists (select 1 from storage.objects o where o.bucket_id = 'evidence' and o.name = path)
  ) then
    raise exception 'Adjunta una foto de evidencia registrada en tu cuenta' using errcode = '23514';
  end if;
  return new;
end;
$$;
revoke all on function public.validate_contribution_photos() from public, anon, authenticated;

create trigger validate_contribution_photos
before insert or update of photo_paths on public.mission_contributions
for each row execute function public.validate_contribution_photos();

create policy "empresa: leer fotos de sus establecimientos" on storage.objects for select to authenticated
using (
  bucket_id = 'evidence'
  and cardinality(storage.foldername(name)) = 2
  and (storage.foldername(name))[2] = 'establishments'
  and exists (
    select 1 from public.org_establishments e
    where e.photo_paths @> array[storage.objects.name] and public.is_org_member(e.org_id)
  )
);

create or replace view public.organization_members_view with (security_invoker = false, security_barrier = true) as
select m.org_id, m.user_id, m.member_role, m.created_at, coalesce(nullif(p.full_name, ''), 'Usuario') as full_name,
       case when length(d.digits) >= 8 then
         case when d.digits like '509%' then '+509 •••• ' else '•••• ' end || right(d.digits, 4)
       end as phone
from public.organization_members m
left join public.profiles p on p.id = m.user_id
cross join lateral (select regexp_replace(p.phone, '\D', '', 'g') as digits) d
where public.is_org_member(m.org_id) or public.has_role('admin');
revoke all on public.organization_members_view from public, anon;

create or replace function public.admin_users()
returns table (
  id uuid, full_name text, email text, phone text, department text, commune text, created_at timestamptz,
  last_sign_in_at timestamptz, roles text[], restricted boolean, restriction_reason text, moncash_phone text,
  contributions integer, approved integer, rejected integer, needs_changes integer, pending integer,
  earned_usd numeric, available_usd numeric, withdrawn_usd numeric
)
language sql stable security definer set search_path = '' as $$
  select u.id,
         coalesce(nullif(p.full_name, ''), trim(coalesce(p.first_name, '') || ' ' || coalesce(p.last_name, ''))),
         u.email::text, coalesce(p.phone, case when coalesce(u.phone, '') = '' then null else '+' || u.phone end),
         p.department, p.commune, u.created_at, u.last_sign_in_at,
         coalesce((select array_agg(r.role::text order by r.role) from public.account_roles r where r.user_id = u.id), '{}'),
         r.user_id is not null, r.reason, mv.phone,
         coalesce(c.total, 0)::int, coalesce(c.approved, 0)::int, coalesce(c.rejected, 0)::int,
         coalesce(c.needs_changes, 0)::int, coalesce(c.pending, 0)::int,
         case when access.is_admin then coalesce(e.earned, 0) end,
         case when access.is_admin then coalesce(e.available, 0) end,
         case when access.is_admin then coalesce(w.withdrawn, 0) end
  from auth.users u
  cross join (select public.has_role('admin') as is_admin) access
  left join public.profiles p on p.id = u.id
  left join public.user_restrictions r on r.user_id = u.id
  left join public.moncash_verifications mv on access.is_admin and mv.user_id = u.id
  left join lateral (
    select count(*) as total,
           count(*) filter (where status = 'APPROVED') as approved,
           count(*) filter (where status = 'REJECTED') as rejected,
           count(*) filter (where status = 'NEEDS_CHANGES') as needs_changes,
           count(*) filter (where status in ('SUBMITTED', 'AUTO_CHECKED', 'HUMAN_REVIEW')) as pending
    from public.mission_contributions where user_id = u.id
  ) c on true
  left join lateral (
    select sum(amount_usd) filter (where status in ('EARNED', 'AVAILABLE', 'WITHDRAWAL_REQUESTED', 'PAID')) as earned,
           sum(amount_usd) filter (where status = 'AVAILABLE') as available
    from public.reward_events where access.is_admin and user_id = u.id
  ) e on true
  left join lateral (
    select sum(amount_usd) filter (where status = 'COMPLETED') as withdrawn
    from public.withdrawal_requests where access.is_admin and user_id = u.id
  ) w on true
  where access.is_admin or (select public.has_role('moderator'))
  order by u.created_at desc;
$$;

notify pgrst, 'reload schema';
