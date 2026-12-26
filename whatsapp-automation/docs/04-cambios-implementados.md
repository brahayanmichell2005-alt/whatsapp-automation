# Cambios implementados y validación

**Proyecto:** WhatsApp Automation – CRM, bot y asistente inteligente
**Fecha:** 2026-12-26
**Alcance:** Fases 0–3 del plan (hardening, seguridad operativa sin rotar la contraseña de BD, fiabilidad de cola/worker, rendimiento y calidad), ejecutadas directamente en producción con autorización del usuario, más migración SQL aditiva, limpieza de duplicados, CI y documentación.

> **Reglas respetadas:** sin dependencias nuevas (`npm ci` solo instaló lo ya declarado en `package.json`/`package-lock.json`); sin servicios ni APIs de pago; sin rotar la contraseña de PostgreSQL/Supabase (omitida explícitamente por el usuario); sin cambios de comportamiento en «Ver una vez», embudo automático `NUEVO → NEGOCIANDO → CERRADO`, catálogo (`ACTIVO/PAUSADO`, `Editar`/`Eliminar`) ni UI tipo Fluent. No se imprimieron ni commitearon secretos.

---

## 1. Resumen de cambios

| Fase | Área | Cambio | Archivos principales |
|---|---|---|---|
| 0 | Seguridad / logs | Redacción de `?token=` y parámetros sensibles en URLs/query; `redact` en Pino; serializador propio | `backend/src/utils/logRedact.js` (nuevo), `app.js`, `logger.js` |
| 0 | Seguridad / errores | 404 sin query string; `diag-check.js` sin credenciales ni rutas locales | `middleware/errorHandler.js`, `database/diag-check.js` |
| 0 | Fiabilidad | Reclamo atómico `markProcessing`; conexión de WhatsApp antes de cupos; devolución de cupos (`rateCounter.decrement`) | `messageQueue.model.js`, `rateCounter.model.js`, `rateLimiter.service.js`, `message.worker.js` |
| 0 | Panel | 401 del login no cierra sesión; hora local `fmtTime` | `public/js/app.js` |
| 1 | Seguridad operativa | Admin secundario id=10 desactivado en producción; `CORS_ORIGIN` fijado en Vercel; extensión sin `https://*/*`; limpieza de duplicados | Vercel/BD (config), `chrome-extension/manifest.json`, archivos eliminados |
| 2 | Fiabilidad | `SEND_SAFETY_MS = 20 s`, `LOCK_MARGIN_SECONDS = 30`, `STALE_PROCESSING_MINUTES = 5`, `lockTtlSecondsFor`; caché de conexión 5 s; `EVOLUTION_API_URL` con prioridad sobre DB | `message.worker.js`, `evolution.service.js` |
| 2 | Operación | Script `reset:admin` (runbook de recuperación) | `backend/scripts/reset-admin.js` (nuevo), `package.json` |
| 3 | Backend clientes | Filtros/paginación en SQL (`search`, `status`, `interestType`) y `GET /api/customers/count` | `customer.model.js`, `customer.controller.js`, `customer.routes.js` |
| 3 | Backend campañas | Audiencia normalizada en SQL con exclusión de `opted_out`, conteo previo, encolado `UNNEST` idempotente, progreso agregado, rollback si falla el encolado | `campaign.model.js`, `campaign.controller.js`, `campaign.routes.js` |
| 3 | Backend catálogo | `POST /api/products/import` (hasta 100 por lote, errores por fila, sin filtrar detalles de BD) | `product.controller.js`, `product.routes.js` |
| 3 | Backend rate limit | 429 en JSON con mensaje claro | `app.js` |
| 3 | Panel | `apiFetch` con `AbortController` (20 s) y mensajes de red/timeout/429; `fetchHealth` pausado con pestaña oculta; contactos con filtros/paginación en servidor y embudo separado; audiencia de campañas en servidor con conteo exacto y «Cargar más»; importación de productos en lotes de 50 | `public/js/app.js`, `public/js/pro.js`, `public/index.html`, `public/css/style.css` |
| 3 | Base de datos | Migración aditiva e idempotente de columnas/índices aplicada en producción; `schema.sql` sincronizado; RLS en `campaigns`/`products` | `database/performance-indexes.sql` (nuevo), `database/schema.sql` |
| 3 | Limpieza | Eliminados `index.html.bak`, `backend/backend/…` (3 duplicados), `arreglo-ia (2).zip`, `fix-nombres.sql` | — |
| 3 | Calidad | Checks SQL/seguridad/worker/límites ampliados; 4 pruebas HTTP de importación; suite nueva de campañas; CI en GitHub Actions | `backend/checks/*`, `backend/tests/*`, `.github/workflows/ci.yml` (nuevo) |
| Docs | Documentación | README actualizado; entregables 01–04 | `README.md`, `docs/*` |

