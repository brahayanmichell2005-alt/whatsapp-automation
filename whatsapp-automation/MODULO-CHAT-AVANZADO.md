# Módulo avanzado: Chat en vivo con IA multimodal

Documentación del módulo de panel de control con chat en vivo, asistente de
IA multimodal y gestión de operadores. Implementado **sobre** la
infraestructura existente (Evolution API + Supabase + Vercel + Gemini), sin
sustituir servicios funcionales.

## 1. Arquitectura

| Componente | Tecnología | Ubicación |
|---|---|---|
| Frontend del panel | Vanilla JS (sin build) | `public/` |
| Backend y API | Express en Vercel Functions (60s) | `backend/src/` |
| Mensajería | Evolution API v2 (Railway) | `backend/src/services/evolution.service.js` |
| Tiempo real | Polling incremental (`since_id`, 5s) — Vercel serverless no soporta WebSockets | `public/js/app.js` |
| Multimedia | Descifrado propio AES-256-CBC (HKDF) de URLs del CDN de WhatsApp | `backend/src/services/media.service.js` |
| IA y transcripción | Gemini (texto, audio, imagen, sticker) | `backend/src/services/ai.service.js` |
| Base de datos | Supabase Postgres | `backend/src/config/database.js` |
| Cola asíncrona | `message_queue` + worker por cron (Supabase pg_cron → `/api/cron/tick`) | `backend/src/workers/message.worker.js` |
| Auditoría | Tabla `automation_logs` | `backend/src/models/automationLog.model.js` |

La recepción de mensajes nunca se bloquea: el webhook registra el mensaje y
responde; la IA, la transcripción y el envío corren en cola/worker.

## 2. Instalación y configuración

1. **Migración de multimedia** (ya aplicada): columnas de multimedia en `messages`:
   ```sql
   ALTER TABLE messages ADD COLUMN IF NOT EXISTS media_url TEXT;
   ALTER TABLE messages ADD COLUMN IF NOT EXISTS media_key TEXT;
   ALTER TABLE messages ADD COLUMN IF NOT EXISTS media_mime TEXT;
   ALTER TABLE messages ADD COLUMN IF NOT EXISTS media_kind TEXT;
   ```
2. **Migración de sesión de WhatsApp**: ejecutar `database/whatsapp-session.sql`
   (aditiva e idempotente; también está incluida en `database/schema.sql`).
   Crea `whatsapp_sessions` (con el índice único parcial
   `uq_whatsapp_sessions_active`: solo una `CONNECTED` a la vez) y añade
   `conversations.session_id` y `conversations.pinned`. **No borra datos ni
   conversaciones**: las existentes quedan con `session_id = NULL` como
   historial permanente. Se puede ejecutar varias veces sin error.
2b. **Migración de sincronización de chats**: ejecutar `database/chat-sync.sql`
   (aditiva e idempotente; también está incluida en `database/schema.sql`).
   Añade a `whatsapp_sessions` las columnas `sync_status`, `sync_error`,
   `initial_sync_at`, `last_sync_at`, `sync_started_at`, `sync_finished_at`,
   `sync_cursor` (JSONB), `sync_total_chats`, `sync_done_chats`; a `customers`
   `avatar_url`; y el índice `idx_messages_conversation_created` para paginar
   el historial. No borra datos.
3. **Variables de entorno (Vercel, producción)**: `DATABASE_URL`,
   `JWT_SECRET`, `GEMINI_API_KEY`, `EVOLUTION_API_URL`, `EVOLUTION_API_KEY`,
   `EVOLUTION_INSTANCE`, `TIMEZONE=America/Lima`, `START_TIME=00:00`,
   `END_TIME=23:59`, `WEBHOOK_TOKEN`, `CRON_SECRET`.
4. **Deploy**: `vercel deploy --prod` desde la raíz del proyecto.
5. **Webhook**: apuntar Evolution (`MESSAGES_UPSERT`,
   `CONNECTION_UPDATE`, `QRCODE_UPDATED`) a `POST /api/webhooks/whatsapp`
   con el token compartido. `connection.update` (estado + identidad de la
   cuenta) sincroniza la sesión activa.

## 3. Funcionalidades

