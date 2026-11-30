insert into public.platform_settings (key, value)
values ('evidence_uploads', '{"require_validation": false}'::jsonb)
on conflict (key) do nothing;

create policy "evidencias: control de carga directa"
on storage.objects as restrictive for insert to authenticated
with check (
  bucket_id <> 'evidence' or exists (
    select 1 from public.platform_settings as setting
    where setting.key = 'evidence_uploads'
      and setting.value -> 'require_validation' = 'false'::jsonb
  )
);
