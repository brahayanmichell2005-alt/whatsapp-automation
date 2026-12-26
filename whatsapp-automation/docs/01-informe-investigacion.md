# Informe de investigación técnica

**Proyecto:** WhatsApp Automation – CRM, bot y asistente inteligente (fases 1–11)
**Ruta analizada:** `repo/whatsapp-automation` (código existente, sin crear un proyecto nuevo)
**Fecha de auditoría:** 2026-12-26
**Alcance:** auditoría completa de backend, base de datos, panel web, extensión de Chrome, pruebas, configuración y estado observado en producción. Este documento no contiene claves, contraseñas, tokens ni cadenas de conexión.

---

## 1. Resumen ejecutivo

El sistema es una suite de automatización de WhatsApp construida sobre **Node.js 22 + Express 4** (desplegada como función serverless en Vercel), **PostgreSQL en Supabase** (pooler de transacciones), **Evolution API** alojada aparte (Railway) para la sesión de WhatsApp, y un **panel web estático en JavaScript puro** servido por el mismo Express. El trabajo de fondo (envío de cola y mensajes programados) se ejecuta cada minuto desde **Supabase `pg_cron`** llamando a `POST /api/cron/tick`.

Capacidades confirmadas en el código:

- Recepción de mensajes por webhook de Evolution API, con deduplicación, consentimiento (opt-in/opt-out) y protección para no exponer ni eludir mensajes «Ver una vez».
- Respuestas automáticas con IA (proveedor configurado en producción: Gemini), reglas de chatbot, flujos, memoria por cliente y embudo automático que solo avanza `NUEVO → NEGOCIANDO → CERRADO` sin retroceder.
- Cola de salida persistente con límites por minuto/hora/día, control de concurrencia, intervalo entre envíos, candado en base de datos, reintentos y recuperación de mensajes atascados.
- Panel administrativo con login JWT, dashboard de KPIs reales, clientes, conversaciones, chat en vivo con multimedia, cola, programados, catálogo de productos con paginación y búsqueda en servidor, campañas, reglas, plantillas, seguimientos, bitácora y asistente flotante «Nova» con voz.
- Extensión de Chrome «MiCierro CRM» que inyecta un CRM local en WhatsApp Web y opcionalmente genera respuestas con el backend.

Hallazgos más relevantes de la auditoría (detalle y estado en `02-diagnostico.md`):

1. **Seguridad:** un script de diagnóstico (`backend/src/database/diag-check.js`) contenía credenciales reales de la base y una ruta local hardcodeada. El JWT de los enlaces de multimedia (`/api/messages/:id/media?token=...`) se registraba en claro en los logs HTTP. El 404 devolvía la URL original con la query string. Los tres puntos fueron corregidos en esta iteración; la contraseña expuesta en el historial de git debe rotarse (requiere autorización).
2. **Fiabilidad de la cola:** el worker consumía cupos de envío y el semáforo de concurrencia aunque WhatsApp estuviera desconectado; `markProcessing` no verificaba que el mensaje siguiera `PENDING`; `checkSendLimits` podía dejar cupos parcialmente consumidos cuando un límite posterior rechazaba. Los tres puntos fueron corregidos.
3. **Panel:** un 401 en el login (credenciales incorrectas) cerraba sesión y mostraba «Sesión expirada» en vez del error real; la lista del chat mostraba la hora en UTC recortando la cadena ISO. Ambos puntos fueron corregidos.
4. **Operación actual:** WhatsApp en producción está `DISCONNECTED` y `pause_queue=true`, por lo que no salen mensajes de la cola. La base tiene datos mínimos (catálogo cargado, sin clientes/conversaciones/mensajes/campañas). Requiere reconexión con QR y reanudación de la cola desde el panel.
5. **Deuda técnica:** README desactualizado (corregido), archivos duplicados/sobrantes en el repo, filtros de contactos/campañas que solo operan sobre los primeros 200 clientes cargados, audiencia de campaña cargada en memoria, importación de productos fila por fila, pruebas Jest no ejecutables por falta de `node_modules`.

