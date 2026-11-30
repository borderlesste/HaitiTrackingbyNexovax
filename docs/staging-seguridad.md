# Staging de seguridad de Haiti Tracking

Ejecuta las pruebas con cuentas, fotos, documentos, facturas y pagos sintéticos. El entorno local usa un proyecto Supabase temporal en WSL y el entorno alojado requiere proyectos Supabase y Firebase de staging, un dominio HTTPS para el panel y cuentas de prueba de los proveedores. Las operaciones de esta preparación quedan en la máquina local.

## Entorno local reproducible

Desde la raíz del repositorio en WSL, con Docker local activo y Node.js instalado, crea el directorio temporal. Los clientes del equipo usan `127.0.0.1:55321` para la API, el puerto `55322` para PostgreSQL y `127.0.0.1:55324` para el correo de prueba. La CLI publica los puertos en las interfaces de WSL. Ejecuta el conjunto con datos sintéticos en una red de confianza y mantenlo fuera de Internet. [Supabase CLI](https://supabase.com/docs/guides/local-development) · [Configuración local](https://supabase.com/docs/guides/local-development/cli/config)

```bash
export DOCKER_HOST=unix:///var/run/docker.sock
stage_root=$(mktemp -d /tmp/haiti-staging-security.XXXXXXXX)
npx --yes supabase@2.81.3 init --workdir "$stage_root"
cp supabase/config.staging-local.toml "$stage_root/supabase/config.toml"
cp -R supabase/migrations supabase/functions "$stage_root/supabase/"
cp supabase/seed.sql "$stage_root/supabase/"
npx --yes supabase@2.81.3 start --workdir "$stage_root" --exclude imgproxy,supavisor >/dev/null
```

Usa el directorio temporal para las operaciones de Supabase CLI. La cadena aplica las migraciones en orden y carga cuatro misiones de demostración. Los retiros y el cobro permanecen desactivados por defecto. Las funciones Edge cargan sus claves locales del runtime. La CLI desactiva el acceso por teléfono si no hay proveedor SMS. El correo de confirmación y recuperación se recibe en Mailpit. Mantén las credenciales del entorno temporal en archivos ignorados o en el gestor de secretos y registra solo estados, identificadores sintéticos y resultados.

Para detener este conjunto local y conservar sus volúmenes ejecuta `npx --yes supabase@2.81.3 stop --workdir "$stage_root"`.

### Verificación local ejecutada

Docker 29.9.3 y Supabase CLI 2.81.3 aplicaron 19 migraciones sobre PostgreSQL 17.6 con PostGIS 3.3.7, cargaron los datos sintéticos y arrancaron GoTrue, PostgREST, Storage, Edge Runtime, Kong y Mailpit. La API de salud de Auth devolvió HTTP 200.

- Dos cuentas sintéticas iniciaron sesión. La cuenta titular subió una imagen PNG al bucket privado y la adjuntó al aporte. La segunda cuenta recibió una denegación al firmar el objeto y obtuvo una lista vacía al consultar el aporte. La URL de la cuenta titular abrió la imagen y venció en el plazo solicitado. Storage rechazó `text/html` y una carga superior a 10 MiB.
- El gateway devolvió HTTP 401 a una llamada sin sesión de `verify-moncash`. Un JWT real alcanzó el control de entrada del manejador y recibió HTTP 400 por falta del número y código. `billing-payments/checkout` respondió HTTP 401 sin sesión. El webhook de Stripe llegó al manejador y devolvió HTTP 404 con el proveedor desactivado.
- GoTrue envió un correo de recuperación a Mailpit. El enlace produjo el código PKCE para el callback permitido, el intercambio habilitó el cambio de contraseña y la cuenta volvió a autenticarse con la nueva. GoTrue rechazó la contraseña anterior y la reutilización tanto del enlace como del código. Una marca temporal sintética de 11 minutos confirmó el vencimiento de 10 minutos. Las respuestas de recuperación para una cuenta existente y una inexistente compartieron HTTP 200. El inicio con contraseña equivocada y el inicio con una cuenta inexistente compartieron `invalid_credentials`.
- La clasificación de registros locales encontró parámetros de token o código en seis líneas de Kong y dos de Storage. GoTrue registró correos sintéticos. La evidencia conserva conteos. Antes de usar datos reales, verifica la configuración efectiva de los servicios alojados, enmascara parámetros de consulta y cabeceras sensibles en el proxy y la exportación de registros, y limita acceso y retención.

## Configuración de cada componente

| Componente | Configuración de staging |
| --- | --- |
| Supabase | Usa un proyecto de staging independiente, su propio ref, claves y usuarios. Activa PostGIS y ejecuta la cadena versionada. Conserva las claves `service_role` o `sb_secret_` en funciones y procesos internos con permisos limitados. El panel y Android usan una clave publicable del mismo proyecto. |
| Panel web | Parte de `apps/admin-web/.env.example`. Define `PANEL_ORIGIN` con el origen HTTPS exacto de staging. Define `SUPABASE_URL` y `NEXT_PUBLIC_SUPABASE_URL` con la misma URL del proyecto, y `SUPABASE_PUBLISHABLE_KEY` con su clave publicable. Para QA local usa `PANEL_ORIGIN=http://localhost:3000` y ambas URLs Supabase en `http://127.0.0.1:55321`. Verifica cookies de sesión `Secure`, `HttpOnly` y `SameSite=Strict` en el dominio HTTPS. |
| Android | Prepara un JSON privado temporal con `SUPABASE_URL` y `SUPABASE_ANON_KEY` de staging. Compila la variante `debug` con `flutter build apk --debug --target-platform android-x64 --dart-define-from-file=<ruta-absoluta-del-json>` para un emulador x86_64 limpio. La configuración de Android requiere HTTPS para conectarse a staging. El callback exacto de Auth es `com.nexovax.haititracking://login-callback`. |
| Firebase | Usa un proyecto de Firebase de staging para el identificador `com.nexovax.haititracking`. Coloca su `google-services.json` en la ruta ignorada `apps/mobile/android/app/google-services.json` para una compilación de staging. Si esa ruta contiene una configuración existente, preserva el archivo y usa una configuración de variante separada e ignorada. Crashlytics está desactivado en la variante `debug`. |
| MonCash Business | Usa `MONCASH_MODE=sandbox`, `MONCASH_CLIENT_ID` y `MONCASH_CLIENT_SECRET` de sandbox como secretos de `billing-payments`. La URL de retorno debe apuntar a `https://<ref-staging>.supabase.co/functions/v1/billing-payments/moncash/return`. Si `BILLING_FUNCTION_URL` está configurada, confirma que usa la URL HTTPS de esa función de staging. |
| Stripe | Usa una clave de prueba y el secreto de firma de un endpoint de sandbox. Registra el webhook en `https://<ref-staging>.supabase.co/functions/v1/billing-payments/stripe/webhook` con `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed` y `checkout.session.expired`. Los secretos quedan en Edge. |

[Claves de Supabase](https://supabase.com/docs/guides/api/api-keys) · [Proyectos Firebase por entorno](https://firebase.google.com/docs/projects/multiprojects) · [Stripe de prueba](https://docs.stripe.com/testing) · [Integración de cobros](cobro-en-linea.md)

### Gateway, límites y recuperación

- `verify-moncash` conserva `verify_jwt=true` y valida la sesión de usuario con Auth en su manejador. Prueba un JWT real de staging con la clave publicable en `apikey`, una sesión ausente y una sesión vencida. El registro de la prueba telefónica exige que el usuario, el número y la sesión coincidan.
- `billing-payments` usa `verify_jwt=false` para que Stripe y MonCash puedan llegar al gateway. Sus rutas de cliente validan una sesión de Auth. Stripe valida la firma antes de procesar el evento. Para MonCash, el manejador consulta la transacción con credenciales de sandbox antes de cambiar el estado interno. [Autenticación de funciones Edge](https://supabase.com/docs/guides/functions/auth) · [Cabeceras de autorización](https://supabase.com/docs/guides/functions/auth-headers)
- La plantilla local habilita TOTP, rotación de refresh tokens, JWT de 15 minutos, confirmación de correo y teléfono y reautenticación para cambios de contraseña. Configura OTP de correo de 10 minutos y un minuto de espera entre envíos. Los límites de partida son 20 inicios o registros por IP cada 5 minutos, 15 verificaciones por IP cada 5 minutos y 20 SMS por hora. Confirma los límites efectivamente aplicados por el gateway, GoTrue y el proveedor para staging y ajusta según el volumen observado. El proyecto alojado requiere un proveedor SMS de prueba para recuperar por teléfono. Valida la caducidad de SMS en su configuración efectiva. [Límites de Auth](https://supabase.com/docs/guides/auth/rate-limits) · [Seguridad de contraseñas](https://supabase.com/docs/guides/auth/password-security)
- Prueba recuperación válida, vencida, reutilizada y solicitada para una cuenta inexistente. Tras el uso correcto, comprueba que el código se consume, el cambio de contraseña queda vinculado a la sesión esperada y la aplicación vuelve al inicio de sesión. Usa el callback exacto en la lista de URLs de Auth. Abre los enlaces desde el dispositivo que inició la solicitud PKCE. [URLs de redirección](https://supabase.com/docs/guides/auth/redirect-urls) · [Flujo PKCE](https://supabase.com/docs/guides/auth/sessions/pkce-flow)

## Respaldo y restauración comprobados

Se restauró una copia lógica de una base sintética con PostgreSQL 17.12 y PostGIS 3.7.0. El respaldo se creó antes de aplicar las nuevas migraciones de seguridad. `pg_restore --exit-on-error` recuperó la base en un destino independiente y la migración de aportes se aplicó allí en una transacción. Pasaron las nueve suites SQL del momento, incluidas MFA, aislamiento de cuentas y empresa, adjuntos, verificación MonCash y moderación. Dos sesiones concurrentes confirmaron el límite diario de 30 aportes libres.

Para repetir el respaldo, fija `PGHOST` a la ruta del socket local, `PGPORT` al puerto de esa instancia desechable y `PGDATABASE` a la base sintética de origen. Usa binarios de la misma versión mayor de PostgreSQL y reserva un nombre de destino nuevo.

```bash
test -S "$PGHOST/.s.PGSQL.$PGPORT"
umask 077
backup_dir=$(mktemp -d /tmp/haiti-staging-backup.XXXXXXXX)
pg_dump -Fc --file "$backup_dir/baseline.dump" --dbname "$PGDATABASE"
restore_db=haiti_staging_restore
createdb "$restore_db"
pg_restore --exit-on-error --dbname "$restore_db" "$backup_dir/baseline.dump"
psql -X -d "$restore_db" -v ON_ERROR_STOP=1 -f supabase/tests/prueba_mfa_admin.sql
psql -X -At -d "$restore_db" -v schemas=public -f supabase/schema_inventory.sql > "$backup_dir/inventory.jsonl"
```

Se comprobó también la recuperación de objetos y datos del stack de Supabase en una segunda base. El rol `postgres` de ese stack no tenía permisos para reconstruir sus propietarios ni ACL administrados. La copia de aplicación omitió esos metadatos y los datos de `extensions.spatial_ref_sys` y `vault.secrets`. Pasó la restauración independiente con roles y permisos en el fixture sintético de PostgreSQL. Conserva la restauración con roles y servicios gestionados como requisito para el entorno alojado.

Antes de aplicar migraciones a staging alojado, documenta la fecha de recuperación, el historial de migraciones y el resultado de una restauración independiente. Respaldar PostgreSQL recupera los metadatos de Storage. Guarda y prueba la restauración de los archivos con un respaldo separado. Para revertir un despliegue de staging, restaura una copia nueva, valida su esquema y las pruebas de acceso, y recién entonces actualiza las referencias del panel y Android para ese entorno. [Guía de copias de Supabase](https://supabase.com/docs/guides/platform/backups) · [Inventario SQL](../supabase/schema_inventory.sql)

## Criterios de aceptación del entorno alojado

| Flujo | Evidencia esperada |
| --- | --- |
| Acceso y roles | Anónimo, colaborador y personal AAL1 reciben denegaciones en operaciones privadas. Moderador AAL2 puede revisar evidencia de aportes. Solo admin AAL2 recibe los campos financieros por cuenta y puede gestionar roles. |
| Archivos | Una foto sintética válida se sube y se adjunta al aporte. Se bloquean las lecturas entre cuentas, el tipo no permitido y el archivo superior al límite. Las URLs firmadas expiran. Confirma en el servicio real el acceso al documento de empresa y a la foto del establecimiento para cada rol. |
| Cobros y retiros | Checkout y confirmación usan los importes fijados en el servidor. Un reintento usa el mismo intento, una confirmación repetida registra un solo cobro y una entrega sin credenciales válidas queda rechazada. El cambio de número y la verificación SMS se prueban con un número de sandbox. Las transferencias y los retiros reales quedan desactivados. |
| Despliegue y registro | Certificado HTTPS válido, origen del panel exacto, cabeceras de seguridad, ausencia de códigos o sesiones en registros, alertas verificadas para ráfagas de inicio fallido y denegaciones, acceso a registros limitado a operaciones autorizadas. |

La validación HTTPS en Android, la entrega SMS, los webhooks del proveedor, los límites alojados y la restauración de los objetos de Storage quedan pendientes en un entorno con recursos separados. La sección de Vercel registra el alcance y el resultado de la prueba alojada del panel.

El stack local se actualizó a 21 migraciones. En un proxy TLS de loopback con un certificado de prueba, el panel completó el alta y la verificación TOTP contra el GoTrue real. La prueba verificó HSTS y las cookies seguras. Tras cerrar sesión, la Data API y el panel dejaron de reconocer el rol privilegiado. El control no cambia el tiempo de validez de enlaces a archivos ya firmados.

## Preview en Vercel

El 29 de noviembre de 2026 quedó listo el despliegue `dpl_8EgwwK5CZ8Z7oMoqBkgMSPT34PpU` en el proyecto `haiti-tracking-admin`. Se publicó el código local de `apps/admin-web` sobre `main` en `2fdf386`, incluidos los cambios pendientes del servidor del panel. El despliegue contiene 57 archivos y excluye los archivos `.env` locales. Pasaron diez pruebas del panel, ESLint, la compilación y dos pruebas HTTP locales de sesiones, MFA, roles, CSRF y redirección al origen HTTPS. [Abrir Preview](https://haiti-tracking-admin-f2xpy1vw9-borderless-projects-83386398.vercel.app/)

- HTTP redirigió a HTTPS con 308 y el cliente validó el certificado. Una solicitud HTTPS sin acceso a Vercel redirigió a su autenticación.
- Con acceso a Vercel, la portada devolvió 200, HSTS y CSP con un nonce que coincidió con el HTML. Una petición de retiros a la API del panel sin sesión recibió 403 con `Cache-Control: private, no-store`.
- El alias `haiti-tracking-admin.vercel.app` conserva su despliegue de producción. Durante la verificación, HTTP redirigió con 308 y la aplicación que sirve ese alias devolvió 500 por HTTPS.

Ese primer despliegue verificó transporte cifrado, cabeceras y acceso anónimo. [Entornos de Vercel](https://vercel.com/docs/deployments/environments)

### Inicio de sesión y MFA con Supabase alojado

El 29 de noviembre de 2026, Vercel compiló el despliegue `dpl_DF8AaNqZRjGLKjpN4LbwkAKuVgNB` para Preview y lo asignó al alias de staging. `PANEL_ORIGIN`, `SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_URL` y `SUPABASE_PUBLISHABLE_KEY` se configuraron solo para Preview. El proyecto Supabase autorizado `fqggzewuaoslnxkrnvgb` es compartido con producción. La prueba utilizó exclusivamente una cuenta temporal con rol de moderador y las rutas HTTP del panel. [Preview HTTPS](https://haiti-tracking-admin-staging.vercel.app/) · [Proyecto Supabase autorizado](https://supabase.com/dashboard/project/fqggzewuaoslnxkrnvgb)

| Prueba ejecutada | Resultado observado |
| --- | --- |
| Transporte y protección de Vercel | HTTP redirigió a HTTPS con 308. El certificado fue válido. HTTPS redirigió a la autenticación de Vercel con 302 y, con acceso autorizado, el panel devolvió 200 con HSTS. |
| Sesión anónima y contraseña | El endpoint de sesión devolvió `signed_out`. El inicio con la cuenta sintética devolvió 200 y solicitó registrar MFA en AAL1. Ambas cookies de sesión usaron `Secure`, `HttpOnly` y `SameSite=Strict`. `/aportes` redirigió con 307. |
| Alta y verificación TOTP | El alta y la verificación devolvieron 200. Con sesión AAL2, el HTML de `/aportes` devolvió 200 y `/retiros` redirigió al moderador con 307. |
| Cierre de sesión | Devolvió 200, borró las dos cookies y dejó cero sesiones de Auth para la cuenta de prueba. `/aportes` volvió a redirigir con 307. |
| Limpieza | Se confirmó la eliminación de la cuenta, su identidad y su rol temporal. El enlace temporal de Vercel quedó revocado y volvió a redirigir a su autenticación. |

Las pruebas HTTP evitaron cargar datos de negocio. El alias de producción siguió asociado a `dpl_ELsbcwu81eoW7k6umWW24aDvAqdo`. El `has_role` alojado exige AAL2 y aún carece de la comprobación de sesión activa que se validó en local. La migración quedó pendiente de aplicar en un entorno autorizado para ese cambio. [Migración de revocación de sesiones](../supabase/migrations/20261129185416_staff_session_revocation.sql)

## Restauración y revocación de MFA en staging aislado

El 29 de noviembre de 2026 se comprobó la recuperación del staging local `haiti-seguridad-local` sobre PostgreSQL 17.6. El respaldo previo a la migración se conserva en el directorio privado de WSL `~/.local/share/haiti-staging-backups/pre-rollout.G1qnNggy`. Incluye `baseline.dump`, `storage.tar`, los archivos que reproducen la restauración y `SHA256SUMS`. Contiene datos sintéticos.

- La restauración lógica se ejecutó en otra base de la instancia local, con los mismos roles de PostgreSQL. Coincidieron las 21 migraciones de partida, las 30 tablas públicas con RLS, las 56 claves foráneas validadas y las 45 políticas comparadas. También coincidieron los propietarios y los permisos efectivos de las relaciones y funciones inventariadas, las 10 cuentas sintéticas, las seis misiones y los ocho metadatos de Storage.
- La restauración de GraphQL requirió recrear el miembro `graphql_public.graphql` de `pg_graphql` mediante `graphql-bootstrap.sql` antes de restaurar su ACL con `graphql-acl.toc`. Se verificaron los SHA-256 de ambos respaldos y se comparó el SHA-256 de cada uno de los ocho archivos extraídos de Storage con su original.
- Tras verificar el respaldo, `supabase migration up --local` aplicó `20261129190822_verified_evidence_upload_rollout.sql`. Las 22 versiones de staging coincidieron con las de `main`. Se confirmó la política restrictiva de inserción de evidencias y el valor inicial `require_validation=false`, que conserva la carga directa durante el despliegue gradual. Pasaron las suites SQL de MFA y control de carga en Supabase y las 11 suites SQL de regresión en PostgreSQL desechable. [Migración de evidencias](../supabase/migrations/20261129190822_verified_evidence_upload_rollout.sql)

| Prueba HTTP con Auth y PostgREST reales | Resultado observado |
| --- | --- |
| HTTPS local, contraseña y TOTP | Certificado de prueba configurado como CA de confianza del cliente y HSTS activo. Contraseña HTTP 200 en AAL1 y API privilegiada HTTP 403. Verificación TOTP HTTP 200 en AAL2 y API privilegiada HTTP 200. |
| Cierre de sesión | HTTP 200, dos cookies de sesión borradas y la fila de la sesión sintética pasó de una a cero en `auth.sessions`. |
| JWT anterior aún vigente | HTTP 403 en la API del panel y HTTP 307 en `/retiros`. PostgREST devolvió `has_role('admin') = false` con el mismo JWT que antes devolvió `true`. |
| Renovación y limpieza | Auth rechazó el token de renovación anterior con HTTP 400. Al finalizar se confirmó que se habían eliminado la cuenta, su rol y sus sesiones. |

Esta ejecución cubrió el cierre confirmado por Auth. La prueba de indisponibilidad y su corrección se registran a continuación. Vercel Preview sigue conectado al proyecto compartido con producción. [Sesiones de Supabase](https://supabase.com/docs/guides/auth/sessions)

## Cierre de sesión con Auth indisponible

El 30 de noviembre de 2026 se probó el panel por HTTPS en staging local con cuentas sintéticas en AAL2. Un proxy de loopback devolvió HTTP 503 en los endpoints seleccionados. El resto del tráfico llegó a los servicios reales de Auth y PostgREST. Antes de aplicar la nueva migración, se restauró el respaldo de las 22 versiones anteriores en otra base de la instancia local. Coincidieron el inventario y los permisos efectivos. También se restauraron los ocho archivos de Storage y se verificaron sus SHA-256. Los archivos de recuperación se conservaron en `~/.local/share/haiti-staging-backups/pre-logout-fallback.yyov8cqN`.

La migración `20261130100927_panel_logout_fallback.sql` añadió un RPC que identifica la sesión por el JWT validado por PostgREST y solo puede eliminarla si pertenece a la cuenta autenticada. PostgreSQL elimina por cascada sus tokens de renovación. El RPC admite repetir el cierre, concede ejecución a `authenticated` y mantiene la tabla `auth.sessions` fuera del alcance directo de ese rol. El panel intenta primero la revocación por Auth y usa el RPC como respaldo. Si ambos servicios fallan, responde `503 logout_unconfirmed`, borra las cookies y muestra un aviso. Si el navegador pierde la respuesta, la vista privada se cierra y se ofrece reintentar. [Migración](../supabase/migrations/20261130100927_panel_logout_fallback.sql) · [Flujo de cierre](../apps/admin-web/src/app/api/panel/session/route.ts)

| Prueba después del MFA | Respuesta del panel | Evidencia en Supabase |
| --- | --- | --- |
| Antes de la corrección, Auth rechazó `/logout` con 503 | 200 `signed_out`, dos cookies borradas | Quedó una sesión activa y `has_role('admin')` siguió devolviendo `true`. |
| Control después de la corrección, Auth operativo | 200 `signed_out`, dos cookies borradas | Cero sesiones y ninguna llamada al RPC de respaldo. |
| Después de la corrección, falló `/logout` o no respondió ninguna ruta de Auth | RPC de respaldo HTTP 200, cierre HTTP 200, dos cookies borradas | Cero sesiones. Con el JWT anterior aún vigente, la API del panel devolvió 403, `/retiros` devolvió 307 y `has_role('admin')` devolvió `false`. Auth rechazó la renovación con 400. |
| Después de la corrección, fallaron Auth y el RPC | 503 `logout_unconfirmed`, dos cookies borradas | La sesión seguía activa durante el fallo doble. Se revocó al restablecer Auth y repetir el cierre con la cuenta de prueba. |

La cuenta, su rol y sus sesiones se eliminaron en cada caso. Pasaron ESLint, la compilación, 10 pruebas del panel, dos pruebas HTTP de integración y 11 suites SQL. La prueba SQL de MFA comprobó el alcance del permiso, el rechazo de sesiones ajenas y claims inválidos y que otra sesión de la misma cuenta permaneciera intacta. Staging local quedó con 23 migraciones. La ejecución se limitó al staging aislado y el informe no certifica el comportamiento del RPC en el Supabase alojado. [Pruebas HTTP](../apps/admin-web/tests/panel-http.integration.mjs) · [Prueba SQL](../supabase/tests/prueba_mfa_admin.sql)

## Prueba del cierre con Auth indisponible desde Vercel Preview

El 30 de noviembre de 2026 Vercel compiló los 66 archivos del panel exportados del commit `209661924a4a8e4a1c6dbf9aa4120056d4fa5446`. El hash SHA-256 del manifiesto fue `9d242755f8bb86a3f373535baadd6c6bb5922138294db1dfbce56515200ba5ae`. El despliegue `dpl_4px6SBJoZxReuS8MzUpmUVkwUsXm` quedó listo en Preview. Durante la prueba, el panel se conectó por un túnel HTTPS temporal al Supabase local con las 23 migraciones. El proxy respondió 401 sin credencial y 404 en rutas de administración de Auth. Solo permitió las operaciones necesarias para la cuenta sintética. [Preview de la prueba](https://haiti-tracking-admin-mfa-qa.vercel.app/) · [Commit probado](https://github.com/borderlesste/HaitiTrackingbyNexovax/commit/209661924a4a8e4a1c6dbf9aa4120056d4fa5446)

- Inicio por HTTPS con HSTS, contraseña HTTP 200 en AAL1 y API privilegiada HTTP 403. La verificación TOTP devolvió 200 y la API permitió el acceso en AAL2.
- El proxy devolvió 503 en `/auth/v1/logout` para la sesión sintética. La llamada de control confirmó que la sesión seguía activa. El cierre en el Preview obtuvo 200 del RPC de respaldo, devolvió 200 y borró ambas cookies. La sesión pasó de una a cero en `auth.sessions`.
- Con el JWT anterior aún vigente, la API del panel devolvió 403 y `/retiros` devolvió 307. PostgREST devolvió `false` para el rol de administrador y Auth rechazó el token de renovación con 400.

Se eliminaron la cuenta y su rol, se restauraron las cuatro variables de Preview y se revocó el enlace temporal de Vercel. Cerrado el túnel, el despliegue queda disponible como evidencia y su conexión al Supabase local queda inactiva. Se confirmó que el alias de producción y el Preview anterior conservaban sus respectivos despliegues.
