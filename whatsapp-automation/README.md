# WhatsApp Automation — Vercel + Supabase

Sistema de atención automática por WhatsApp: recibe mensajes por webhook, clasifica al cliente, encola respuestas y las envía respetando horario, consentimiento (opt-in/opt-out), límites e intervalos.

| Pieza | Dónde vive | Costo inicial |
|---|---|---|
| Panel web (`public/`) | **Vercel** (CDN) | gratis |
| API Node.js/Express (`api/` + `backend/`) | **Vercel** (función serverless) | gratis |
| Base de datos PostgreSQL | **Supabase** | gratis |
| Tareas de fondo (enviar la cola) | **Supabase `pg_cron`** → llama a Vercel cada minuto | gratis |
| Conexión con WhatsApp (Evolution API) | **Servidor propio** (ver aviso) | depende |

> ⚠️ **Evolution API no puede correr en Vercel ni en Supabase.** Mantiene una conexión permanente con WhatsApp, y Vercel solo ofrece funciones que viven unos segundos. Necesitas alojarla aparte (un VPS pequeño, Railway, Render, Fly.io…, con Docker). Este proyecto solo necesita su URL y su API key. Mientras tanto puedes probar todo lo demás con el simulador (`npm run simulate:webhook`).

```
WhatsApp ⇄ Evolution API ──webhook──▶ Vercel (API) ⇄ Supabase (PostgreSQL)
                 ▲                        ▲                  │
                 └────── envío ───────────┤                  │
                                          └── cada minuto ── Supabase pg_cron
```

## Estructura

```
api/index.js                      Punto de entrada de Vercel (toda petición /api/*)
public/                           Panel web estático
backend/src/                      Código del backend (rutas, controladores, modelos, servicios, worker)
backend/scripts/                  Utilidades administrativas (reset-admin.js)
backend/checks/                   Verificaciones que no necesitan base de datos (npm run check)
backend/tests/                    Pruebas Jest (npm test)
chrome-extension/                 Extensión de Chrome (CRM + respuesta automática en WhatsApp Web)
database/schema.sql               Tablas base para Supabase (ejecutar una vez; incluye RLS)
database/performance-indexes.sql  Migración aditiva e idempotente de índices/columnas (Fase 3)
database/cron.sql                 Programa el worker cada minuto en Supabase
backend/src/database/*.sql        Módulos opcionales (ventas, pro-suite, plantillas, multimedia, asistente)
docs/                             Informe de investigación, diagnóstico, plan y cambios aplicados
vercel.json                       Configuración de Vercel
.github/workflows/ci.yml          CI en GitHub Actions (npm ci + npm run check + npm test)
```

---

## Despliegue paso a paso