### Chat en vivo (pestaña "Chat en vivo")
- **3 columnas**: lista de conversaciones | chat | panel del asistente.
- **Lista**: avatar (foto de perfil de WhatsApp si el proveedor la dio, con
  iniciales como respaldo), nombre, teléfono, vista previa del último mensaje
  (texto o etiqueta según el tipo: 🖼️ Imagen, 🎬 Video, 🎙️ Audio,
  📄 Documento, 🔧 Sticker, 📍 Ubicación, 👤 Contacto, 📊 Encuesta,
  📅 Evento, 📞 Llamada, 🔒 Ver una vez), hora, no leídos (insignia),
  ancladas (📌), modo de atención del cliente (🙋 humano / ✔️ cerrada) y
  **buscador en el servidor** (nombre, teléfono, JID o contenido de mensajes
  de toda la sesión, con debounce de 300 ms) — nunca queda «Sin mensajes» si
  el último mensaje es multimedia.
- **Chat**: burbujas diferenciadas, marcas de tiempo, borrado por mensaje,
  **multimedia inline**: imágenes, stickers (carga diferida), videos, notas de
  voz (reproductor) y documentos, todo servido por
  `GET /api/messages/:id/media` (bytes guardados en BD → descifrado del CDN →
  último recurso `getBase64FromMediaMessage` de Evolution con la sesión viva).
- **Historial paginado**: al abrir un chat se cargan los últimos 60 mensajes
  (`paged=1&limit=60`) y, si hay más, aparece **Cargar mensajes anteriores**,
  que pide la página inmediatamente anterior (`before_ts` + `before_id`) sin
  perder la posición de lectura. El resto del historial sigue disponible en la
  pestaña *Conversaciones*.
- **Barra de escritura**: el operador envía como él (cancela la respuesta
  pendiente de la IA para evitar contradicciones).
- **Panel del asistente**: resumen de la conversación por IA y contexto.
- **Notificaciones**: insignia de no leídos en la pestaña, contador en el
  título de la página (`(N) WhatsApp Pro - Automation Suite`), estado de
  conexión de WhatsApp (`#chat-conn`), cuenta vinculada (`#chat-account`,
  teléfono/nombre de perfil) y píldora de sincronización (`#chat-sync`) en la
  barra del chat. Los mensajes **entrantes** (no los ecos de envíos propios)
  de conversaciones no abiertas suman no leídos; si la pestaña no está visible
  se usa la Notification API (si hay permiso) y, en su defecto, un toast del
  panel; el silencio por chat (`wa_chat_muted`) se respeta.
- **Tiempos reales**: actualización incremental cada 5s solo con mensajes
  nuevos (`since_id`) mientras haya una sesión de WhatsApp conectada; dedup
  por `id` de mensaje; la lista se refresca cada 2 ticks (10 s). Sin sesión
  conectada no se consulta lista, mensajes ni ticks: se muestra el estado
  vacío con el instructivo del QR. Si el backend responde 409 (conversación de
  una sesión cerrada) el panel apaga el chat en vivo y reconcilia el estado.
- **Como WhatsApp Web al vincular/desvincular**: ver sección
  *Sesión de WhatsApp (vincular / desvincular)* y *Sincronización con
  WhatsApp real*.

### Sesión de WhatsApp (vincular / desvincular)

Cada vinculación por QR es una **sesión** propia (`whatsapp_sessions`):

| Concepto | Dónde vive | Al desconectar |
|---|---|---|
| Sesión de WhatsApp | `whatsapp_sessions` (`CONNECTED`/`DISCONNECTED`) | Se marca `DISCONNECTED` con `disconnected_at`; deja de haber sesión activa |
| Credenciales / caché temporal del proveedor | Instancia de Evolution API (Baileys) | Se ejecuta `logout` **y** `delete` de la instancia: se cierran credenciales, chats/contactos en caché y configuración |
| Historial permanente | `conversations` + `messages` (con `session_id`) | **No se borra**. Las conversaciones de sesiones cerradas siguen en la pestaña *Conversaciones* y en el CRM, pero no reaparecen en la bandeja en vivo |
| Datos persistentes del cliente | `customers` (notas, embudo, `ai_paused`, etc.) | **No se borra** |

- **Conectar**: `GET /api/instance/qrcode` muestra el QR; al escanear,
  `GET /api/instance/status` (y el webhook `connection.update`) llama a
  `whatsappSessionService.syncConnection({status:'CONNECTED', ownerJid, profileName})`:
  crea o enriquece la sesión `CONNECTED` con la cuenta (`phone`,
  `profile_name`, `owner_jid`, `account_key`). El panel detecta la transición
  y recarga chats y respuestas rápidas de esa cuenta.
