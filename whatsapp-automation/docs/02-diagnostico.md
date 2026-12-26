# Diagnóstico técnico

**Proyecto:** WhatsApp Automation – CRM, bot y asistente inteligente
**Base:** hallazgos de `01-informe-investigacion.md`
**Fecha:** 2026-12-26
**Criterio de severidad:** Crítico (exposición directa de datos/credenciales o pérdida de servicio), Alto (fallo funcional/seguridad relevante), Medio (impacto operativo o de escalabilidad), Bajo (calidad/mantenimiento).

> Estado de cada hallazgo: **Corregido** = cambio aplicado en el árbol de trabajo y cubierto por `npm run check`; **Pendiente** = requiere autorización, ventana de mantenimiento, cambio de configuración/credenciales o decisión de producto; **Observación** = comportamiento intencional o riesgo aceptado documentado.
>
> **Nota de actualización (misma fecha):** este diagnóstico describe el estado inicial de la investigación. Después de la autorización del usuario se ejecutaron las Fases 1–3 (seguridad operativa sin rotar la contraseña de BD, fiabilidad de cola/worker, contactos/campañas SQL, importación por lotes, timeout/429, índices en producción, limpieza, Jest+CI y despliegue). El estado real por hallazgo está en `03-plan-optimizacion.md` §2.1 y el detalle en `04-cambios-implementados.md`.

---

## 1. Resumen por severidad

| Severidad | Corregidos en esta iteración | Pendientes / observaciones |
|---|---|---|
| Crítico | — | S-01: rotación de la contraseña de BD expuesta en el historial git (el archivo ya fue saneado). |
| Alto | S-01 (archivo), S-02, R-01, R-02, U-01 | — |
| Medio | S-03, R-03, M-01 | S-04, S-05, S-06, R-04, R-05*, R-06*, P-01, P-02, P-03, U-03 (ligado a P-02), U-04, U-05, M-02, M-03 |
| Bajo | U-02 | S-07, R-07, R-08, P-04, P-05, P-06, U-06 (ligado a P-03), U-07* |

\* Observaciones o decisiones de producto, no defectos funcionales.

**Quick wins aplicados** (bajo riesgo, sin dependencias nuevas, sin cambiar la arquitectura ni las reglas de negocio): redacción de tokens en logs, sanitización de `diag-check.js`, 404 sin query, 401 del login, hora local del chat, reordenamiento de chequeos del worker, reclamo atómico de la cola, devolución de cupos rechazados y documentación actualizada.

---

## 2. Seguridad

### S-01 · Crítico · Credenciales reales de PostgreSQL hardcodeadas en el repositorio — **Corregido el archivo / Pendiente rotación**

- **Evidencia:** `backend/src/database/diag-check.js` contenía una cadena de conexión `postgresql://...` con usuario y contraseña reales del pooler de producción, además de un `require()` con ruta absoluta local `D:/...`. El archivo está en el historial de git (commit `704ec51`), por lo que la credencial debe considerarse **expuesta**.
- **Impacto:** acceso total a la base de datos (lectura/escritura de clientes, mensajes, configuración y usuarios del panel) para cualquiera con acceso al repositorio o a copias/backups del mismo. La ruta local rompía el script en cualquier otra máquina.
- **Corrección aplicada:** el script ahora usa `require('pg')` y lee `DATABASE_URL` (o `DIRECT_URL`) del entorno o de `.env`; si falta, termina con mensaje claro sin conectar. Se añadió un check de seguridad que falla si el archivo vuelve a contener credenciales o rutas locales.
- **Pendiente (requiere autorización):** rotar la contraseña de PostgreSQL en Supabase, actualizar `DATABASE_URL` en Vercel y redeployar. Un cambio de contraseña invalida la cadena filtrada. Valorar también revisar la lista de accesos al repositorio y a Supabase. No se modificaron credenciales en esta iteración.
- **Nota:** `diag-check.js` es un script manual, no forma parte del arranque ni de las rutas de la aplicación.