---

## 2. Detalle técnico

### 2.1 Fase 0 — hardening seguro

- **`diag-check.js`:** usa `require('pg')`, carga `.env` con las mismas rutas que `config/env.js` y lee `DATABASE_URL || DIRECT_URL`; si falta, muestra un error claro. Sin hosts, cadenas de conexión ni rutas locales.
- **`logRedact.js` + `app.js` + `logger.js`:** `redactUrl`/`redactQuery` ocultan `token`, `access_token`, `refresh_token`, `api_key`, `apikey`, `key`, `secret`, `password`, `auth`, `authorization` (sin distinguir mayúsculas; también URL-encoded). `serializeRequest` devuelve `{ id, method, url redactada, query redactada, remoteAddress, remotePort }` y **no** incluye cabeceras. `pinoHttp` usa `serializers: { req: serializeRequest }`; el logger añade `redact` con rutas explícitas y censor `[Redacted]`.
- **404:** `notFoundHandler` responde `Ruta no encontrada: <METODO> <req.path>` (sin query string).
- **`markProcessing(id)`:** `UPDATE … SET status = 'PROCESSING' WHERE id = $1 AND status = 'PENDING' RETURNING id`; devuelve `true`/`false`. El worker omite el envío si otro proceso reclamó el mensaje.
- **Rate limit de envío:** `reserveWithLimit` revierte el incremento si supera el límite; `checkSendLimits` evalúa minuto → hora → día y devuelve con `decrement` los cupos ya reservados si un límite posterior rechaza. `rateCounterModel.decrement`: `GREATEST(hits - 1, 0)`.
- **Worker:** comprueba automatización, horario, consentimiento, presupuesto de tiempo y **conexión de WhatsApp** antes de consumir límites o el semáforo de concurrencia; el `finally` libera el cupo en todos los caminos.
- **Panel:** `esLogin = String(path).split('?')[0] === '/api/auth/login'`; un 401 de login no ejecuta `logout()` y muestra el mensaje real. `fmtTime` formatea en `es-PE` con `new Date(value)`.

### 2.2 Fase 1 — seguridad operativa en producción

- **Admin secundario (id=10):** desactivado en producción (`active=false`); id=1 permanece `ADMIN` activo. No se borraron cuentas.
- **`CORS_ORIGIN`:** variable de producción en Vercel fijada al dominio del panel (`https://whatsapp-automation-peach.vercel.app`); redeploy aplicado.
- **Extensión de Chrome:** `chrome-extension/manifest.json` conserva en `optional_host_permissions` solo `http://localhost/*`, `http://127.0.0.1/*` y `https://whatsapp-automation-peach.vercel.app/*`. **Requiere recargar la extensión manualmente** en cada equipo.
- **Limpieza de archivos (tras confirmar que estaban trackeados y sin referencias en código):**
  - `public/index.html.bak` (respaldo antiguo servido como estático).
  - `backend/backend/src/models/message.model.js`, `backend/backend/src/services/ai.service.js`, `backend/backend/src/services/messageIntake.service.js` (copias fuera de la ruta real).
  - `backend/src/services/arreglo-ia (2).zip` (ZIP sobrante).
  - `fix-nombres.sql`: script SQL suelto de un solo uso para limpiar nombres de relleno; el modelo ya valida nombres útiles (`isUsableName`) y los reemplaza cuando llega uno válido, por lo que no era necesario conservarlo.