---

## 2. Metodología y limitaciones

- Revisión estática completa de los archivos del repositorio (backend, frontend, extensión, SQL, scripts y documentación) y del historial git reciente.
- Ejecución de las verificaciones sin dependencias: `npm run check` (`node --test` con dobles de módulos en `backend/checks/`).
- Inspección del estado de producción mediante la API/CLI de Vercel y consultas de solo lectura a la base de datos de producción (conteos y estado, sin extraer datos personales).
- Verificación de login en producción (`POST /api/auth/login` y `GET /api/auth/me`).
- **Limitaciones:** el proyecto no tiene `node_modules` instalado, por lo que `npm test` (Jest) no pudo ejecutarse; no se levantó un servidor local ni se hizo prueba E2E de navegador; los cambios de esta iteración no se desplegaron a producción ni modificaron credenciales o configuraciones críticas. Las variables sensibles de Vercel son de solo escritura por API/CLI y no son recuperables (no es un defecto, es su diseño).

---

## 3. Arquitectura actual

```
WhatsApp del cliente
        │  (mensajes/eventos)
        ▼
Evolution API (Railway, instancia whatsapp-bot)
        │  webhook POST /api/webhooks/whatsapp  (cabecera x-webhook-token)
        ▼
Vercel – función serverless → Express (backend/src/app.js)
  ├─ /api/webhooks/whatsapp → messageIntake.service → IA/reglas/flujos → encola en message_queue
  ├─ /api/* (panel)         → auth JWT + controladores/modelos → PostgreSQL (Supabase)
  ├─ /api/assistant/*       → Nova (IA + herramientas + subidas)
  └─ /api/cron/tick         → scheduler.service + worker.tick({ budgetMs })
        ▲
Supabase pg_cron (cada minuto, Authorization: Bearer <CRON_SECRET>)

Worker (backend/src/workers/message.worker.js)
  message_queue (PENDING) → automatización/horario/opt-out/intervalo/conexión/límites/concurrencia
  → Evolution API sendTextMessage → marca SENT → registra messages + conversation.touchLastMessage

Panel web (public/, servido por Express/Vercel)
  index.html + css/style.css + js/{app,pro,assistant,voice}.js → consume la API REST con JWT (localStorage)

Extensión Chrome (chrome-extension/)
  content.js en https://web.whatsapp.com + popup + background.js (auto-respuesta opcional vía /api/extension/reply)
```

**Modelo de ejecución:** no hay procesos permanentes en la nube. `pg_cron` invoca el tick cada minuto; el worker procesa lo que quepa dentro de `CRON_BUDGET_MS` (45 000 ms por defecto, por debajo del `maxDuration` de 60 s de `vercel.json`) y termina. En local existe `npm run worker` con bucle infinito. Un candado en la tabla `worker_locks` evita ejecuciones simultáneas.

---

## 4. Inventario del repositorio

### 4.1 Estructura principal