### S-02 · Alto · JWT de multimedia registrado en claro en los logs HTTP — **Corregido**

- **Evidencia:** el panel abre imágenes/archivos con `/api/messages/:id/media?token=<JWT>` (`public/js/app.js`). `app.js` configuraba `pino-http` con `redact` solo para cabeceras (`authorization`, `cookie`, `x-webhook-token`), pero el serializador por defecto registra `req.url` completo, incluyendo `?token=`.
- **Impacto:** cualquiera con acceso a los logs de Vercel (o a la bitácora) podía extraer un JWT válido de 8 h y suplantar al administrador.
- **Corrección aplicada:**
  - Nuevo `backend/src/utils/logRedact.js` con `redactUrl`, `redactQuery` y `serializeRequest`; reemplaza el valor de parámetros sensibles (`token`, `access_token`, `refresh_token`, `api_key`, `apikey`, `key`, `secret`, `password`, `auth`, `authorization`) por `[Redacted]` y no incluye cabeceras en el objeto registrado.
  - `backend/src/app.js` usa `serializers: { req: serializeRequest }` en `pino-http`.
  - `backend/src/utils/logger.js` añade `redact` para campos sensibles comunes (incluida `err.config.headers.authorization`, típica de errores de Axios).
- **Verificación:** `security.check.js` prueba URLs con token, mayúsculas, URL-encoded, hash, query sin secretos y el serializador completo.

### S-03 · Medio · El 404 devolvía la URL original con query string — **Corregido**

- **Evidencia:** `backend/src/middleware/errorHandler.js` → `notFoundHandler` respondía `Ruta no encontrada: ${req.method} ${req.originalUrl}`. Una URL inexistente con `?token=` devolvía el token en el cuerpo de la respuesta (y podía quedar registrada por proxies/intermediarios).
- **Corrección aplicada:** ahora usa `req.path` (sin query). Se mantiene el código 404 y el formato del mensaje.
- **Verificación:** `security.check.js` simula una petición `?token=...` y comprueba que la respuesta no contiene el token.

### S-04 · Medio · CORS con origen comodín por defecto — **Pendiente (configuración)**

- **Evidencia:** `app.js` usa `cors(env.CORS_ORIGIN ? { origin: [...] } : undefined)`. Sin `CORS_ORIGIN`, la librería `cors` responde `Access-Control-Allow-Origin: *`. En las variables legibles relevadas de producción no figura `CORS_ORIGIN`. Las rutas siguen exigiendo JWT; el riesgo es que cualquier sitio web pueda invocar la API desde el navegador si obtuviera un token (el token está en `localStorage` del dominio del panel y no viaja automáticamente entre orígenes).
- **Recomendación:** definir `CORS_ORIGIN` en Vercel con el dominio del panel y el origen de la extensión (si aplica) y redeployar. Requiere autorización para tocar variables de entorno. También puede endurecerse el valor por defecto en código en una iteración futura, coordinándolo con la extensión.

### S-05 · Medio · Cuenta ADMIN secundaria activa de prueba — **Pendiente (autorización)**

- **Evidencia:** además de la cuenta administradora principal, existe una cuenta `ADMIN` activa con id=10 y correo de dominio local de pruebas, cuya contraseña no se conoce. No se usa en la operación actual.
- **Impacto:** superficie de ataque innecesaria (acceso total al panel y a los datos si se descubriera la contraseña).
- **Recomendación:** desactivar (`active=false`) o eliminar la cuenta desde Supabase, previa confirmación del usuario. No se tocó la base.

### S-06 · Medio · JWT en `localStorage` y en URLs de multimedia — **Pendiente / decisión de producto**