- **No se rotó la contraseña de PostgreSQL/Supabase** (decisión expresa del usuario; sigue pendiente, junto con la evaluación de rotar el resto de secretos). El archivo `diag-check.js` ya no la contiene, pero permanece en el historial git (commit `704ec51`).

### 2.3 Fase 2 — fiabilidad de cola/worker y operación

- **`backend/src/workers/message.worker.js`:**
  - `EVOLUTION_HTTP_TIMEOUT_MS = 15000`; `SEND_SAFETY_MS = 15000 + 5000 = 20000` (no se inicia otro envío si no quedan 20 s antes del deadline).
  - `STALE_PROCESSING_MINUTES = 5`: `requeueStale(5)` devuelve a `PENDING` mensajes `PROCESSING` con `updated_at` de más de 5 min (muy por encima del timeout de 15 s de envío).
  - `LOCK_MARGIN_SECONDS = 30`; `lockTtlSecondsFor(budgetMs) = ceil((budgetMs || 30000)/1000) + 30`: el candado dura todo el presupuesto + 30 s de margen.
  - **Política de cupos ante fallo:** sin cambios (decisión del usuario: mantener el consumo conservador actual).
- **`backend/src/services/evolution.service.js`:**
  - `checkConnection(opts)`: caché de 5 s (`opts.fresh === true` la omite), devuelve copia del resultado; `clearConnectionCache()` exportado y también invocado por `clearUrlCache()`.
  - Resolución de URL: `EVOLUTION_API_URL` (Vercel) tiene prioridad; solo si falta se usa `system_settings.evolution_api_url`. Una URL vieja en BD ya no deja el backend apuntando a un host muerto.
- **`reset:admin` (`backend/scripts/reset-admin.js`):** lee `DATABASE_URL`, `ADMIN_EMAIL` y `ADMIN_PASSWORD` del entorno (mínimo 12 caracteres; nunca por argumentos); si el correo existe actualiza hash, rol `ADMIN` y `active=true`; si no, crea el usuario. No imprime contraseña, hash ni URL; redacta URLs en errores. Documentado en README.

### 2.4 Fase 3 — backend

**Clientes (`customer.model.js`, `customer.controller.js`, `customer.routes.js`):**

- `escapeLike` escapa `\`, `%` y `_`; `buildCustomerFilter({ search, status, interestType })` arma un `WHERE` parametrizado compartido por `list` y `count`:
  - `search`: `ILIKE` sobre `name`, `phone` y `COALESCE(email, '')` con `ESCAPE '\'`; si el término tiene ≥ 3 dígitos y difiere del texto original, añade búsqueda por esos dígitos en `phone` (tolera `+`, espacios, guiones).
  - `status`: `ACTIVE | BLOCKED | ARCHIVED`; `interestType`: `PRODUCTO | SERVICIO | INDECISO` (acepta también `interest_type`). Valores fuera de catálogo se ignoran.
- `list({ limit, offset, search, status, interestType })` con límite seguro 1..200 y `ORDER BY updated_at DESC, id DESC`; `count(filters)` devuelve número.
- Rutas: `GET /api/customers/count` registrada **antes** de `GET /api/customers/:id`; `GET /api/customers` sigue devolviendo un array (compatible).

**Campañas (`campaign.model.js`, `campaign.controller.js`, `campaign.routes.js`):**