### 1. Supabase (base de datos)
1. Crea un proyecto en [supabase.com](https://supabase.com). Guarda la contraseña de la base de datos.
2. **SQL Editor → New query**, pega todo `database/schema.sql` y pulsa **Run**. Crea las tablas base (incluidas `campaigns`, columnas del catálogo y de la cola) y activa la seguridad RLS.
   - **Base ya existente:** ejecuta además `database/performance-indexes.sql` (aditivo e idempotente: columnas que falten, `campaigns` si no existe e índices de rendimiento de la Fase 3). Se puede re-ejecutar sin riesgo.
   - **Módulos opcionales** en `backend/src/database/`: `sales-suite.sql` (embudo, notas, seguimientos), `pro-suite.sql` (campañas, reglas de chatbot, vista semanal), `templates.sql`, `media-storage.sql` y `assistant-uploads.sql`. También son idempotentes; aplícalos una vez en ese orden si usas esas funciones.
3. Pulsa **Connect** (arriba) y copia la cadena **Transaction pooler** (puerto `6543`). Se ve así:
   `postgresql://postgres.<ref>:[TU-PASSWORD]@aws-0-<region>.pooler.supabase.com:6543/postgres`
   Reemplaza `[TU-PASSWORD]` por tu contraseña. Si tiene caracteres como `@ : / # ?`, codifícalos (`@` → `%40`).

### 2. GitHub
Sube esta carpeta a un repositorio. **No subas `.env`** (el `.gitignore` ya lo excluye).

> Si el proyecto queda dentro de una subcarpeta del repositorio (por ejemplo `whatsapp-automation/`), en Vercel configura **Root Directory** con esa carpeta. Si no, Vercel no encontrará `api/` ni `vercel.json` y el deploy no tendrá backend.

### 3. Vercel (backend + panel)
1. **Add New → Project** e importa el repositorio. Framework Preset: **Other**. Deja Build Command vacío.
2. En **Environment Variables** agrega (ver la tabla completa más abajo):

   | Variable | Valor |
   |---|---|
   | `DATABASE_URL` | la cadena Transaction pooler del paso 1 |
   | `JWT_SECRET` | aleatorio largo (ver comando abajo) |
   | `CRON_SECRET` | aleatorio largo, distinto |
   | `WEBHOOK_SECRET` | aleatorio largo, distinto |
   | `ADMIN_EMAIL`, `ADMIN_PASSWORD` | tu acceso al panel |
   | `EVOLUTION_API_URL`, `EVOLUTION_API_KEY`, `EVOLUTION_INSTANCE` | los de tu Evolution API (pueden ir después) |
   | `CORS_ORIGIN` | URL del panel (p. ej. `https://TU-PROYECTO.vercel.app`); si falta, la API acepta cualquier origen |

   Generar un secreto: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`
   **No copies `NODE_ENV`**: Vercel ya lo maneja.
3. **Deploy**.
4. Comprueba `https://TU-PROYECTO.vercel.app/api/dashboard/health`: debe responder `"database": "UP"`. Luego abre `https://TU-PROYECTO.vercel.app`, inicia sesión con `ADMIN_EMAIL`/`ADMIN_PASSWORD` (el usuario se crea en la primera petición).

### 4. Cron en Supabase (procesa la cola cada minuto)
En el plan gratuito de Vercel los Cron Jobs solo pueden ejecutarse **una vez al día**, así que no sirven para enviar mensajes. Supabase puede llamar a tu backend cada minuto sin costo:

1. Abre `database/cron.sql`, reemplaza `https://TU-PROYECTO.vercel.app` y el `CRON_SECRET` (el mismo de Vercel).
2. Pégalo en el **SQL Editor** y ejecútalo.
3. Verifica en el SQL Editor:
   ```sql
   select * from cron.job;
   select status_code, content, error_msg from net._http_response order by created desc limit 5;
   ```
   `status_code = 200` es correcto. `401` = el secreto no coincide. `503` = falta `CRON_SECRET` en Vercel.

> Si algún día pasas a Vercel Pro, puedes usar su cron nativo agregando en `vercel.json`: `"crons": [{ "path": "/api/cron/tick", "schedule": "* * * * *" }]` (Vercel envía solo la cabecera con `CRON_SECRET`).

### 5. Evolution API → tu backend
En tu Evolution API, configura el webhook de la instancia:
- **URL:** `https://TU-PROYECTO.vercel.app/api/webhooks/whatsapp`
- **Eventos:** `MESSAGES_UPSERT`, `CONNECTION_UPDATE`, `QRCODE_UPDATED`
- **Cabecera:** `x-webhook-token: <tu WEBHOOK_SECRET>`. Es **obligatoria en producción**: si falta `WEBHOOK_SECRET`, el webhook responde `503` y no procesa eventos (falla cerrado).

Luego, desde el panel, genera el QR y vincula WhatsApp.

### 6. Prueba de punta a punta (sin WhatsApp)
```bash
BACKEND_URL=https://TU-PROYECTO.vercel.app WEBHOOK_SECRET=xxxx ADMIN_EMAIL=tu@correo ADMIN_PASSWORD=xxxx npm run simulate:webhook
```
En PowerShell: `$env:BACKEND_URL="https://..."; $env:WEBHOOK_SECRET="..."; npm run simulate:webhook`.
Debe crear un cliente y dejar una respuesta `PENDING` en la cola. Se enviará en el siguiente minuto **solo si** estás dentro del horario de atención y WhatsApp está conectado.

---

## Desarrollo local

```bash
npm install
copy .env.example .env      # y completa DATABASE_URL (puedes usar tu proyecto Supabase o uno de pruebas)
npm run dev                 # API en http://localhost:3000   (incluye el scheduler de mensajes programados)
npm run worker              # (otra terminal) worker de envío en bucle
npm run panel               # (otra terminal) panel en http://localhost:8080
```
El panel detecta `:8080` y apunta a `http://localhost:3000` automáticamente.

Verificaciones:
- `npm run check` - **256 comprobaciones sin base de datos ni instalar nada extra**: valida cada consulta SQL (incluidos filtros de clientes, audiencia de campañas, importación de productos), el worker, los límites, la protección del cron, la conexión, el embudo automático, «Ver una vez» y la redacción de secretos en logs.
- `npm test` - **92 pruebas Jest en 11 suites** (requieren `npm ci` o `npm install`).
- `npm run smoke` - ejercita los modelos contra tu base real (crea datos de prueba).
- CI: `.github/workflows/ci.yml` ejecuta `npm ci`, `npm run check` y `npm test` en cada push/PR que toque el proyecto (Node.js 22).

Recuperación del administrador (si se pierde la clave o se recrea la base):
```powershell
$env:DATABASE_URL="postgresql://..."; $env:ADMIN_EMAIL="admin@dominio.com"; $env:ADMIN_PASSWORD="<contrasena-larga>"; npm run reset:admin
```
Crea el usuario si no existe o actualiza su contraseña, rol `ADMIN` y `active=true` si ya existe. Los valores van **solo** por variables de entorno; el script no imprime la contraseña, el hash ni la URL.

Documentación técnica:
- `docs/01-informe-investigacion.md` - inventario y arquitectura por fases.
- `docs/02-diagnostico.md` - hallazgos priorizados (seguridad, fiabilidad, rendimiento, UX).
- `docs/03-plan-optimizacion.md` - plan por fases, costos/alternativas y elementos que requieren autorización.
- `docs/04-cambios-implementados.md` - cambios seguros aplicados, archivos y pruebas ejecutadas.

### Extensión de Chrome (opcional)

1. Abre `chrome://extensions`, activa **Modo de desarrollador** y pulsa **Cargar descomprimida**.
2. Selecciona la carpeta `chrome-extension/`.
3. En el popup de la extensión, indica la URL del backend y las credenciales del panel; el token se guarda en `chrome.storage.local`.

> La extensión responde escribiendo directamente en WhatsApp Web (no usa Evolution API). No la uses al mismo tiempo que el worker de Evolution para el mismo número: el cliente podría recibir dos respuestas. Si la usas, mantén desactivada la automatización del backend o la respuesta automática de la extensión.

---

## Cómo funciona el trabajo de fondo
No hay procesos permanentes. Cada minuto, `pg_cron` llama a `POST /api/cron/tick`, que:
1. mueve a la cola los mensajes programados cuya hora llegó;
2. ejecuta el worker durante ~45 s: envía pendientes respetando automatización activa, horario, opt-out, límites por minuto/hora/día, conexión de WhatsApp y el intervalo `MIN_DELAY_SECONDS`–`MAX_DELAY_SECONDS` (el momento del último envío se guarda en la base para respetarlo entre llamadas).

Un candado en la base evita que dos ejecuciones se pisen, y los mensajes que queden `PROCESSING` más de 5 minutos (por un corte) vuelven a `PENDING`.

Consecuencia práctica: con intervalos de 10–30 s salen unos 2–3 mensajes por minuto. Para más volumen, reduce `MIN/MAX_DELAY_SECONDS` con responsabilidad.

## API

| Ruta | Acceso | Descripción |
|---|---|---|
| `GET /api/dashboard/health` | público | Estado de backend, base de datos y WhatsApp |
| `GET /api/dashboard/stats` · `GET /api/dashboard/logs` | login | KPIs reales del dashboard y bitácora de eventos |
| `POST /api/auth/login` · `POST /api/auth/logout` · `GET /api/auth/me` | login | Sesión del panel |
| `GET/POST/PUT/DELETE /api/customers` · `GET /api/customers/count` | login | Clientes: lista paginada y filtrada en servidor (`?search=&status=&interestType=&limit=&offset=`), total para el paginador, etapa de embudo y borrado protegido |
| `GET/PUT /api/conversations` | login | Conversaciones (`?view=chat` para la bandeja con vista previa) |
| `GET/POST/DELETE /api/messages` · `POST /api/messages/media\|contact\|poll\|event` · `GET /api/messages/statuses` · `GET /api/messages/:id/media` | login (`/media` también acepta `?token=`) | Chat en vivo, adjuntos, encuestas, contactos, eventos y estados |
| `GET /api/messages/suggestions` · `GET /api/messages/summary` | login | Sugerencias y resumen con IA |
| `GET /api/queue` · `POST /api/queue/pause\|resume\|stop` | login | Cola de envío |
| `GET/POST/PUT/DELETE /api/scheduled-messages` | login | Mensajes programados |
| `GET /api/automation/status` · `POST …/activate\|pause\|stop\|resume` | estado público, acciones con login | Interruptor global |
| `GET /api/instance/status` · `POST /create` · `GET /qrcode` · `POST /logout` · `POST /webhook` | estado público, resto con login | Instancia de WhatsApp |
| `GET/POST/PUT/DELETE /api/products` · `GET /api/products/all` · `GET /api/products/count` · `POST /api/products/import` | login | Catálogo de productos (paginación, búsqueda, alta/edición, borrado masivo e importación por lotes de hasta 100 con reporte por fila) |
| `GET/POST/DELETE /api/campaigns` · `POST /api/campaigns/audience-count` · `GET /api/campaigns/:id` | login | Campañas masivas, conteo previo de audiencia (excluye opt-out) y progreso agregado |
| `GET/POST/PUT/PATCH/DELETE /api/bot-rules` · `POST /api/bot-rules/test` | login | Reglas del chatbot y probador |
| `GET/POST/DELETE /api/follow-ups` · `PATCH /api/follow-ups/:id/done` | login | Seguimientos |
| `GET/POST/PUT/DELETE /api/templates` · `POST /api/templates/:id/send` | login | Plantillas de mensajes |
| `POST /api/assistant/chat` · `POST /api/assistant/upload` | login | Asistente Nova y subida de archivos |
| `POST /api/webhooks/whatsapp` | `x-webhook-token` | Recibe eventos de Evolution API |
| `POST /api/extension/reply` | login | Genera una respuesta para la extensión de Chrome |
| `GET\|POST /api/cron/tick` | `Authorization: Bearer <CRON_SECRET>` | Ejecuta scheduler + worker |

## Variables de entorno

| Variable | Obligatoria | Descripción |
|---|---|---|
| `DATABASE_URL` | sí | Cadena Transaction pooler de Supabase |
| `JWT_SECRET` | sí (producción) | Firma de sesiones del panel |
| `CRON_SECRET` | sí | Protege `/api/cron/tick` (sin él responde 503) |
| `WEBHOOK_SECRET` | sí (producción) | Protege el webhook; si falta en producción responde 503 (no queda abierto) |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` | sí | Administrador inicial (en producción no hay valores por defecto) |
| `EVOLUTION_API_URL` / `_KEY` / `EVOLUTION_INSTANCE` | para enviar | Conexión con Evolution API |
| `START_TIME`, `END_TIME`, `TIMEZONE` | no | Horario de atención (08:00–20:00, America/Lima) |
| `MIN_DELAY_SECONDS`, `MAX_DELAY_SECONDS` | no | Intervalo entre envíos (10–30) |
| `MAX_MESSAGES_PER_MINUTE/HOUR/DAY`, `MAX_CONCURRENT_SENDS`, `MAX_RETRIES` | no | Límites |
| `AI_PROVIDER`, `AI_MODEL`, `GEMINI_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` | no | IA opcional (`ollama` requiere un servidor propio) |
| `DB_POOL_MAX`, `DB_SSL`, `CRON_BUDGET_MS`, `LOG_LEVEL` | no | Ajustes finos (ver `.env.example`) |
| `CORS_ORIGIN` | recomendada en producción | Orígenes permitidos separados por coma (el dominio del panel). Si está vacía, se acepta cualquier origen; en producción conviene fijarla |

## Seguridad
- Todas las tablas tienen **RLS activado sin políticas**: la API pública de Supabase (con la `anon key`) no puede leer ni escribir tus datos. Solo tu backend, conectado con el rol `postgres`, accede.
- Las rutas que devuelven datos de clientes, conversaciones, mensajes o la cola **exigen login**.
- El webhook exige `WEBHOOK_SECRET` en producción (falla cerrado) y el panel escapa los datos de WhatsApp antes de pintarlos (evita XSS almacenado).
- Los logs redactan cabeceras sensibles y el parámetro `?token=` de la URL (enlaces de multimedia), de modo que los JWT no quedan escritos en la bitácora.
- `backend/src/database/diag-check.js` lee `DATABASE_URL` del entorno; no contiene credenciales ni rutas locales.
- La API limita a 120 peticiones/minuto por IP y responde `429` en JSON con un mensaje claro; el panel muestra timeouts y errores de red con mensajes entendibles (`AbortController` a 20 s).
- La extensión de Chrome solo pide permiso opcional para `localhost`, `127.0.0.1` y el dominio de producción (ya no `https://*/*`).
- `.env` se puede poner en la raíz del proyecto (recomendado) o en `backend/.env`.
- Nunca subas `.env` a GitHub ni compartas `DATABASE_URL`. Si alguna credencial se expuso, cámbiala (Supabase → Settings → Database → Reset password; regenera los secretos en Vercel).
- Usa `JWT_SECRET`, `CRON_SECRET` y `WEBHOOK_SECRET` largos y distintos entre sí.

## Problemas frecuentes

| Síntoma | Causa / solución |
|---|---|
| `Tenant or user not found` | Usuario o región incorrectos en `DATABASE_URL`. Vuelve a copiar la cadena desde **Connect**. |
| `self-signed certificate` | Ya se maneja en `config/database.js`. Verifica que no definiste `DB_SSL=false`. |
| `ENOTFOUND` / `ENETUNREACH` | Usaste la conexión *directa* (solo IPv6). Usa la cadena **Transaction pooler**. |
| `health` responde `database: DOWN` | Revisa `DATABASE_URL` en Vercel y **redeploya** (los cambios de variables no aplican a despliegues ya hechos). |
| Login falla con credenciales correctas | El admin se crea una sola vez, con los valores de `ADMIN_EMAIL`/`ADMIN_PASSWORD` de ese momento. Si los cambiaste después, usa `npm run reset:admin` con las variables de entorno del correo y la nueva contraseña (ver «Recuperación del administrador») o restablece la fila en Supabase (**Table Editor → users**). |
| Los mensajes se quedan `PENDING` | Revisa: horario de atención, WhatsApp `CONNECTED`, automatización `ACTIVE`, y que el cron devuelva 200 (`net._http_response`). |
| Error de deploy: *Hobby accounts are limited to daily Cron Jobs* | Agregaste `crons` con frecuencia menor a diaria en `vercel.json`. En el plan Hobby elimínalo y usa `database/cron.sql`. |
| `EVOLUTION_API_URL no esta configurado` en logs | Falta configurar Evolution API; es un aviso, no impide el resto. |