- **Evidencia:** el panel guarda el JWT en `localStorage` (`wa_admin_token`) durante 8 h; el backend no mantiene lista de revocación (`sessions` está reservada). Los enlaces de multimedia llevan el token en la query (`?token=`), por lo que puede quedar en historial del navegador y en cabecera `Referer` hacia el mismo origen.
- **Mitigaciones actuales:** escape sistemático con `esc()` antes de `innerHTML`; `mdLite` escapa antes de aplicar markdown; `setProductImagePreview` escapa `src`; logs ya redactados.
- **Alternativas a evaluar (sin servicio externo):**
  1. Descargar media con `fetch` + cabecera `Authorization` y mostrarla con `Blob URL` (elimina el token de la URL; coste: cambio moderado en frontend, sin costo monetario).
  2. Enlaces firmados de corta duración generados por el backend (HMAC con secreto existente; cambia el endpoint de media).
  3. Revocación de sesiones usando la tabla `sessions` (requiere migración y decisión sobre UX de cierre de sesión).
  - Las tres son gratuitas; requieren autorización por cambiar flujos del panel/API.

### S-07 · Bajo/Medio · Permisos amplios en la extensión de Chrome — **Pendiente**

- **Evidencia:** `chrome-extension/manifest.json` incluye `https://*/*` en `optional_host_permissions`, además de localhost y el dominio de producción.
- **Impacto:** si el usuario concede ese permiso opcional, la extensión podría llamar a cualquier host HTTPS. El `background.js` restringe las peticiones HTTP a localhost cuando la URL es local y valida el origen del mensaje, pero el permiso es más amplio de lo necesario.
- **Recomendación:** limitar los permisos opcionales al dominio de producción y a localhost (o dominios explícitos de staging), y publicar en la Chrome Web Store solo tras revisión. Requiere autorización para tocar la extensión y recargarla en los navegadores de los usuarios.

### S-08 · Informativo · Controles de seguridad que ya están bien resueltos

- `JWT_SECRET` obligatorio en producción (falla cerrado si falta).
- Webhook y cron fallan cerrado (503) si falta su secreto; comparación de secretos centralizada en middlewares.
- Contraseñas con hash bcrypt; login sin revelar si el correo existe (devuelve `Credenciales invalidas`).
- RLS activado sin políticas en todas las tablas: la API pública de Supabase con `anon key` no puede leer ni escribir; solo el backend con el rol `postgres` accede.
- Helmet, rate limit global de 120 req/min en `/api`, límite de cuerpo JSON de 4 MB, `trust proxy` correcto para Vercel.
- Datos dinámicos del panel escapados antes de `innerHTML`; archivos «Ver una vez» excluidos en parser, servicio de media y pruebas.

---

## 3. Fiabilidad y concurrencia

### R-01 · Alto · El worker quemaba cupos y semáforo con WhatsApp desconectado — **Corregido**

- **Evidencia:** en `message.worker.js` el orden era: límites (`checkSendLimits`, que incrementa contadores) → concurrencia (`acquireConcurrencySlot`) → `checkConnection()`. Con WhatsApp desconectado, cada tick (cada minuto) incrementaba minuto/hora/día y tomaba/liberaba el semáforo antes de abandonar. En producción se observó `DISCONNECTED` + `pause_queue=true`; si la cola se reanudaba sin reconectar, los cupos se agotaban sin enviar nada.
- **Corrección aplicada:** ahora se verifica `checkConnection()` antes de tocar límites o concurrencia. Si no está `CONNECTED`, el mensaje queda `PENDING` sin consumir cupos ni semáforo.
- **Compatibilidad:** la prueba existente que esperaba `slotAcquire=1 / slotRelease=1` con WhatsApp desconectado se actualizó a la nueva expectativa (`0/0`), y se añadió una prueba con dos ticks consecutivos verificando que no se incrementa ningún contador.
- **Pendiente relacionado (R-07):** `checkConnection()` se ejecuta por cada mensaje candidato; sigue siendo 1 llamada externa por tick cuando está desconectado o pausado por límite (el lote se corta en el primer `skipped`). Se puede cachear el estado unos segundos si se desea.

### R-02 · Alto · `markProcessing` no verificaba el estado del mensaje — **Corregido**

