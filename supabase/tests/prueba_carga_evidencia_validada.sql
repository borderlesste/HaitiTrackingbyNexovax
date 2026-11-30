begin;

-- El esquema de pruebas simula los permisos de Storage del rol de servicio.
grant usage on schema storage to service_role;
grant select, insert on storage.objects to service_role;
insert into storage.buckets (id, name, public) values ('evidence-rollout-test', 'evidence-rollout-test', false);
create policy "prueba: otra política de carga" on storage.objects for insert to authenticated
with check (
  bucket_id = 'evidence-rollout-test'
  or (bucket_id = 'evidence' and (storage.foldername(name))[1] = (select auth.uid())::text)
);

do $$
declare
  owner_id uuid := gen_random_uuid();
  outsider_id uuid := gen_random_uuid();
  original_path text := owner_id::text || '/existente.jpg';
  checked_path text := owner_id::text || '/org-docs/validado.pdf';
  owner_claims text := jsonb_build_object('sub', owner_id, 'role', 'authenticated')::text;
  flag jsonb;
begin
  insert into auth.users (id, aud, role, email) values
    (owner_id, 'authenticated', 'authenticated', 'titular-carga-evidencia@example.test'),
    (outsider_id, 'authenticated', 'authenticated', 'tercero-carga-evidencia@example.test');

  if (select value from public.platform_settings where key = 'evidence_uploads') is distinct from '{"require_validation": false}'::jsonb then
    raise exception 'La actualización debe conservar temporalmente la carga directa';
  end if;
  execute 'set local role authenticated';
  perform set_config('request.jwt.claims', owner_claims, true);
  insert into storage.objects (bucket_id, name) values ('evidence', original_path);
  execute 'reset role';

  foreach flag in array array['{"require_validation": true}', '{"require_validation": "false"}', '{}', 'null']::jsonb[] loop
    update public.platform_settings set value = flag where key = 'evidence_uploads';
    execute 'set local role authenticated';
    begin
      insert into storage.objects (bucket_id, name) values ('evidence', owner_id::text || '/directa.png');
      raise exception 'Una configuración restrictiva permitió una carga directa';
    exception when insufficient_privilege then null;
    end;
    execute 'reset role';
  end loop;

  delete from public.platform_settings where key = 'evidence_uploads';
  execute 'set local role authenticated';
  begin
    insert into storage.objects (bucket_id, name) values ('evidence', owner_id::text || '/sin-configuracion.png');
    raise exception 'La ausencia del ajuste permitió una carga directa';
  exception when insufficient_privilege then null;
  end;
  execute 'reset role';

  insert into public.platform_settings (key, value) values ('evidence_uploads', '{"require_validation": true}');
  execute 'set local role authenticated';
  update public.platform_settings set value = '{"require_validation": false}' where key = 'evidence_uploads';
  if found then raise exception 'Una cuenta ordinaria cambió el requisito de validación'; end if;
  insert into storage.objects (bucket_id, name) values ('evidence-rollout-test', owner_id::text || '/otra.png');
  execute 'set local role service_role';
  perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
  insert into storage.objects (bucket_id, name) values ('evidence', checked_path);

  execute 'set local role authenticated';
  perform set_config('request.jwt.claims', owner_claims, true);
  if (select count(*) from storage.objects where bucket_id = 'evidence' and name in (original_path, checked_path)) <> 2 then
    raise exception 'El titular debe conservar acceso a la evidencia histórica y a la subida por el servidor';
  end if;
  perform set_config('request.jwt.claims', jsonb_build_object('sub', outsider_id, 'role', 'authenticated')::text, true);
  if exists (select 1 from storage.objects where bucket_id = 'evidence' and name in (original_path, checked_path)) then
    raise exception 'Una cuenta ajena vio evidencia privada';
  end if;
end $$;

rollback;