- `normalizeAudience(audience)` (pura): `ALL` → `{ mode:'ALL', statuses:['ACTIVE'], interestTypes:[] }`; `FILTER` valida estados/intereses (por defecto `statuses:['ACTIVE']`); `LIST` deja ids enteros positivos, únicos y ordenados.
- `audienceFilter` siempre excluye `communication_preferences.opted_out = true` mediante `LEFT JOIN communication_preferences cp` + `COALESCE(cp.opted_out, FALSE) = FALSE`; usa `= ANY($n::int[])` / `= ANY($n::text[])`.
- `countAudience` (conteo exacto), `resolveAudience(audience, 500)` (tope en SQL con `ORDER BY c.id ASC LIMIT`), `enqueueMany(campaignId, items)` en una sola sentencia con `UNNEST($2::int[], $3::text[], $4::text[], $5::text[])` + `ON CONFLICT DO NOTHING` y claves `campaign:${campaignId}:customer:${customerId}` (aprovecha el índice único parcial de `idempotency_key`).
- `progressFor(ids)`: una consulta `GROUP BY campaign_id, status` para todo el listado (elimina el N+1); `GET /api/campaigns` la usa y calcula `sent`, `failed`, `pending` y `COMPLETED`.
- `POST /api/campaigns/audience-count`: acepta `{ audience }` o el cuerpo directo; responde `{ total, maxRecipients: 500, exceedsLimit }`; no encola nada.
- `POST /api/campaigns`: normaliza audiencia → valida con `countAudience` (0 o >500 → 400 con los mensajes existentes) → `resolveAudience` → crea campaña → `enqueueMany`. Si el encolado falla, elimina la campaña recién creada (best-effort) y propaga el error. La personalización `{{nombre}}`/`{{telefono}}` usa función de reemplazo para que un nombre con `$&` no se interprete como patrón.

**Catálogo (`product.controller.js`, `product.routes.js`):**

- `productFieldsFromBody(body, { requireName })` reutiliza la misma sanitización/validación que `create`/`update` (textos recortados, `parseImage`, `active` booleano).
- `POST /api/products/import`: `{ items: [{ id?, ...campos, line? }] }`, máximo **100** por lote (400 si no es array, está vacío o excede). Con `id` válido actualiza (si no existe → error por fila `Producto no encontrado`; sin campos → `skipped`); sin `id` crea. Responde `{ created, updated, skipped, errors: [{ index, line, id?, error }] }`. Los errores de BD se registran en el log y al cliente solo se le devuelve `'No se pudo guardar el producto'`.

**Rate limit global (`app.js`):**

- `apiLimiter` (120 req/min por IP) añade `handler` que responde `429` JSON `{ error: 'Demasiadas solicitudes. Espera un momento e inténtalo de nuevo.' }`.

### 2.5 Fase 3 — frontend

**`public/js/app.js`:**

- `apiFetch`: crea `AbortController`, temporizador de 20 s (`options.timeoutMs` opcional, se elimina antes del `fetch`) y `clearTimeout` en `finally`. Errores claros: `'La solicitud tardó demasiado. Revisa tu conexión e inténtalo de nuevo.'` (timeout), `'No se pudo conectar con el servidor. Revisa tu conexión e inténtalo de nuevo.'` (red) y fallback de 429 si el proxy no devuelve JSON. Se conservan `esLogin`, `if (res.status === 401 && !esLogin)` y `throw new Error(body.error || \`Error ${res.status}\`)` exigidos por los checks.
- `fetchHealth`: no consulta si `document.hidden`; el intervalo comprueba `!document.hidden && getAuthToken()`; listener `visibilitychange` refresca al volver a la pestaña.
- **Contactos:** `customersState { page, pageSize: 50, total, totalAll, requestId }`; `readCustomerFilters()` lee `#cust-search`, `#cust-filter-status`, `#cust-filter-interest`; `loadCustomers(options)` pide en paralelo `GET /api/customers?limit&offset&search&status&interestType` y `GET /api/customers/count` con los mismos filtros, descarta respuestas viejas con `requestId`, corrige la página si queda fuera de rango, pinta solo la página y actualiza el paginador (`#cust-count`, `#cust-page`, `#cust-prev`, `#cust-next`). El embudo se carga aparte con `loadFunnelBoard()` (`GET /api/customers?limit=200`) solo sin filtros y si `withFunnel !== false`. El badge de contactos usa el total general. `setCustomerStage` actualiza también la caché del embudo.
- **Importación de productos:** `importProductsFile` compara contra todo el catálogo (una consulta `GET /api/products/all`), arma los items (con `id` si existe, `line`) y los envía en lotes de **50** a `POST /api/products/import` sin `sleep(600)` por fila. Acumula `creados/actualizados/omitidos/errores`; si un lote completo falla, esas filas se informan como omitidas sin abortar los siguientes. Reporta hasta 5 mensajes con `Línea N` o `Fila N`.