- **Evidencia:** `messageQueue.model.js` ejecutaba `UPDATE message_queue SET status='PROCESSING' WHERE id=$1` y el worker continuaba enviando aunque la fila ya no estuviera `PENDING` (p. ej. reclamada por otra ejecución tras expirar el candado, cancelada o pausada entre el `SELECT` y el `UPDATE`). El candado de `worker_locks` reduce la probabilidad, pero su TTL puede expirar si un tick se alarga.
- **Impacto:** riesgo de envío duplicado del mismo mensaje.
- **Corrección aplicada:**
  - `markProcessing(id)` ahora ejecuta `UPDATE ... SET status='PROCESSING', updated_at=NOW() WHERE id=$1 AND status='PENDING' RETURNING id` y devuelve `true` si reclamó la fila (`rowCount > 0`).
  - El worker solo envía si el resultado no es `false`; si otro proceso la reclamó, registra el evento y devuelve `skipped` (corta el lote sin bucle caliente; el cupo de concurrencia se libera en el `finally`).
  - Compatibilidad: si un doble de pruebas antiguo devuelve `undefined`, el worker lo interpreta como reclamado; el modelo real siempre devuelve booleano.
- **Verificación:** caso SQL en `sql.check.js` (SQL y `rowCount` 1/0) y caso de worker con `claimDenied` en `worker.check.js`.

### R-03 · Medio · Consumo parcial de cupos cuando un límite posterior rechazaba — **Corregido**

- **Evidencia:** `rateLimiter.service.checkSendLimits()` incrementaba minuto, luego hora, luego día. Si el minuto pasaba pero la hora o el día rechazaban, el incremento del minuto (y de la hora) quedaba consumido igualmente. Además, el incremento rechazado dejaba el contador por encima del límite.
- **Corrección aplicada:**
  - Nuevo `rateCounterModel.decrement(counterKey)` (`GREATEST(hits - 1, 0)`), exportado y cubierto por `sql.check.js`.
  - `checkSendLimits()` reserva cada cupo; si un contador supera su límite lo deshace en el acto y devuelve los cupos reservados en los límites anteriores. La firma y el resultado (`{ allowed, reason }`) no cambian.
  - Concurrencia: el `UPDATE hits = GREATEST(hits-1,0)` es atómico; una reserva rechazada se descuenta y las reservas válidas de otros procesos se conservan.
- **Verificación:** nuevas pruebas en `worker.check.js`: rechazo por hora devuelve minuto/hora/día a su valor previo; rechazo por minuto solo descuenta el incremento rechazado y no toca la hora.

### R-04 · Medio · Posible duplicado si el envío tarda más que el TTL del candado o que `requeueStale` — **Pendiente (decisión/diseño)**

- **Evidencia:** el candado del worker se adquiere con TTL `ceil((budgetMs || 30000)/1000) + 15` segundos. Si un tick supera ese tiempo (p. ej. Evolution API lenta con `MAX_CONCURRENT_SENDS` alto), otra ejecución podría entrar mientras la primera sigue enviando. `requeueStale(5)` devuelve a `PENDING` los `PROCESSING` con más de 5 minutos; si un envío sigue en curso o se cortó justo después de que Evolution aceptó el mensaje, un reintento podría duplicarlo. Evolution API no recibe una clave de idempotencia en el envío actual.
- **Mitigación existente:** si el envío tuvo éxito y falla el registro, se hace `markSent` best-effort antes de devolver el mensaje a la cola; el flujo evita explícitamente devolver a `PENDING` tras un envío exitoso.
- **Plan:** (a) ampliar el TTL del candado con margen respecto al presupuesto real; (b) revisar que `requeueStale` sea mayor que el timeout máximo de una llamada a Evolution; (c) evaluar clave de idempotencia/registro previo (`PROCESSING` con `external_message_id` o `send_attempt_id`) si Evolution lo permite; (d) prueba de carga controlada. No requiere servicios nuevos.

### R-05 · Medio · Los envíos fallidos consumen cupo — **Observación / decisión de producto**