- **Aislamiento por sesión**: las conversaciones nuevas (entrantes, envíos
  del panel, worker, asistente) se asocian a `conversations.session_id` de la
  sesión activa. `GET /api/conversations?view=chat` solo lista las de la
  sesión viva (`getLiveSession`) y devuelve `[]` sin sesión; las operaciones
  de chat sobre conversaciones de otra sesión o cerrada responden **409**
  (`Conversacion no disponible: pertenece a una sesion de WhatsApp cerrada`).
  El intake descarta mensajes sin sesión activa (`no_active_session`), el
  worker deja pendientes los envíos sin sesión y el asistente responde 503.
- **Cada vinculación es una sesión nueva** (aunque sea la misma cuenta): un
  hilo de una sesión anterior nunca se reutiliza; el mismo cliente abre una
  conversación nueva en la sesión vigente. Si llega una cuenta distinta a la
  activa, la anterior se cierra y se abre otra sesión.
- **Desconectar** (`POST /api/instance/logout`): `whatsappSessionService.disconnect()`
  ejecuta `logoutInstance()` + `deleteInstance()` en Evolution (pasos
  independientes; si uno falla se intenta el otro y se reporta en `errors`),
  cierra la sesión en BD y limpia la caché de conexión. Si ambos pasos del
  proveedor fallan responde 502 `PROVIDER_DISCONNECT_FAILED` (503 si algún
  error es 503); si falla la BD, 503 `SESSION_CLOSE_FAILED`. La sesión local
  queda cerrada igualmente salvo el fallo de BD.
- **Frontend**: `updateWhatsappBadge()` acepta cadena u objeto
  `{status, account, connected, session_active, session_id, preserveChat}`;
  mantiene `#status-whatsapp` con la etiqueta exacta `CONECTADO` (la lee
  `pro.js`) y muestra la cuenta en `#wa-phone-note` y `#chat-account`. Al
  desconectar (o cambiar de `session_id`) `resetChatForDisconnected()` limpia
  el estado y el DOM del chat (lista, mensajes, cabecera, asistente, CRM del
  panel, búsqueda), deshabilita el compositor, detiene el polling y vuelve al
  mensaje de QR; `funnelCache`, clientes e historial no se tocan. Un fallo de
  red/health usa `preserveChat: true` para no borrar el chat por un corte
  pasajero. `GET /api/dashboard/health` expone `whatsapp_session_active`,
  `whatsapp_session_id` y `whatsapp_account`.
- **Borrado permanente**: solo como acción independiente y con confirmación
  de administrador; desvincular nunca borra historial ni CRM.

### Sincronización con WhatsApp real (historial y reconciliación)

**Por qué existe.** Evolution API solo envía por webhook los mensajes que
llegan *después* de conectar. Los chats, contactos y mensajes anteriores (y
los que se perdieron mientras la función serverless estaba apagada) siguen en
la base de Evolution/Baileys y se leen con `/chat/findChats`,
`/chat/findContacts` y `/chat/findMessages`. `backend/src/services/chatSync.service.js`
los importa al CRM de forma **incremental, idempotente y acotada por
presupuesto**.

- **Disparo automático** (sin bloquear la respuesta principal, con presupuesto
  corto): al quedar `CONNECTED` por webhook `connection.update` (6 s), en
  `GET /api/instance/status` (6 s), en `GET /api/instance/qrcode` si ya está
  conectado (6 s) y en `GET /api/dashboard/health` (4 s, que devuelve
  `whatsapp_sync`). La sincronización incremental de respaldo corre como
  mucho cada ~60 s (`SYNC_INTERVAL_MS`); los webhooks siguen siendo la vía en
  tiempo real.
- **Disparo manual**: `POST /api/instance/sync` (autenticado) fuerza un pase
  aunque el automático haya corrido hace menos de 60 s. Acepta opciones
  `{ budgetMs (3000–45000, por defecto 25000), mode ('initial'|'incremental'),
  maxChats, maxMessagesPerChat }`; responde 409 si WhatsApp no está conectado
  y `{ ok: true, sync }` con el estado resultante. Respeta el lock: si ya hay
  una sincronización en curso devuelve su estado sin lanzar otra.
- **Pase inicial** (primera vez que hay sesión conectada): lee contactos
  (nombres/fotos) y chats, ordena por última actividad, ignora grupos
  (`@g.us`), difusión (`status@broadcast`) y canales (`@newsletter`), y por
  cada chat 1:1 importa hasta 100 mensajes (80 chats por pase; configurable).
  Pide a Baileys `syncFullHistory = true` al crear instancia nueva
  (`createInstance`), para que el teléfono entregue el historial disponible.