**`public/js/pro.js`:**

- **Campañas:** `camp = { customers, loaded, selected, search, offset, total, requestId }`; `loadAudiencePage(offset, { append })` consulta `GET /api/customers` (100 por página, `search` en servidor) y `/api/customers/count`; botón `#cp-list-more` («Cargar más») cuando hay más resultados; selección preservada por `Set` de ids. `updateAudienceSummary()` (debounce 250 ms, secuencia anti-carrera) llama a `POST /api/campaigns/audience-count` para `ALL`/`FILTER` y usa la selección local para `LIST`; muestra el conteo exacto (tope 500) y aplica la clase `warn` si se excede o falla el cálculo. Búsqueda con debounce 300 ms; `change` en filtros recalcula; al abrir la pestaña también actualiza el resumen.
- **Contactos:** eliminado `filterCustomerRows` (filtrado en cliente); búsqueda con debounce 300 ms → `loadCustomers({ page: 1, withFunnel: false })`; selects → `loadCustomers({ page: 1 })`; botones `#cust-prev`/`#cust-next` usan `customersState.page`.
- **`index.html`/`style.css`:** pager `#cust-pager` en `tab-customers`; estilos `.cp-list .cp-more` y `.cp-aud-sum.warn`.

### 2.6 Base de datos: migración Fase 3 y sincronización de `schema.sql`

**`database/performance-indexes.sql` (nuevo, aditivo e idempotente; aplicado en producción):**

- Crea `campaigns` si no existe (misma definición que `pro-suite.sql`), con `idx_campaigns_created` y RLS activado.
- Añade a `message_queue` las columnas que falten: `campaign_id`, `idempotency_key VARCHAR(200)`, `response_job_id`, `response_generation`, `uncertain_at`; crea la FK `message_queue_campaign_id_fkey` si no existe; amplía `message_queue_status_check` para incluir `UNCERTAIN` solo si falta (bloque `DO`).
- Añade a `products` las columnas `code`, `cost`, `box_price`, `units_per_box`, `unit_measure`, `producto`, `image_url` si faltan.
- Crea índices `IF NOT EXISTS`:
  - `idx_messages_conversation_id_desc (conversation_id, id DESC)`
  - `idx_queue_status_id (status, id)`
  - `idx_queue_campaign_status (campaign_id, status)`
  - `idx_customers_updated_id (updated_at DESC, id DESC)`
  - `uq_message_queue_idempotency_key (idempotency_key) WHERE idempotency_key IS NOT NULL` (único parcial)
- **Aplicación en producción:** ejecutada dos veces dentro de una transacción con `pg`; ambas terminaron `MIGRATION_OK` (idempotencia comprobada). Verificación posterior: 5/5 índices presentes; 12/12 columnas de `message_queue`/`products` presentes; `message_queue_status_check` con `UNCERTAIN`; FK `message_queue_campaign_id_fkey` OK; RLS en `campaigns` activo. Sin cambios en los datos (16 mensajes en cola, 3 clientes, 230 productos, 0 campañas).
- **Reversión:** al ser aditiva, no hace falta deshacer columnas; si se quisiera, `DROP INDEX IF EXISTS <nombre>` para cada índice nuevo. No se borraron datos ni columnas.
- **`database/schema.sql`:** sincronizado para instalaciones nuevas — tabla `campaigns`, columnas extra de `message_queue` (incluido `UNCERTAIN` en el CHECK, `idempotency_key`, `campaign_id`, `response_job_id`, `response_generation`, `uncertain_at`), columnas del catálogo en `products` con `ALTER … IF NOT EXISTS` para bases antiguas, bloque `DO` del CHECK de estado, índices de rendimiento, RLS para `campaigns` y `products`. Se mantiene re-ejecutable.