- **Evidencia:** `checkSendLimits()` reserva cupo antes de enviar; si `sendTextMessage` falla (número inválido, error de red), el cupo del minuto/hora/día no se devuelve.
- **Análisis:** es una política conservadora anti-ban (el intento de contacto ocurrió). No es un bug funcional, pero puede reducir el rendimiento real de la cola ante muchos números inválidos.
- **Alternativa:** liberar cupos solo en fallos definitivos de validación (no en timeouts/errores de red) o contabilizar cupos por envío exitoso con un contador separado. Requiere decisión del usuario; no se modificó el comportamiento.

### R-06 · Medio · Arranque del administrador depende de variables de entorno — **Observación / runbook**

- **Evidencia:** `auth.service.ensureAdminUser()` solo crea el administrador si `ADMIN_EMAIL` y `ADMIN_PASSWORD` están definidos; en producción no hay valores por defecto (por seguridad). Hoy existe la cuenta administradora principal, por lo que el login funciona.
- **Riesgo:** si se recrea la base o se eliminan los usuarios, no habrá forma de entrar al panel sin configurar/actualizar `ADMIN_EMAIL` y `ADMIN_PASSWORD` en Vercel y redeployar. Además, cambiar la contraseña de la variable no actualiza el hash existente (solo aplica al crear).
- **Recomendación:** documentar el procedimiento de recuperación (ya figura parcialmente en el README) o añadir un script administrativo local de reseteo que lea credenciales del entorno. Requiere autorización si se automatiza en producción.

### R-07 · Bajo · `checkConnection` sin caché — **Pendiente (optimización)**

- Cada mensaje candidato hace una llamada HTTP a Evolution para comprobar conexión. Con la cola activa se llama una vez por mensaje enviado (el worker es secuencial en la práctica por el intervalo y el lote). Se puede cachear el estado 5–10 s para reducir latencia y llamadas. No se cambió para no arriesgar decisiones de envío con estado obsoleto.

### R-08 · Bajo · Dependencia del trigger `updated_at` en `message_queue` — **Verificar en producción**

- `requeueStale` usa `updated_at < NOW() - interval`. El esquema define el trigger `trg_queue_updated`; si en producción faltara (por una migración manual incompleta), los mensajes atascados podrían no detectarse con la antigüedad correcta. Verificar el trigger en Supabase (consulta de solo lectura).

### R-09 · Informativo · Estado operativo de producción — **Pendiente (acción manual del usuario)**

- WhatsApp en producción está `DISCONNECTED` y `pause_queue=true`. La automatización está `ACTIVE` pero el worker no envía mientras `pause_queue` sea `true`. Para operar: reconectar WhatsApp desde el panel (QR/pairing) y reanudar la cola. No se modificó la configuración de producción.

---

## 4. Rendimiento y escalabilidad

### P-01 · Medio · Audiencia de campañas cargada en memoria y progreso N+1 — **Pendiente**

- **Evidencia:** `campaign.controller.js` → `resolveAudience()` llama a `customerModel.list({ limit: 1000 })` y filtra en memoria; el tope por campaña es `MAX_RECIPIENTS = 500`; encola cliente por cliente. `campaignModel.list()` en la ruta de listado hace `Promise.all` con una consulta `progress` por campaña.
- **Impacto:** con más de 1000 clientes la audiencia queda incompleta silenciosamente; el listado de campañas degrada con muchas campañas (N+1).
- **Plan:** filtrar en SQL (estado, interés, consentimiento), paginar/encolar por lotes, y calcular el progreso de todas las campañas en una sola consulta agregada sobre `message_queue` agrupada por `campaign_id`/`scheduled_message_id`. Gratis; requiere cambio de código y pruebas.

### P-02 · Medio · Contactos y audiencia limitados a los primeros 200 en el panel — **Pendiente**