| Ruta | Contenido |
|---|---|
| `api/index.js` | Punto de entrada de la función serverless de Vercel. |
| `backend/src/app.js` | Composición de Express: `trust proxy`, `helmet`, CORS, JSON 4 MB, `pino-http`, rate limit global de `/api` (120 req/min), estáticos de `public/`, montaje de 18 grupos de rutas, 404 y manejador de errores. |
| `backend/src/server.js`, `bootstrap.js` | Arranque local y arranque perezoso (creación del admin inicial). |
| `backend/src/config/` | `env.js` (carga `.env` de raíz o `backend/.env`, validación y valores por defecto) y `database.js` (pool `pg`, SSL para Supabase, parser de BIGINT). |
| `backend/src/routes/` | 18 archivos de rutas (`assistantChat`, `auth`, `automation`, `botRule`, `campaign`, `conversation`, `cron`, `customer`, `dashboard`, `extension`, `followUp`, `instance`, `message`, `product`, `queue`, `schedule`, `template`, `webhook`). |
| `backend/src/controllers/` | 17 controladores (auth, automation, botRule, campaign, conversation, cron, customer, extension, followUp, instance, message, product, queue, scheduledMessage, template, webhook, assistantChat). |
| `backend/src/models/` | 18 modelos (`assistantUpload`, `automationLog`, `botRule`, `botState`, `campaign`, `communicationPreference`, `conversation`, `customer`, `followUp`, `message`, `messageQueue`, `messageTemplate`, `product`, `rateCounter`, `scheduledMessage`, `systemSetting`, `user`, `workerLock`). |
| `backend/src/services/` | `ai`, `anomalyDetection`, `assistant`, `auth`, `botFlow`, `eventBus`, `evolution`, `evolutionEventParser`, `funnelStage`, `media`, `messageIntake`, `rateLimiter`, `rules`, `scheduler` (+ un ZIP sobrante `arreglo-ia (2).zip`). |
| `backend/src/workers/message.worker.js` | Worker de envío (`processOne`, `tick`, `loop`, `shutdown`). |
| `backend/src/middleware/` | `requireAuth`, `cronAuth`, `webhookAuth`, `validate`, `errorHandler`. |
| `backend/src/utils/` | `logger` (pino), `businessHours`, `logRedact` (nuevo en esta iteración). |
| `backend/src/database/` | Scripts SQL de módulos (`pro-suite.sql`, `sales-suite.sql`, `templates.sql`, `media-storage.sql`, `assistant-uploads.sql`) y `diag-check.js`. |
| `database/` | `schema.sql` (esquema base, triggers `updated_at`, índices, RLS) y `cron.sql` (programación de `pg_cron`). |
| `public/` | `index.html`, `css/style.css`, `js/app.js`, `js/pro.js`, `js/assistant.js`, `js/voice.js` (+ `index.html.bak` sobrante). |
| `chrome-extension/` | `manifest.json`, `content.js`, `background.js`, `popup.html`, `popup.js`, `popup.css`, `README.md`. |
| `backend/checks/` | `_harness.js` + checks de embudo, SQL, «Ver una vez», worker + `security.check.js` (nuevo). |
| `backend/tests/` | 10 archivos Jest (`auth.service`, `botFlow.service`, `customer.routes`, `evolution.service`, `evolutionEventParser`, `messageIntake.service`, `product.routes`, `rules.service`, `scheduledMessage.validator`, `webhook.validator`). |
| `tests/` | Solo `README.md` y `.gitkeep` (sin pruebas). |
| Raíz | `package.json`, `package-lock.json`, `.env.example`, `.gitignore`, `vercel.json`, `README.md`, `fix-nombres.sql`, `MODULO-ASISTENTE-NOVA.md`, `MODULO-CHAT-AVANZADO.md`, `PLANTILLAS-CRM-BOT.md`. |

### 4.2 Archivos duplicados o sobrantes detectados

| Elemento | Observación | Acción recomendada |
|---|---|---|
| `backend/src/database/diag-check.js` | Tenía credenciales reales y ruta `D:/...` hardcodeadas. | **Corregido** (lee `DATABASE_URL`/`DIRECT_URL` del entorno). Rotar la contraseña expuesta en el historial. |
| `backend/backend/src/models/message.model.js`, `backend/backend/src/services/ai.service.js`, `backend/backend/src/services/messageIntake.service.js` | Copias duplicadas antiguas fuera de la ruta que carga Node. Riesgo de editar el archivo equivocado. | Proponer eliminación tras confirmación del usuario (no se tocaron). |
| `public/index.html.bak` | Copia de respaldo antigua (31 KB) del panel. | Proponer eliminación tras confirmación (no se tocó). |
| `backend/src/services/arreglo-ia (2).zip` | Archivo ZIP de 5.5 KB dentro de `services/`; no se carga en ejecución. | Proponer eliminación tras confirmación (no se tocó). |
| `fix-nombres.sql` | Script SQL suelto en la raíz. | Revisar si sigue siendo necesario; no se tocó. |
| `database/` vs `backend/src/database/` | El esquema base está en `database/schema.sql` y los módulos en `backend/src/database/*.sql`. | Documentado; valorar unificar en el futuro sin romper despliegues. |