- **Pase incremental** (~60 s o manual): revisa los chats con actividad desde
  el pase anterior (más los que quedaron en reintento), lee hasta 500
  mensajes por chat con solape de 2 s y solo inserta lo que falta
  (`dedupe` por `external_message_id`). Si un mensaje ya existía por webhook,
  no lo duplica y solo pone al día su ACK (`SENT`/`DELIVERED`/`READ`).
- **Qué guarda**: cliente (sin duplicar: `findOrCreateByPhone` /
  `findByRemoteJid`), conversación de la sesión activa
  (`findOrCreateOpenByCustomer(customerId, sessionId)`), mensajes con
  `created_at` real y `sent_at` para salientes, dirección
  (`INBOUND`/`OUTBOUND`), estado por ACK o `SENT`/`DELIVERED`, multimedia
  (`media_kind`, MIME, URL/mediaKey y bytes si se pudo descargar; hasta 10
  descargas por invocación, 16 MB por archivo; si no, `/media` lo reintenta al
  abrirlo), nombre y `avatar_url` del contacto (hasta 6 fotos y 4 perfiles
  por invocación).
- **Reglas de interpretación**: `@lid` se resuelve a su teléfono alterno
  (`remoteJidAlt`/`senderPn` entrante; nunca el `senderPn` de un `fromMe`,
  que es el número del dueño); si no hay teléfono alterno se conserva el JID
  `@lid` para poder responder. Se desenvuelven `ephemeralMessage`,
  `documentWithCaptionMessage`, `editedMessage` y `ptvMessage`. **Ver una
  vez** se registra como aviso (`VIEW_ONCE`) sin descargar ni guardar el
  archivo. Se ignoran protocolo, reacciones y eventos sin contenido visible.
  Ubicaciones, contactos, encuestas y eventos se guardan con texto legible.
- **Aislamiento y modos**: solo trabaja sobre la sesión `CONNECTED` indicada
  (nunca mezcla cuentas). El historial importado **no dispara reglas, IA ni
  respuestas automáticas**; no toca `customers.ai_paused` ni `conversations.status`.
  Los mensajes nuevos siguen el flujo normal de webhook/cola/IA.
- **Lock, cursor y reanudación**: `whatsapp_sessions.sync_status` funciona como
  lock atómico (`claimSync`, `RUNNING` con vencimiento de 90 s si la función
  muere a mitad). El avance se guarda en `sync_cursor` (JSONB) y
  `sync_total_chats`/`sync_done_chats` tras cada chat (`saveSyncProgress`). Si
  se agota el presupuesto el pase queda `PARTIAL` y la siguiente invocación
  reanuda exactamente donde quedó (no vuelve a listar chats/contactos). Al
  terminar un pase inicial completo se marca `initial_sync_at` y los pases
  pasan a incrementales. Si un chat falla 3 veces se omite (se registra en
  `sync_error` y el pase continúa). `sync_status` final: `DONE`, `PARTIAL`,
  `ERROR` o `IDLE`; todo queda en `automation_logs`
  (`chat_sync_started`, `chat_sync_done`, `chat_sync_error`).
- **Panel**: `#chat-sync` muestra `⟳ Sincronizando n/total`, `⟳ Sincronización
  parcial n/total`, `⚠ Error de sincronización` o `✓ Sincronizado`; se oculta
  al desconectar. La lista se refresca cada 10 s (cada 2 ticks de 5 s) y el
  chat abierto cada 5 s con `since_id`.

### Asistente por conversación
- Cada conversación mantiene su propio contexto (historial + memoria de
  largo plazo del cliente en `customers.ai_profile`).
- **Sugerir** (✨): la IA propone una respuesta; se muestra en una caja
  marcada *"propuesta, no enviada"* con Enviar/Descartar. Solo entra a la
  barra de escritura cuando el operador la aprueba.
- **Resumen** (📄): resumen de la conversación para el operador.

### Modos de funcionamiento
- **Global** (pestaña Estado): Activar / Pausar / Detener / Reanudar.
  > ⚠️ Si el bot "no responde", revisa que el estado global no esté en
  > `STOPPED` (el worker descarta todos los envíos). El botón *Reanudar*
  > de la pestaña Cola NO reactiva la automatización: usa *Activar* en
  > pestaña Estado.
