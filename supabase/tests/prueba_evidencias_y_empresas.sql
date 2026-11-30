begin;

do $$
declare
  owner_id uuid := gen_random_uuid();
  member_id uuid := gen_random_uuid();
  outsider_id uuid := gen_random_uuid();
  company_id uuid;
  mission_id uuid;
  contribution_id uuid;
  legacy_id uuid;
  photo text := owner_id::text || '/aporte.jpg';
  replacement text := owner_id::text || '/correccion.png';
  company_photo text := owner_id::text || '/establishments/local.jpg';
  unlinked_photo text := owner_id::text || '/establishments/privada.jpg';
  identity_document text := owner_id::text || '/org-docs/identidad.pdf';
  foreign_photo text := outsider_id::text || '/foto.jpg';
  invalid_paths text[];
  point extensions.geography := 'SRID=4326;POINT(-72.30 18.545)';
begin
  insert into auth.users (id, aud, role, email) values
    (owner_id, 'authenticated', 'authenticated', 'titular-evidencia@example.test'),
    (member_id, 'authenticated', 'authenticated', 'miembro-evidencia@example.test'),
    (outsider_id, 'authenticated', 'authenticated', 'tercero-evidencia@example.test');
  update public.profiles set phone = '+50937001234' where id = owner_id;

  insert into public.organizations (name, sector, representative_name, status, created_by)
  values ('Empresa de prueba', 'Salud', 'Titular de prueba', 'APPROVED', owner_id) returning id into company_id;
  insert into public.organization_members (org_id, user_id, member_role)
  values (company_id, owner_id, 'owner'), (company_id, member_id, 'member');
  insert into storage.objects (bucket_id, name) values
    ('evidence', photo), ('evidence', replacement), ('evidence', company_photo),
    ('evidence', unlinked_photo), ('evidence', identity_document), ('evidence', foreign_photo);
  insert into public.org_establishments (org_id, name, category, location, photo_paths, created_by)
  values (company_id, 'Local de prueba', 'Otro', point, array[company_photo, identity_document, photo], owner_id);

  select id into strict mission_id from public.missions where code = 'HT-LIBRE';
  insert into public.mission_contributions (mission_id, user_id, idempotency_key, name, category, location, captured_at, status)
  values (mission_id, owner_id, gen_random_uuid(), 'Aporte antiguo', 'Otro', point, now(), 'NEEDS_CHANGES') returning id into legacy_id;

  execute 'set local role authenticated';
  perform set_config('request.jwt.claims', json_build_object('sub', owner_id, 'role', 'authenticated')::text, true);
  foreach invalid_paths slice 1 in array array[
    array[null::text], array[owner_id::text || '/sin-subir.jpg'], array[foreign_photo], array[identity_document], array[company_photo]
  ] loop
    begin
      insert into public.mission_contributions (mission_id, idempotency_key, name, category, location, captured_at, photo_paths)
      values (mission_id, gen_random_uuid(), 'Aporte sintético', 'Otro', point, now(), invalid_paths);
      raise exception 'Se aceptó una referencia inválida de evidencia';
    exception when check_violation then null;
    end;
  end loop;
  begin
    insert into public.mission_contributions (mission_id, idempotency_key, name, category, location, captured_at)
    values (mission_id, gen_random_uuid(), 'Aporte sintético', 'Otro', point, now());
    raise exception 'Se aceptó un aporte sin evidencia';
  exception when check_violation then null;
  end;
  insert into public.mission_contributions (mission_id, idempotency_key, name, category, location, captured_at, photo_paths)
  values (mission_id, gen_random_uuid(), 'Aporte sintético', 'Otro', point, now(), array[photo]) returning id into contribution_id;

  if (public.resubmit_contribution(legacy_id, 'Corrección histórica', 'Otro', null, null)).status <> 'SUBMITTED' then
    raise exception 'Una corrección sin cambiar evidencia histórica debe seguir disponible';
  end if;
  execute 'reset role';
  update public.mission_contributions set status = 'NEEDS_CHANGES' where id = contribution_id;
  execute 'set local role authenticated';
  begin
    perform public.resubmit_contribution(contribution_id, 'Corrección', 'Otro', null, null, p_photo_paths => array[identity_document]);
    raise exception 'Se aceptó un documento corporativo en una corrección';
  exception when check_violation then null;
  end;
  if (public.resubmit_contribution(contribution_id, 'Corrección', 'Otro', null, null, p_photo_paths => array[replacement])).photo_paths
    is distinct from array[replacement] then
    raise exception 'No se conservó la nueva evidencia válida';
  end if;

  perform set_config('request.jwt.claims', json_build_object('sub', member_id, 'role', 'authenticated')::text, true);
  if not exists (select 1 from storage.objects where name = company_photo)
    or exists (select 1 from storage.objects where name in (unlinked_photo, identity_document, photo, replacement)) then
    raise exception 'El miembro solo debe ver las fotos vinculadas al establecimiento';
  end if;
  if (select phone from public.organization_members_view where user_id = owner_id) is distinct from '+509 •••• 1234' then
    raise exception 'La vista de miembros debe enmascarar el teléfono antes de entregarlo';
  end if;

  perform set_config('request.jwt.claims', json_build_object('sub', outsider_id, 'role', 'authenticated')::text, true);
  if exists (select 1 from storage.objects where name = company_photo)
    or exists (select 1 from public.organization_members_view where user_id = owner_id) then
    raise exception 'Un tercero no debe ver el establecimiento ni el directorio ajeno';
  end if;
end $$;

rollback;