### 2.7 Limpieza, CI y documentación

- **Limpieza:** ver §2.2 (`index.html.bak`, 3 duplicados `backend/backend/…`, ZIP y `fix-nombres.sql` eliminados con `git rm`; nada los referenciaba).
- **CI (`.github/workflows/ci.yml`, raíz del repo):** en `push`/`pull_request` que toquen `whatsapp-automation/**`, con `working-directory: whatsapp-automation`, Node 22 (coincide con `engines`), `npm ci`, `npm run check`, `npm test`; permisos de solo lectura y cancelación de ejecuciones previas.
- **README:** estructura actualizada, paso de migración/módulos SQL, `CORS_ORIGIN`, conteos reales (256 checks / 92 tests), nuevos endpoints, runbook `reset:admin`, seguridad (timeout/429, permisos de extensión) y enlace a `docs/`.
- **`docs/02` y `docs/03`:** nota de actualización y tabla de estado real por ítem; este documento resume el detalle.

---

## 3. Pruebas ejecutadas y resultados reales

| Comprobación | Comando | Resultado |
|---|---|---|
| Sintaxis de archivos JS tocados | `node --check` sobre `public/js/app.js`, `public/js/pro.js`, modelos, controladores, `app.js`, `reset-admin.js` | **OK** |
| Verificaciones sin BD | `npm run check` | **256 pruebas, 20 suites, 256 pass, 0 fail, 0 skipped** (~0,7 s) |
| Pruebas Jest | `npm test` | **11 suites, 92 tests, 92 pass** (~4 s) |
| Dependencias | `npm ci` | OK con las dependencias ya declaradas (sin altas nuevas) |
| Migración SQL | `database/performance-indexes.sql` en producción (2 ejecuciones) | **OK idempotente**; 5 índices, 12 columnas, CHECK, FK y RLS verificados |
| Despliegue y verificación en producción | ver §4 | **OK** (detalle abajo) |
| E2E de navegador (Playwright) | — | **No ejecutado** (requiere dependencias de desarrollo nuevas); validación con checks estáticos, pruebas HTTP de backend y verificación de endpoints reales |

**Cobertura nueva destacada:**

- `backend/checks/sql.check.js`: casos de `customer.count`, `campaign.model` (todas las funciones con SQL; `normalize`/`normalizeAudience` como puras), `product.model`; pruebas de escape de comodines, filtros compartidos, normalización de audiencia, exclusión de `opted_out` en conteo y resolución, `UNNEST` + claves de idempotencia y `progressFor`.
- `backend/checks/security.check.js`: `AbortController`/timeout/429 en `apiFetch`, handler 429 JSON en `app.js`, `fetchHealth` oculto/`visibilitychange`, contactos server-side y pager, importación por lotes sin `sleep(600)`, orden de rutas `/count`, `/import`, `/audience-count`.
- `backend/checks/worker.check.js`: reclamo atómico, carrera entre procesos, devolución de cupos, WhatsApp desconectado sin consumir cupos, TTL del candado (`lockTtlSecondsFor`).
- `backend/tests/product.routes.test.js`: 4 pruebas nuevas de `POST /api/products/import` (crear/actualizar, errores por fila, límites, `skipped` y error de BD genérico).
- `backend/tests/campaign.routes.test.js`: 7 pruebas (audience-count y tope, creación con normalización/encolado/personalización con `$&`, audiencia vacía o >500, rollback si falla el encolado, listado con `progressFor` en una sola llamada y estado `COMPLETED`).
- `backend/tests/evolution.service.test.js`: precedencia de `EVOLUTION_API_URL`, caché de conexión de 5 s, `fresh`/`clearConnectionCache`.

> Honestidad: los checks de frontend son estructurales sobre el código fuente; las pruebas de backend sí ejecutan el código real con dobles de paquetes/BD, y la verificación de §4 se hizo contra el deployment real. No se ejecutó `npm run smoke` (escribe datos de prueba).