- **Evidencia:** `public/js/app.js` carga `/api/customers?limit=200`; `pro.js` filtra búsqueda/contactos y la selección de audiencia de campaña solo sobre ese arreglo en memoria. El backend soporta `limit`/`offset` y búsqueda, pero el panel no los usa en esas vistas.
- **Impacto:** con más de 200 clientes no se pueden filtrar ni seleccionar para campañas los que queden fuera de la primera página. Es un límite funcional silencioso.
- **Plan:** conectar el buscador de contactos y el selector de audiencia a `/api/customers?search=...&limit&offset` con paginación; mostrar contador total. No requiere dependencias nuevas.

### P-03 · Medio · Importación de productos fila por fila — **Pendiente**

- **Evidencia:** `app.js` importa CSV/XLSX haciendo una petición `POST /api/products` por fila con pausa de 600 ms; el archivo se procesa en el navegador.
- **Impacto:** 230 productos tardan más de 2 minutos; cierres de pestaña/red dejan importación parcial sin resumen transaccional.
- **Plan:** crear un endpoint de importación por lotes con validación y reporte de errores por fila (o transacción por lotes) y barra de progreso en el panel. Hoy no existe una ruta batch: el panel hace un `POST /api/products` por producto. Sin servicios nuevos.

### P-04 · Bajo/Medio · Vista previa del chat con subconsulta correlacionada — **Pendiente**

- **Evidencia:** `conversationModel.listForChat` usa una subconsulta por conversación para obtener el último mensaje; con miles de conversaciones/mensajes puede encarecerse.
- **Plan:** índice compuesto en `messages(conversation_id, id DESC)` si no existe y reescribir con `LATERAL JOIN` o mantener una columna desnormalizada `last_message_preview` actualizada al registrar mensajes. Cambio de esquema requiere autorización/migración.

### P-05 · Bajo · KPIs del dashboard con conteos completos — **Pendiente**

- `GET /api/dashboard/stats` ejecuta varios `COUNT(*)`/`COUNT(DISTINCT)` sobre `messages` y `message_queue` en cada carga (cada 60 s con pestaña visible). Con el volumen actual (0 mensajes) es instantáneo; a gran escala conviene revisar índices (`messages(direction)`, `messages(created_at)`, `messages(conversation_id)`) o cachear la respuesta unos segundos. Sin costo externo; Supabase ya incluye PostgreSQL.

### P-06 · Bajo · Búsqueda de productos con `ILIKE` en dos columnas — **Pendiente**

- `productModel.search` busca solo en `name` y `description` con `ILIKE`; no usa trigramas ni cubre `code`/categoría. Con 230 productos es suficiente; a mayor catálogo evaluar índice `pg_trgm` (extensión incluida en Supabase) y ampliar campos de búsqueda según necesidad del negocio.

---

## 5. Experiencia de usuario y frontend

### U-01 · Alto · El 401 del login se mostraba como «Sesión expirada» y ejecutaba logout — **Corregido**

- **Evidencia:** `apiFetch` en `public/js/app.js` trataba todo HTTP 401 como sesión expirada: llamaba a `logout()` y lanzaba `"Sesion expirada, vuelve a iniciar sesion"`. Al enviar credenciales incorrectas en el login, el backend responde 401 `{ error: "Credenciales invalidas" }`, pero el formulario mostraba el mensaje de sesión expirada y limpiaba la sesión.
- **Corrección aplicada:** se detecta si el path es `/api/auth/login` (comparando sin query). Si es así, el 401 no dispara `logout()` ni el mensaje genérico; cae al manejo normal `!res.ok` y lanza `body.error` («Credenciales invalidas»). Para cualquier otra ruta, el 401 sigue cerrando sesión como antes.
- **Verificación:** comprobación estática en `security.check.js` (orden y condición); no se ejecutó E2E de navegador por falta de servidor/dependencias locales. La lógica es directa y el backend ya devolvía el mensaje correcto.

### U-02 · Bajo · Hora UTC en la lista del chat — **Corregido**