- **Por contacto** (selector del chat `#chat-mode` y casilla del CRM):
  - La **fuente única de verdad** es `customers.ai_paused`, persistente por
    cliente: `false` = **AUTOMÁTICO** (🤖 la IA responde) y `true` = **HUMANO**
    (🙋 la IA no responde; atiende el operador). Ambos controles del panel
    escriben el mismo estado vía `PUT /api/customers/:id { ai_paused }` y se
    mantienen sincronizados; ningún temporizador, polling ni evento de la IA
    cambia el modo.
  - Al pasar a humano se cancelan las respuestas de IA pendientes de ese
    cliente (sin tocar campañas ni mensajes programados manuales) y el webhook
    registra `auto_reply_skipped: IA en pausa para este cliente (modo HUMANO)`.
  - `conversations.status` queda solo para ciclo de vida (`OPEN`, `PENDING`,
    `CLOSED`). `PUT /api/conversations/:id {status}` acepta `OPEN`/`HUMAN` como
    alias histórico del modo (actualiza `customers.ai_paused` y normaliza la
    conversación a `OPEN`), y `CLOSED`/`PENDING` para el ciclo de vida.
  - El marcador `[ASESOR]` de la IA se limpia del mensaje y solo registra la
    sugerencia `advisor_suggested`; **no** cambia el modo a humano.

### Multimodal
- **Audios**: descifrado + transcripción Gemini (es-419). El bot responde
  al contenido de forma natural; si no se entiende (`INAUDIBLE`) lo dice
  con elegancia. La transcripción queda en el mensaje como
  `[La persona envio una nota de voz que dice]: ...`.
- **Imágenes**: descifrado + visión Gemini (descripción + OCR cuando hay
  texto). Sin inventar detalles.
- **Stickers**: descifrado + descripción de la IA; se muestran como imagen
  WEBP en el panel. Se guarda `media_kind='STICKER'` (el tipo en BD es
  `OTHER` por el CHECK de la tabla).
- **Documentos**: se registran; el texto de PDFs se leerá cuando el
  mensaje traiga caption (extensible).

### Borrado
- `DELETE /api/messages/:id` borra del panel y, si el mensaje salió del
  bot, intenta el *delete for everyone* en WhatsApp (cliente listo que
  prueba las variantes del endpoint). **Nota**: la versión actual de
  Evolution API (2.3.7) no expone la ruta de borrado; en cuanto el
  servidor la incluya, funcionará sin cambios de código.

## 4. API nueva

| Método y ruta | Uso |
|---|---|
| `GET /api/instance/status` | Estado real de Evolution + sesión (`session_id`, `account`, `connected`) + `sync` (estado de sincronización) |
| `GET /api/instance/qrcode` | QR / código de vinculación; si ya está conectado devuelve la sesión sincronizada + `sync` |
| `POST /api/instance/sync` | Sincronización manual de chats/mensajes reales: `{budgetMs, mode, maxChats, maxMessagesPerChat}` → `{ok:true, sync}`; 409 si no está conectado |
| `POST /api/instance/logout` | Desvincula: logout + delete de la instancia en Evolution, cierra la sesión local y devuelve `errors`/`sessions_closed` |
| `GET /api/dashboard/health` | Salud + `whatsapp_session_active`, `whatsapp_session_id`, `whatsapp_account`, `whatsapp_sync` |
| `POST /api/messages` | Enviar del operador `{conversation_id, text}` (409 si la conversación no es de la sesión viva) |
| `GET /api/messages?conversation_id=X&since_id=Y` | Polling incremental (solo `id > Y`); sin `conversation_id` es historial permanente |
| `GET /api/messages?conversation_id=X&paged=1&limit=60` | Últimos N mensajes en orden cronológico → `{items, hasMore}` |
| `GET /api/messages?conversation_id=X&paged=1&before_ts=ISO&before_id=N` | Página anterior del historial (ambos parámetros juntos) → `{items, hasMore}` |
| `GET /api/messages/:id/media?token=…` | Archivo multimedia (BD → CDN → fallback Evolution; 410 si la URL venció, 404 si no está disponible) |
| `GET /api/messages/suggestions?conversation_id=X` | Respuesta sugerida (NO se envía) |
| `GET /api/messages/summary?conversation_id=X` | Resumen de la conversación |
| `DELETE /api/messages/:id` | Borrar del panel (+ WhatsApp si aplica) |
| `GET /api/conversations?view=chat&search=texto` | Bandeja en vivo: solo conversaciones de la sesión activa (`[]` sin sesión); búsqueda por nombre, teléfono, JID o contenido de mensajes |
| `GET /api/conversations` | Historial permanente: todas las conversaciones (sin recorte por sesión) |
| `PUT /api/conversations/:id` `{status}` | Ciclo de vida (`PENDING`/`CLOSED`); alias histórico `OPEN`/`HUMAN` → `customers.ai_paused` |
| `PUT /api/customers/:id` `{ai_paused}` | Modo de atención del contacto (`false` = automático, `true` = humano) |