---

## 4. Despliegue en producción y verificación

**Publicación:**

- Commit `d2cdec8` («Optimiza seguridad, fiabilidad y rendimiento del CRM WhatsApp (fases 0-3)») publicado en `origin/main` del repositorio `brahayanmichell2005-alt/whatsapp-automation`. Solo se incluyeron archivos de `whatsapp-automation/` y `.github/workflows/ci.yml`; los ZIP del directorio padre no se tocaron.
- **CI (GitHub Actions):** workflow `CI` ejecutado sobre `d2cdec8` en `main` → **completed / success** (`npm ci`, `npm run check`, `npm test`).
- **Vercel:** el push disparó el deployment de Git `whatsapp-automation-f1cmigavx` (Ready); tras añadir `CORS_ORIGIN` a Production se hizo `vercel redeploy` del mismo commit → `whatsapp-automation-rkbmap16y`, **Ready** y aliased a `https://whatsapp-automation-peach.vercel.app` (producción). El primer intento de `vercel --prod` desde la subcarpeta falló porque el Root Directory del proyecto ya es `whatsapp-automation`; se resolvió con `vercel redeploy` del deployment del commit.
- **Rollback disponible:** Vercel permite promover el deployment anterior (`whatsapp-automation-g3eemgvgf`, 8 días antes) o `git revert d2cdec8`. La migración SQL es aditiva; para revertir índices: `DROP INDEX IF EXISTS idx_messages_conversation_id_desc, idx_queue_status_id, idx_queue_campaign_status, idx_customers_updated_id, uq_message_queue_idempotency_key;`.

**Verificación real contra producción (2026-12-26):**

| Comprobación | Resultado observado |
|---|---|
| `GET /api/dashboard/health` | `200` · `{"backend":"UP","database":"UP","whatsapp":"DISCONNECTED",…}` |
| `GET /api/instance/status` | `200` · `{"status":"DISCONNECTED","state":"close","instance":"whatsapp-bot"}` |
| `GET /api/ruta-inexistente?token=PRUEBA_404` | `404` · `{"error":"Ruta no encontrada: GET /api/ruta-inexistente"}`; la respuesta no contiene el token |
| Logs de runtime (Vercel) de esa petición | `url: "/api/ruta-inexistente?token=[Redacted]"`, `query: {"token":"[Redacted]"}`; el valor `PRUEBA_404` **no aparece** en los logs |
| CORS con `Origin: https://whatsapp-automation-peach.vercel.app` | `Access-Control-Allow-Origin: https://whatsapp-automation-peach.vercel.app` |
| CORS con `Origin: https://evil.example` | Sin cabecera `Access-Control-Allow-Origin` |
| Rutas protegidas sin token (`GET /api/customers/count`, `GET /api/customers?limit=1&search=…`, `POST /api/campaigns/audience-count`, `POST /api/products/import`, `GET /api/campaigns`) | `401 {"error":"Autenticacion requerida"}` en todas → rutas desplegadas y protegidas (si no existieran darían 404) |
| Token inválido en ruta protegida | `401 {"error":"Token invalido o expirado"}` |
| Login con credenciales inválidas | `401 {"error":"Credenciales invalidas"}` |
| `GET /index.html.bak` | `404` (archivo eliminado y no servido) |
| Frontend servido (`/js/app.js`, `/js/pro.js`, `/index.html`) | Contiene `AbortController`, `loadCustomers(options)`, `/api/products/import`, `/api/campaigns/audience-count`, `cp-list-more` y `cust-pager` → build nuevo activo |
| Datos en BD tras la migración | 16 en cola, 3 clientes, 230 productos, 0 campañas (sin cambios) |

**Límites de la verificación (honestidad):**