> En la raíz del repositorio padre existen además ZIPs comprimidos del proyecto (algunos marcados como eliminados en git); no forman parte de `whatsapp-automation` y no se tocaron.

---

## 5. Backend en detalle

### 5.1 Arranque, configuración y seguridad transversal

- `config/env.js`: valida y expone todas las variables; en producción (`NODE_ENV=production` o Vercel) exige `JWT_SECRET` (falla cerrado). `ADMIN_EMAIL`/`ADMIN_PASSWORD` no tienen valor por defecto en producción; `ensureAdminUser()` solo crea el administrador si ambos existen.
- `app.js`: `trust proxy = 1` (necesario en Vercel para el rate limit por IP), `helmet`, CORS configurable con `CORS_ORIGIN` (por defecto mismo origen), JSON de 4 MB, `pino-http` con redacción, limitador global de 120 req/min para `/api`, estáticos de `public/`.
- Logs: en producción JSON estructurado; en desarrollo `pino-pretty`. En esta iteración se añadió redacción del parámetro `?token=` en URLs/query y redacción adicional de campos sensibles en el logger.
- Autenticación: JWT firmado con `JWT_SECRET`, expiración 8 h, sin lista de revocación (logout solo descarta el token en el cliente). Roles `ADMIN` y `AGENT`; las rutas sensibles (p. ej. borrado masivo de productos) validan rol en backend.
- Webhook: `x-webhook-token` contra `WEBHOOK_SECRET`; en producción falla cerrado (503) si no está configurado. Cron: `Authorization: Bearer <CRON_SECRET>`; falla cerrado (503) si falta.
- CORS: si `CORS_ORIGIN` no está definido, `cors()` aplica su valor por defecto (origen comodín `*`). Las rutas siguen protegidas por JWT; la extensión de Chrome llama desde su service worker. Se recomienda fijar `CORS_ORIGIN` en producción (ver diagnóstico).

### 5.2 Rutas montadas y propósito

| Prefijo | Acceso | Propósito |
|---|---|---|
| `/api/dashboard` | `GET /health` público; `stats`, `logs` con login | Salud del sistema, KPIs reales, bitácora. Las métricas se calculan con SQL directo en la ruta (sin controlador dedicado). |
| `/api/auth` | login público; `me`, `logout` | Sesión del panel. |
| `/api/webhooks` | `x-webhook-token` | Eventos de Evolution API. |
| `/api/customers` | login | CRUD, búsqueda, filtros, etapa de embudo, borrado protegido. |
| `/api/conversations` | login | Listado, `?view=chat` con vista previa, detalle y cambio de estado/asignación. |
| `/api/messages` | login (y `?token=` en `/:id/media`) | Listado, envío directo, chat en vivo, multimedia, sugerencias/resumen con IA (`GET`), envío de media/contacto/encuesta/evento, estados y borrado. |
| `/api/queue` | login | Listado y control masivo (pausar/reanudar/detener). |
| `/api/automation` | estado público, acciones con login | Interruptor global `ACTIVE/PAUSED/STOPPED`. |
| `/api/scheduled-messages` | login | CRUD de mensajes programados. |
| `/api/instance` | estado público; resto login | Estado de conexión, creación, QR/pairing, logout, configuración de webhook. |
| `/api/extension` | login | Respuesta automática para la extensión de Chrome. |
| `/api/assistant` | login | Chat de Nova y subida de archivos (`/chat`, `/upload`). |
| `/api/templates` | login | Plantillas de mensajes y envío de una plantilla. |
| `/api/campaigns` | login | Campañas masivas y progreso. |
| `/api/bot-rules` | login | Reglas del chatbot y probador. |
| `/api/follow-ups` | login | Seguimientos y marcado como hecho. |
| `/api/products` | login | Catálogo (paginación, búsqueda, alta/edición, activar/pausar, borrado masivo; la importación del panel usa `POST /api/products` por fila). |
| `/api/cron` | `CRON_SECRET` | Tick de scheduler + worker. |
| `/status` | público | Identificación mínima del backend. |