## 5. Seguridad

- Todas las rutas requieren JWT (`Bearer`); la ruta de media también
  acepta `?token=` para `<img>/<audio>`. Nunca expone la BD ni el CDN.
- El contenido de mensajes/archivos se trata como dato no confiable: todo
  lo que se pinta pasa por `esc()` (anti-XSS) y las instrucciones dentro
  de un audio/imagen son solo contenido, nunca órdenes para el sistema.
- Límites: mensajes ≤ 4096 caracteres por envío del panel; rate limits
  existentes del worker para los envíos automáticos.
- Auditoría: cada acción relevante queda en `automation_logs`
  (`panel_send`, `message_deleted`, `human_takeover`, `auto_reply_skipped`…).

## 6. Criterios de aceptación (verificados)

1. ✅ Mensajes de texto aparecen en tiempo real (polling 5s, E2E).
2. ✅ Audios se transcriben (Gemini; probado con nota de voz real).
3. ✅ Imágenes se muestran (1200×1600 real) y se analizan.
4. ✅ Stickers se visualizan (WEBP real) y se describen con incertidumbre.
5. ✅ Contexto por conversación (historial + memoria en BD).
6. ✅ Sin duplicados (dedup por `external_message_id` + `since_id`).
7. ✅ Errores visibles y recuperables (poll reintenta; cola reintenta).
8. ✅ Permisos: 401 sin token en `/media` (probado).
9. ✅ Modo HUMANO (`customers.ai_paused = true`) detiene el envío automático
   (E2E: `auto_reply_skipped`) y persiste por contacto.
10. ✅ Propuestas vs. enviados: caja de sugerencia marcada; el envío real
    solo por barra o IA automática.
11. ✅ Backend + BD reales (Vercel + Supabase).
12. ✅ Esta documentación.
13. ✅ **Sesión de WhatsApp (verificado con `npm run check` →
    `backend/checks/whatsappSession.check.js` y `npm test`)**:
    1. Conectar por QR (`syncConnection CONNECTED` / QR) crea la sesión activa
       con su cuenta y la bandeja en vivo lista solo sus chats.
    2. Desconectar cierra la sesión real en Evolution (`logout` + `delete` de
       instancia) y vacía/oculta la bandeja en vivo (sin consultar la BD).
    3. No se recuperan conversaciones previas: cada vinculación abre sesión
       nueva y `findOrCreateOpenByCustomer` no reutiliza hilos de otra sesión.
    4. Recargar la página desconectado mantiene `getLiveSession() = null` y
       la bandeja vacía (health `DISCONNECTED` no resucita nada).
    5. Reiniciar el backend (recarga de módulos con la misma BD) no resucita
       sesión ni datos; `getLiveSession()` no auto-crea.
    6. Vincular otra cuenta desactiva la anterior, abre una sesión nueva y
       solo carga las conversaciones de la cuenta nueva.
    7. No se mezclan contactos/mensajes entre cuentas: operaciones sobre
       conversaciones de otra sesión responden 409 sin enviar ni escribir.
    8. La desconexión ejecuta `logout` + `delete` en el proveedor y limpia la
       caché; fallos parciales/totales y de BD tienen códigos 502/503 claros.
14. ⏳ E2E real con QR en producción: requiere un teléfono con WhatsApp y
    credenciales de administrador; el flujo está cubierto por los checks
    automatizados y por los siguientes pasos manuales.
15. ✅ **Sincronización con WhatsApp real (verificado con `npm run check` →
    `backend/checks/chatSync.check.js` y `npm test`)**:
    1. `_internals` de interpretación: JIDs (grupos/difusión/canales fuera,
       sufijo de dispositivo), timestamps (segundos/ms/string/Long), chats
       ordenados y deduplicados, teléfono alterno de `@lid` sin confundir el
       número del dueño en `fromMe`, ACK (`FAILED`…`READ`), texto/imagen/audio/
       sticker/documento/ubicación/ver una vez (sin bytes)/eventos ignorados,
       media base64 y cursor.
    2. `maybeSync` con dobles: importación inicial sin duplicar contactos
       (chat telefónico + `@lid` con el mismo teléfono → un cliente) ni
       mensajes; grupos ignorados; `ai_paused` intacto; no dispara IA/reglas;
       segunda pasada incremental no duplica y no vuelve a pedir contactos;
       mensajes ya recibidos por webhook no se duplican y actualizan su ACK.
    3. Presupuesto agotado → `PARTIAL` con cursor guardado; siguiente
       invocación reanuda solo los chats pendientes y marca `initial_sync_at`.
    4. Sesión no `CONNECTED`, lock `RUNNING` vigente o lock ocupado → no se
       consulta Evolution ni se reejecuta.
    5. Intervalo de 60 s: `maybeSync` no reejecuta; `syncNow` sí fuerza.
    6. Multimedia sin URL se descarga con `getBase64FromMediaMessage` y se
       guarda en `messages`; tras 3 fallos el chat se omite y el pase cierra.
    7. Contratos estáticos de hooks backend/frontend y migración
       (`database/chat-sync.sql`).