- **Evidencia:** `loadChatList()` calculaba `hora` con `String(c.last_message_at).slice(11, 16)`, que extrae la hora UTC de la cadena ISO (p. ej. `09:30` se mostraba como `14:30` en `America/Lima`).
- **Corrección aplicada:** nueva función `fmtTime(value)` que formatea la fecha en hora local con `toLocaleTimeString('es-PE', { hour: '2-digit', minute: '2-digit', hour12: false })` y fallback al recorte si la fecha es inválida. `loadChatList` la usa para la hora de la vista previa.
- **Verificación:** check estático en `security.check.js` (presencia de `fmtTime`, uso en `loadChatList` y ausencia del recorte UTC). El resto de fechas ya usaba `fmtDate` con `toLocaleString`.

### U-03 · Medio · Filtros de contactos/campañas solo sobre 200 clientes — **Pendiente** (ver P-02)

### U-04 · Medio · `apiFetch` sin timeout — **Pendiente**

- **Evidencia:** `fetch` no tiene `AbortController`/timeout; si el backend o la red se cuelgan, los botones quedan en estado de carga y los mensajes de error no aparecen.
- **Plan:** timeout configurable (p. ej. 20 s para operaciones normales, mayor para importaciones/IA), mensaje claro de «tiempo de espera agotado» y reintento manual. Solo frontend, sin costo.

### U-05 · Bajo · Mensaje genérico ante HTTP 429 — **Pendiente**

- El limitador global de 120 req/min devuelve 429; `apiFetch` intenta leer `body.error` (el limitador responde texto por defecto), por lo que muestra `Error 429`. Plan: personalizar `handler` del limitador para responder JSON `{ error: 'Demasiadas solicitudes, espera unos segundos' }` y mostrar el mensaje en el panel.

### U-06 · Bajo · "Cargando..." prolongado en importación de productos — **Pendiente** (relacionado con P-03)

### U-07 · Bajo · Polling del health cada 10 s — **Observación**

- `setInterval(fetchHealth, 10000)` sigue activo mientras hay token, aunque la pestaña esté oculta; chat (5 s) y dashboard (60 s) sí verifican visibilidad. Impacto menor; puede pausarse con `document.hidden` para ahorrar peticiones.

---

## 6. Mantenibilidad, documentación y pruebas

### M-01 · Medio · README desactualizado — **Corregido**

- **Evidencia:** indicaba «129 comprobaciones» cuando había 189 (hoy 204); la tabla de API omitía endpoints de dashboard/stats, productos, campañas, reglas, seguimientos, plantillas, asistente, media, sugerencias/resumen e instancia/webhook; no mencionaba `docs/`.
- **Corrección aplicada:** README actualizado con el conteo real (204), tabla de API ampliada, notas de seguridad (redacción de logs, `diag-check.js` sin credenciales, enlaces a `docs/`) y estructura con carpeta `docs/`.

### M-02 · Medio · Copias duplicadas y sobrantes en el repositorio — **Pendiente (autorización)**

- `backend/backend/src/models/message.model.js`, `backend/backend/src/services/ai.service.js`, `backend/backend/src/services/messageIntake.service.js`: copias antiguas fuera de la ruta real; riesgo de editar el archivo equivocado.
- `public/index.html.bak`: respaldo antiguo de 31 KB servido como archivo estático (accesible públicamente en `/index.html.bak`), sin uso funcional.
- `backend/src/services/arreglo-ia (2).zip`: ZIP sobrante dentro de `services/`.
- `fix-nombres.sql`: script suelto en la raíz; revisar si sigue vigente.
- **Acción propuesta:** eliminarlos en un commit dedicado tras confirmación del usuario (no se eliminó nada en esta iteración para respetar “no eliminar funcionalidades/datos” sin autorización). Eliminar `index.html.bak` también evita exponer una copia antigua del panel.

### M-03 · Medio · Pruebas Jest no ejecutables / sin CI — **Pendiente**