### 5.3 Base de datos

Tablas principales en `database/schema.sql`: `users`, `sessions` (reservada; los JWT son stateless), `customers`, `conversations`, `messages`, `message_queue`, `scheduled_messages`, `communication_preferences`, `automation_logs`, `system_settings`, `rate_counters`, `worker_locks`, `products` (creada también por el modelo si no existe). Scripts de módulos añaden campañas, reglas, plantillas, seguimientos, almacenamiento de media, subidas del asistente y la vista `v_weekly_activity` usada por el dashboard.

- Triggers `set_updated_at()` en las tablas con `updated_at` (incluida `message_queue`).
- `messages` separa metadatos de `media_data` (`bytea`) y excluye los binarios en los listados; el archivo se lee solo en el endpoint de media o `getMediaData()`.
- RLS activado sin políticas en las tablas: bloquea el acceso vía API REST pública de Supabase con la `anon key`; el backend se conecta con el rol `postgres` del pooler.
- `schema.sql` y `cron.sql` son scripts que se ejecutan manualmente en el SQL Editor de Supabase.
- Estado observado en producción (solo conteos): `products=230`, `servicios=2`, `bot_rules=1`; `customers=0`, `conversations=0`, `messages=0`, `message_queue=0`, `campaigns=0`. `system_settings`: `automation_status=ACTIVE`, `pause_queue=true`, `assistant_mode=AVAILABLE`.

### 5.4 Servicios clave

- **`evolution.service.js`:** cliente HTTP hacia Evolution API; comprueba configuración (`EVOLUTION_API_URL`, `EVOLUTION_API_KEY`, `EVOLUTION_INSTANCE`), estado de conexión, creación de instancia, QR/pairing code, logout, configuración de webhook y envíos (texto, media, etc.). `checkConnection()` no lanza: devuelve `{status}` con `CONNECTED`, `DISCONNECTED`, `CONNECTING` o `ERROR`.
- **`evolutionEventParser.js`:** normaliza eventos de Evolution (`MESSAGES_UPSERT`, `CONNECTION_UPDATE`, `QRCODE_UPDATED`, etc.) y extrae contenido; **descarta/ignora archivos «Ver una vez»** para no exponerlos ni eludirlos.
- **`messageIntake.service.js`:** orquesta el mensaje entrante: dedupe por id externo, cliente/conversación, preferencias opt-in/out, reglas/flujos, IA, embudo automático, registro de mensajes y encolado de respuestas.
- **`ai.service.js` / `assistant.service.js`:** proveedores de IA configurables (Gemini, OpenAI, Anthropic, Ollama local), prompts del bot, memoria por cliente (`ai_profile`), búsqueda web y análisis multimodal; herramientas del asistente del panel (datos del sistema, catálogo, envío de WhatsApp con confirmación). El proveedor de producción configurado es Gemini.
- **`botFlow.service.js` / `rules.service.js`:** flujos guiados y reglas configurables del chatbot.
- **`funnelStage.service.js`:** embudo automático aprobado; solo permite avanzar `NUEVO → NEGOCIANDO → CERRADO` y nunca retroceder (verificado en `backend/checks/funnelStage.check.js`).
- **`scheduler.service.js`:** mueve mensajes programados vencidos a la cola y gestiona seguimientos programados.
- **`rateLimiter.service.js`:** ventanas por minuto/hora/día en la zona horaria `TIMEZONE` (claves con separadores, TTL en `rate_counters`), semáforo de concurrencia (`acquireLimited`/`release`) e intervalo entre envíos basado en `worker_last_send_at`.
- **`message.worker.js`:** flujo actual corregido: automatización → horario → consentimiento → intervalo/deadline → **conexión WhatsApp** → límites → concurrencia → **reclamo atómico `PENDING→PROCESSING`** → envío → registro. Reintentos hasta `MAX_RETRIES`; al superar el umbral de errores recientes, `anomalyDetection` pausa la cola automáticamente. Si falla el registro tras un envío exitoso, se hace un `markSent` best-effort para no duplicar.
- **`media.service.js`:** descarga/descifra y guarda multimedia; excluye «Ver una vez».
- **`eventBus.js` / `anomalyDetection.service.js`:** eventos internos y detección de picos de error.