## 7. Pruebas manuales rápidas

```bash
# Login
curl -s -X POST https://<host>/api/auth/login -H 'Content-Type: application/json' \
  -d '{"email":"admin@botlocal.test","password":"***"}'

# Enviar como operador
curl -s -X POST https://<host>/api/messages -H "Authorization: Bearer $T" \
  -H 'Content-Type: application/json' \
  -d '{"conversation_id":8,"text":"Hola, te escribe el operador"}'

# Sugerencia / resumen / media
curl -s "https://<host>/api/messages/suggestions?conversation_id=8" -H "Authorization: Bearer $T"
curl -s "https://<host>/api/messages/summary?conversation_id=8" -H "Authorization: Bearer $T"
curl -s -o img.jpg "https://<host>/api/messages/51/media?token=$T"

# Modo humano (pausa IA para ese cliente)
curl -s -X PUT https://<host>/api/customers/12 -H "Authorization: Bearer $T" \
  -H 'Content-Type: application/json' -d '{"ai_paused":true}'
# Equivalente histórico (alias): actualiza customers.ai_paused y deja la conversacion en OPEN
curl -s -X PUT https://<host>/api/conversations/8 -H "Authorization: Bearer $T" \
  -H 'Content-Type: application/json' -d '{"status":"HUMAN"}'

# Sesion de WhatsApp: estado, bandeja en vivo, historial y desvinculacion
curl -s https://<host>/api/dashboard/health
curl -s https://<host>/api/instance/status
curl -s "https://<host>/api/conversations?view=chat&limit=50" -H "Authorization: Bearer $T"
curl -s "https://<host>/api/conversations?view=chat&search=51944644742" -H "Authorization: Bearer $T"
curl -s "https://<host>/api/conversations?limit=50" -H "Authorization: Bearer $T"
# Sincronizacion manual de chats reales (409 si WhatsApp no esta conectado)
curl -s -X POST https://<host>/api/instance/sync -H "Authorization: Bearer $T" \
  -H 'Content-Type: application/json' -d '{"budgetMs":25000}'
# Historial paginado del chat (ultimos 60 y pagina anterior)
curl -s "https://<host>/api/messages?conversation_id=8&paged=1&limit=60" -H "Authorization: Bearer $T"
curl -s "https://<host>/api/messages?conversation_id=8&paged=1&limit=60&before_ts=2026-01-01T00:00:00.000Z&before_id=123" -H "Authorization: Bearer $T"
curl -s -X POST https://<host>/api/instance/logout -H "Authorization: Bearer $T"
# Operacion de chat sobre una conversacion de una sesion cerrada -> 409
curl -s "https://<host>/api/messages?conversation_id=8" -H "Authorization: Bearer $T"
```

Prueba manual del flujo tipo WhatsApp Web:

1. Pestaña **Estado** → *Generar código QR* → escanear desde WhatsApp >
   Dispositivos vinculados. El estado pasa a **CONECTADO** y se muestra la
   cuenta; en **Chat en vivo** aparecen los chats de esa cuenta y el
   compositor queda habilitado.
2. Enviar/recibir mensajes: se actualizan solos (polling 5s) solo en la
   sesión activa.
3. *Desconectar WhatsApp*: el badge pasa a **DESVINCULADO**, el chat queda
   vacío con el instructivo del QR, el compositor deshabilitado y la pestaña
   **Conversaciones** conserva el historial. En Evolution API la instancia ya
   no existe (se borró tras el logout).
4. Recargar la página: sigue desconectado, sin chats ni QR automático.
5. Volver a vincular (misma u otra cuenta): solo aparecen los chats de la
   nueva sesión; los de la sesión anterior siguen en el historial.