- **Evidencia:** `node_modules` no existe en el repositorio; `npm test` falla al no encontrar Jest. Existen 10 archivos de prueba en `backend/tests/` y configuración Jest en `package.json`. `npm run check` sí funciona sin dependencias (204/204).
- **Plan:** ejecutar `npm install` en un entorno de desarrollo/CI (solo devDependencies; no cambia producción), corregir/ajustar pruebas si alguna quedó desfasada y añadir un workflow de GitHub Actions que corra `npm run check` y `npm test` (GitHub Actions es gratuito para repositorios públicos y tiene minutos gratuitos en privados; verificar plan vigente). No requiere servicios de pago.

### M-04 · Bajo · Sin pruebas E2E del panel ni de la extensión — **Pendiente**

- Las pruebas actuales son de backend (checks + Jest) y estáticas para el frontend. Plan: pruebas de humo del panel con Playwright o jsdom (dependencias de desarrollo, sin costo), más una lista de verificación manual para QR/conexión, chat y Nova. La extensión de Chrome requiere prueba manual en `web.whatsapp.com` porque depende del DOM de WhatsApp Web.

### M-05 · Bajo · Dispersión de scripts SQL — **Pendiente**

- El esquema base está en `database/schema.sql`; los módulos (`pro-suite.sql`, `sales-suite.sql`, `templates.sql`, `media-storage.sql`, `assistant-uploads.sql`) están en `backend/src/database/`; hay un `fix-nombres.sql` en la raíz. Documentar el orden de ejecución de todos los scripts en el README o unificar la carpeta en una limpieza futura (sin romper rutas existentes).

### M-06 · Informativo · Documentación de entregables — **Corregido/Añadido**

- Se creó `docs/` con los cuatro entregables: investigación, diagnóstico, plan de optimización y cambios implementados.

---

## 7. Matriz de priorización

| Prioridad | Hallazgos | Motivo |
|---|---|---|
| **P0 – Inmediato (seguridad/operación)** | Rotación de contraseña de BD (S-01), desactivar admin secundaria (S-05), reconectar WhatsApp y reanudar cola si se quiere operar (R-09), fijar `CORS_ORIGIN` (S-04) | Riesgo directo de acceso no autorizado o servicio detenido. |
| **P1 – Corto plazo** | Sesiones/token en URLs (S-06), idempotencia/TTL de candado (R-04), contactos/campañas sobre 200 (P-02/U-03), timeout de `apiFetch` (U-04), limpieza de duplicados (M-02), habilitar Jest/CI (M-03) | Afectan seguridad, fiabilidad o funcionalidad percibida al crecer. |
| **P2 – Mediano plazo** | Audiencia SQL y progreso agregado (P-01), importación por lotes (P-03), caché de conexión (R-07), 429 JSON (U-05), búsqueda de productos (P-06), permisos de extensión (S-07), vista previa del chat (P-04) | Escalabilidad y calidad; sin urgencia con el volumen actual. |
| **P3 – Largo plazo** | KPIs materializados (P-05), revocación de sesiones, E2E completos (M-04), unificación SQL (M-05), evaluación de proveedores de pago o API oficial de WhatsApp | Optimización continua y decisiones de producto/costo. |

---

## 8. Lo que NO se cambió (y por qué)

- **Credenciales y variables de entorno:** no se rotaron contraseñas ni secretos ni se tocó Vercel/Supabase/Railway (requiere autorización y ventana de mantenimiento).
- **Reglas heredadas:** el comportamiento de «Ver una vez», el embudo automático `NUEVO → NEGOCIANDO → CERRADO` sin retrocesos, el catálogo con botón `ACTIVO/PAUSADO` y acciones `Editar`/`Eliminar`, y el diseño/claridad tipo Fluent no se modificaron.
- **Funcionalidades y datos:** no se eliminó ningún módulo, endpoint, tabla, archivo de datos ni cuenta; no se ejecutó `npm run smoke` (que crea datos) ni scripts que escriban en la base.
- **Dependencias:** no se agregaron librerías ni servicios nuevos; `package.json` y `package-lock.json` quedaron intactos.
- **Diseño del panel:** los cambios de frontend fueron mínimos y localizados (función `apiFetch` y formato de hora), sin rediseño visual.