---

## 6. Panel web (`public/`)

- **Tecnología:** HTML/CSS/JS vanilla sin build step. Fuente DM Sans / JetBrains Mono / Plus Jakarta Sans, estética oscura/clara tipo Fluent, adaptaciones responsive y de zoom. Tema guardado en `localStorage` (`wa_theme`).
- **`index.html`:** pantalla de login, barra superior con estado backend/BD/WhatsApp/modo y botón de conexión, pestañas (dashboard, clientes, conversaciones, cola, programados, logs, chat en vivo, catálogo, campañas, reglas, plantillas, seguimientos, etc.), modales y widget flotante de Nova.
- **`js/app.js`:** utilidades globales (`esc`, `apiFetch`, `getAuthToken`, `getAuthRole`, `fmtDate`, `fmtTime`), login/logout, health y polling, conexión WhatsApp (QR/pairing), automatización, clientes, conversaciones, cola, programados, logs, chat en vivo con polling cada 5 s solo con pestaña visible, envío de mensajes/adjuntos/encuestas/contactos/eventos, catálogo con paginación real (`limit/offset/search`), botón `ACTIVO/PAUSADO`, acciones `Editar`/`Eliminar`, importación CSV/XLSX fila por fila con pausa de 600 ms. Todos los datos dinámicos se escapan con `esc()` antes de `innerHTML`.
- **`js/pro.js`:** dashboard con KPIs reales (`/api/dashboard/stats`) refrescado cada 60 s si la pestaña está visible, campañas, reglas de chatbot con probador, filtros/modales de contactos, exportación/importación CSV, toasts y botones del topbar. Carga `/api/customers?limit=200` y filtra en cliente.
- **`js/assistant.js`:** ventana flotante de Nova; historial en `localStorage` (`wa_assistant_history`, máx. 80), adjuntos en base64, confirmación explícita antes de enviar WhatsApp, render markdown seguro (`mdLite` con escape previo).
- **`js/voice.js`:** dictado y lectura en voz alta con Web Speech API del navegador (sin subir audio); preferencias en `localStorage` (`wa_nova_voice`); el texto dictado viaja al mismo `/api/assistant/chat`.
- **Seguridad del panel:** token JWT en `localStorage` (`wa_admin_token`, 8 h); no hay cookie `HttpOnly`. El escape sistemático mitiga XSS almacenado; los enlaces de media llevan el token en query porque `<img>`/`<a>` no pueden enviar cabecera `Authorization` (mitigado en logs; pendiente evaluar URLs firmadas de corta duración).
- **Correcciones aplicadas en esta iteración:** `apiFetch` ya no trata el 401 del login como sesión expirada; la lista de conversaciones muestra la hora local con `fmtTime` en lugar de recortar la cadena UTC.

---

## 7. Extensión de Chrome (`chrome-extension/`)