## 8. Limitaciones conocidas (honestas)

- No hay WebSockets: Vercel serverless no los soporta; el equivalente es
  polling incremental cada 5s (verificado sin duplicados).
- Borrar en WhatsApp para todos requiere que el servidor Evolution exponga
  la ruta (hoy 2.3.7 no la trae); el código ya la usa automáticamente.
- Animaciones de stickers: se muestran estáticas (primer fotograma); el
  análisis de la IA es sobre la imagen.
- El reproductor de audio carga el archivo al dar play (`preload="none"`).
- La vinculación real por QR depende de que Evolution API esté disponible y
  de un teléfono con WhatsApp; si el proveedor está caído, el estado se
  muestra como `ERROR`/`DESCONECTADO` y la sesión no se crea.
- La comprobación de "reinicio del backend" en los checks se hace recargando
  los módulos con el mismo almacén persistente (no hay servidor permanente en
  Vercel); el comportamiento es equivalente porque la verdad está en la BD y
  `getLiveSession()` nunca crea sesiones.
- Las conversaciones anteriores a esta migración tienen `session_id = NULL`:
  se conservan como historial y no aparecen en la bandeja en vivo hasta que
  el cliente escriba de nuevo en una sesión vinculada.
- **Historial previo**: solo puede importarse lo que Evolution API/Baileys
  conserve de la instancia. `syncFullHistory: true` se pide al crear una
  instancia nueva; en una instancia ya existente el historial disponible
  depende de lo que haya almacenado el proveedor (los mensajes anteriores a
  la vinculación pueden no existir si Baileys no los guardó). No se inventan
  chats ni se rellenan conversaciones vacías.
- **Multimedia histórica**: las URLs del CDN de WhatsApp caducan; la descarga
  durante la importación es «mejor esfuerzo» (10 archivos por invocación,
  máx. 16 MB) y, si falla, al abrir el archivo el panel reintenta el CDN y,
  como último recurso, `getBase64FromMediaMessage` con la sesión viva. Si el
  teléfono ya no tiene el archivo, `/media` responde 410/404 y se muestra el
  aviso de archivo no disponible. Los «ver una vez» nunca se descargan.
- **Presupuesto por invocación**: Vercel corta a los 60 s; cada invocación
  dedica como máximo el `budgetMs` indicado (4–6 s en los disparos
  automáticos de health/estado/webhook/QR; 25 s por defecto y hasta 45 s en
  `POST /api/instance/sync`). El pase inicial completo (hasta 80 chats × 100
  mensajes por pase) puede repartirse en varias invocaciones `PARTIAL`/
  `RUNNING` consecutivas; el panel muestra el avance y el estado se guarda en
  BD. El pase incremental de respaldo corre como mucho cada ~60 s.
- **Tiempo real**: sin WebSockets en Vercel; los mensajes nuevos llegan por
  webhook (inmediato) y el panel los pinta con el polling de 5 s. La
  reconciliación incremental (~60 s) es la red de seguridad si se perdió un
  webhook, no un canal instantáneo.
- **Notificaciones**: las notificaciones del navegador (Notification API)
  requieren la pestaña abierta y permiso del usuario; no hay push en segundo
  plano con la pestaña cerrada (no hay service worker). Sin permiso se usa un
  toast dentro del panel. El contador del título y la insignia se calculan
  con los chats cargados en la sesión activa.
- **Grupos y difusión**: los chats grupales (`@g.us`), estados/difusión
  (`status@broadcast`) y canales (`@newsletter`) se ignoran porque la bandeja
  en vivo es 1:1. Reacciones, mensajes de protocolo y eventos sin contenido
  visible no se importan; los mensajes editados se guardan con su texto
  actual. Si un chat falla 3 veces seguidas se omite para no bloquear el pase.
- **Chatea `@lid` sin teléfono alterno**: si el proveedor no entrega
  `remoteJidAlt`/`senderPn`, el contacto se identifica por su LID (no hay
  teléfono real) y se conserva el JID para responder; si más tarde aparece el
  teléfono se enlaza por el JID guardado sin duplicar mientras no exista ya
  otro cliente con ese teléfono.
- **Búsqueda de mensajes**: la búsqueda de la bandeja consulta nombre,
  teléfono, JID y contenido de mensajes en la sesión activa; no es una
  búsqueda global del historial permanente de sesiones cerradas.
- **Archivos muy grandes**: los videos/documentos por encima de 16 MB no se
  guardan en la BD (se sirven desde CDN/Evolution mientras estén disponibles).