- No se pudo probar con **token de sesión válido** contra producción porque los valores cifrados de Vercel (`ADMIN_EMAIL`, `ADMIN_PASSWORD`, `JWT_SECRET`, etc.) no son recuperables por CLI y no había credenciales locales; no se creó ni modificó ningún usuario admin para probar. El comportamiento autenticado de los endpoints nuevos está cubierto por las 92 pruebas Jest y los 256 checks, y las rutas se confirmaron desplegadas por el `401` (no `404`).
- No se provocó un `429` real en producción para no bloquear la IP propia; su handler JSON está cubierto por check estático y por el comportamiento de `express-rate-limit`.
- **WhatsApp sigue desconectado** (`DISCONNECTED`, `state=close`). Para reanudar envíos, el administrador debe abrir el panel, generar/escanear el QR (o reconectar la instancia) y, cuando el estado sea `CONNECTED`, reanudar la cola si está pausada. No se envió ningún mensaje durante la verificación.

---

## 5. Pendientes que requieren decisión o autorización

1. **Rotación de la contraseña de PostgreSQL/Supabase** y actualización de `DATABASE_URL` en Vercel: **omitida por decisión del usuario**; sigue pendiente porque la credencial antigua está en el historial git (commit `704ec51`). Evaluar también `JWT_SECRET`, `CRON_SECRET`, `WEBHOOK_SECRET`, `EVOLUTION_API_KEY` y `GEMINI_API_KEY` (no autorizadas explícitamente).
2. **Recargar la extensión de Chrome** en los equipos para aplicar los permisos reducidos.
3. **Reconectar WhatsApp:** el estado de la instancia requiere escanear el QR desde el panel (acción del usuario). Reanudar la cola si corresponde.
4. **E2E de navegador, CSP/headers, `pg_trgm` y KPIs materializados** (Fase 3.5/3.9/3.10), si se desea continuar.
5. **Token de multimedia en URL y revocación de sesiones** (Fase 1.8/1.9): requieren decisión por cambiar comportamiento.
6. **Fase 4 con costo** (API oficial de WhatsApp Cloud, planes de IA, Chrome Web Store, planes Pro, monitoreo): nada contratado; requiere cuentas, método de pago y presupuesto concreto.

---

## 6. Archivos modificados/nuevos/eliminados

**Nuevos:**

- `backend/src/utils/logRedact.js`
- `backend/checks/security.check.js`
- `backend/scripts/reset-admin.js`
- `backend/tests/campaign.routes.test.js`
- `database/performance-indexes.sql`
- `.github/workflows/ci.yml` (raíz del repo)
- `docs/01-informe-investigacion.md`, `docs/02-diagnostico.md`, `docs/03-plan-optimizacion.md`, `docs/04-cambios-implementados.md`

**Modificados:**

- `backend/src/app.js`, `backend/src/controllers/campaign.controller.js`, `backend/src/controllers/customer.controller.js`, `backend/src/controllers/product.controller.js`
- `backend/src/models/campaign.model.js`, `backend/src/models/customer.model.js`, `backend/src/models/messageQueue.model.js`, `backend/src/models/rateCounter.model.js`
- `backend/src/routes/campaign.routes.js`, `backend/src/routes/customer.routes.js`, `backend/src/routes/product.routes.js`
- `backend/src/services/evolution.service.js`, `backend/src/services/rateLimiter.service.js`
- `backend/src/workers/message.worker.js`, `backend/src/utils/logger.js`, `backend/src/middleware/errorHandler.js`, `backend/src/database/diag-check.js`
- `backend/checks/sql.check.js`, `backend/checks/worker.check.js`
- `backend/tests/evolution.service.test.js`, `backend/tests/messageIntake.service.test.js`, `backend/tests/product.routes.test.js`
- `public/js/app.js`, `public/js/pro.js`, `public/index.html`, `public/css/style.css`
- `database/schema.sql`, `chrome-extension/manifest.json`, `package.json`, `README.md`

**Eliminados:**

- `public/index.html.bak`
- `backend/backend/src/models/message.model.js`
- `backend/backend/src/services/ai.service.js`
- `backend/backend/src/services/messageIntake.service.js`
- `backend/src/services/arreglo-ia (2).zip`
- `fix-nombres.sql`