- **Manifiesto MV3:** permisos `storage` y `tabs`; `host_permissions` solo `https://web.whatsapp.com/*`; `optional_host_permissions` incluye `http://localhost/*`, `http://127.0.0.1/*`, el dominio de producción y `https://*/*` (este último es más amplio de lo necesario y se recomienda restringir).
- **`content.js`:** inyecta un botón flotante y un panel CRM (Shadow DOM, estilos aislados) en WhatsApp Web; guarda notas/registros en `chrome.storage.local`; no lee mensajes si la auto-respuesta está apagada; usa selectores del DOM de WhatsApp Web (frágiles ante cambios de Meta).
- **`background.js`:** service worker que atiende `MICIERRO_GENERATE_REPLY`, valida que el remitente sea `https://web.whatsapp.com/`, lee URL/token del storage local y llama a `POST /api/extension/reply`. Restringe peticiones HTTP a localhost si la URL configurada es local.
- **`popup.js` / `popup.html`:** configuración de URL del backend, credenciales (se obtiene token con login), activar/pausar auto-respuesta y estados.
- **Limitaciones documentadas:** CRM local independiente (sin sincronía con PostgreSQL); selectores frágiles; no debe usarse la auto-respuesta de la extensión a la vez que el worker de Evolution para el mismo número (riesgo de respuestas duplicadas); token en `chrome.storage.local`.

---

## 8. Configuración e integraciones (solo nombres y estado)

- **`.env.example`** documenta: `NODE_ENV`, `DATABASE_URL`, `JWT_SECRET`, `CRON_SECRET`, `WEBHOOK_SECRET`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `EVOLUTION_API_URL`, `EVOLUTION_API_KEY`, `EVOLUTION_INSTANCE`, `WEBHOOK_URL`, `AI_PROVIDER`, `AI_MODEL`, `OLLAMA_BASE_URL`, `GEMINI_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `BOT_OWNER`, `BOT_PERSONA`, `START_TIME`, `END_TIME`, `TIMEZONE`, `MIN_DELAY_SECONDS`, `MAX_DELAY_SECONDS`, `MAX_MESSAGES_PER_MINUTE`, `MAX_MESSAGES_PER_HOUR`, `MAX_MESSAGES_PER_DAY`, `MAX_CONCURRENT_SENDS`, `MAX_RETRIES` (y variables de ajuste como `DB_POOL_MAX`, `DB_SSL`, `CORS_ORIGIN`, `LOG_LEVEL`, `CRON_BUDGET_MS`).
- **No existe `.env` real en disco** (solo `.env.example` con marcadores). En producción las variables viven en Vercel.
- **Vercel (producción):** variables legibles por API: `AI_PROVIDER=gemini`, `AI_MODEL=gemini-3.8-flash`, `EVOLUTION_INSTANCE=whatsapp-bot`, `TIMEZONE=America/Lima`, `START_TIME=00:00`, `END_TIME=23:59`. Variables sensibles de solo escritura: `EVOLUTION_API_KEY`, `EVOLUTION_API_URL`, `GEMINI_API_KEY`, `JWT_SECRET`, `CRON_SECRET`, `WEBHOOK_SECRET` (no recuperables por API/CLI; solo lectura en dashboard o rotación).
- **Supabase:** proyecto de producción activo con pooler de transacciones (puerto 6543). El backend usa SSL sin verificación estricta de cadena, por compatibilidad con el pooler.
- **Evolution API:** instancia `whatsapp-bot` en Railway (v2.3.7 observada). La API key antigua conocida ya no es válida (401); no debe reutilizarse.
- **GitHub:** rama `main` en el commit `bb2d442` (embudo automático) al momento de la auditoría; el remoto incluye commits previos de panel, catálogo, chat y embudo.
- **Deployment de producción observado:** el alias público `https://whatsapp-automation-peach.vercel.app` apuntaba al deployment generado desde `bb2d442`; login de producción verificado con la cuenta administradora principal (200 en login y `me`). Los deployments preview temporales fueron eliminados.
- **Cuentas:** existe la cuenta administradora principal en producción y una segunda cuenta `ADMIN` activa de prueba (id=10, correo de dominio local de pruebas, contraseña desconocida). Se recomienda desactivarla o eliminarla (requiere autorización).
- **Reglas de negocio heredadas vigentes:** no exponer ni eludir «Ver una vez»; embudo automático solo avanza sin retroceder; catálogo con botón `ACTIVO/PAUSADO` y acciones `Editar`/`Eliminar`; UI clara tipo Fluent compatible móvil/escritorio.

---

## 9. Pruebas y verificaciones existentes

| Herramienta | Comando | Estado |
|---|---|---|
| Checks sin dependencias (`node --test`) | `npm run check` | **204/204 en verde** tras esta iteración (189 previas + 15 nuevas) en 20 suites. |
| Jest | `npm test` | **No ejecutable**: `node_modules` no existe en el repo. Hay 10 archivos de prueba en `backend/tests/` y `tests/README.md`. |
| Smoke contra BD real | `npm run smoke` | No ejecutado en esta iteración (crea datos de prueba en la base configurada). |
| Simulador de webhook | `npm run simulate:webhook` | No ejecutado en esta iteración; requiere URL, secreto y credenciales. |
| Worker local | `npm run worker` | No ejecutado (requiere dependencias y BD/Evolution configuradas). |

Cobertura de los checks actuales (`backend/checks/`):

- `_harness.js`: intercepta `pg`, `pino`, `dotenv`, `axios`, `bcryptjs`, `jsonwebtoken` y carga el código real sin instalar paquetes.
- `funnelStage.check.js`: señales de negociación/cierre, sin falsos positivos ni retrocesos, SQL solo avanza.
- `viewOnce.check.js`: el parser nunca devuelve archivos «Ver una vez», aviso de reenvío y no descarga.
- `sql.check.js`: coherencia de las consultas SQL de los modelos con casos definidos (incluidos todos los exportados por cada modelo listado), comportamiento de modelos y configuración de conexión/env.
- `worker.check.js`: flujo del worker, pausas, horario, opt-out, desconexión, límites (incluida la devolución de cupos), concurrencia, intervalo, errores, anomalías, candado, cron, arranque perezoso.
- `security.check.js` (nuevo): redacción de tokens en URL/query/logs, 404 sin query, higiene de secretos en `diag-check.js` y en el código, regresiones estáticas del panel (login 401 y hora local).

---

## 10. Estado observado en producción

| Aspecto | Observación |
|---|---|
| Backend/BD | Desplegado y accesible; login de administrador verificado. |
| WhatsApp | `DISCONNECTED` (`state=close`, instancia `whatsapp-bot`); requiere reconexión con QR desde el panel. |
| Cola | `pause_queue=true`; aunque hay automatización `ACTIVE`, el worker no envía mientras la cola esté pausada. |
| Datos | Catálogo con 230 productos, 2 servicios y 1 regla de bot; sin clientes, conversaciones, mensajes, cola ni campañas. |
| IA | Proveedor Gemini configurado; clave sensible de solo escritura. |
| Administradores | Cuenta principal activa + cuenta `ADMIN` secundaria de prueba activa (id=10) sin contraseña conocida. |
| Variables sensibles | No recuperables por API/CLI; deben gestionarse en el dashboard de Vercel o rotarse. |

---

## 11. Conclusión de la investigación

La arquitectura es coherente y está bien orientada a un despliegue serverless de bajo costo (Vercel + Supabase + Evolution API en Railway). Las funcionalidades de las fases 1–11 están presentes y las reglas heredadas se mantienen. Los principales riesgos están en **higiene de secretos**, **fiabilidad de la cola bajo desconexión o concurrencia**, y **escalabilidad del panel** cuando crezca el volumen de clientes/mensajes. Las mejoras de bajo riesgo aplicadas en esta iteración refuerzan esos puntos sin cambiar la arquitectura ni agregar dependencias.
