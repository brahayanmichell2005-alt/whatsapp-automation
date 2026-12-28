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
- **Lista**: nombre, teléfono, vista previa, hora, no leídos (insignia),
  modo de atención del cliente (🙋 humano / ✔️ conversación cerrada) y buscador.
- **Chat**: burbujas diferenciadas, marcas de tiempo, borrado por mensaje,
  **multimedia inline**: imágenes, stickers (carga diferida) y notas de voz
  (reproductor), todo servido descifrado por `GET /api/messages/:id/media`.
- **Barra de escritura**: el operador envía como él (cancela la respuesta
  pendiente de la IA para evitar contradicciones).
- **Panel del asistente**: resumen de la conversación por IA y contexto.
- **Notificaciones**: insignia de no leídos en la pestaña, estado de
  conexión de WhatsApp (`#chat-conn`) y cuenta vinculada (`#chat-account`,
  teléfono/nombre de perfil) en la barra del chat.
- **Tiempos reales**: actualización incremental cada 5s solo con mensajes
  nuevos (`since_id`) mientras haya una sesión de WhatsApp conectada; dedup
  por `id` de mensaje. Sin sesión conectada no se consulta lista, mensajes ni
  ticks: se muestra el estado vacío con el instructivo del QR.
- **Como WhatsApp Web al vincular/desvincular**: ver sección
  *Sesión de WhatsApp (vincular / desvincular)*.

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
| `GET /api/instance/status` | Estado real de Evolution + sesión (`session_id`, `account`, `connected`) |
| `GET /api/instance/qrcode` | QR / código de vinculación; si ya está conectado devuelve la sesión sincronizada |
| `POST /api/instance/logout` | Desvincula: logout + delete de la instancia en Evolution, cierra la sesión local y devuelve `errors`/`sessions_closed` |
| `GET /api/dashboard/health` | Salud + `whatsapp_session_active`, `whatsapp_session_id`, `whatsapp_account` |
| `POST /api/messages` | Enviar del operador `{conversation_id, text}` (409 si la conversación no es de la sesión viva) |
| `GET /api/messages?conversation_id=X&since_id=Y` | Polling incremental (solo `id > Y`); sin `conversation_id` es historial permanente |
| `GET /api/messages/:id/media?token=…` | Archivo descifrado (Bearer o `?token=`) |
| `GET /api/messages/suggestions?conversation_id=X` | Respuesta sugerida (NO se envía) |
| `GET /api/messages/summary?conversation_id=X` | Resumen de la conversación |
| `DELETE /api/messages/:id` | Borrar del panel (+ WhatsApp si aplica) |
| `GET /api/conversations?view=chat` | Bandeja en vivo: solo conversaciones de la sesión activa (`[]` sin sesión) |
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
curl -s "https://<host>/api/conversations?limit=50" -H "Authorization: Bearer $T"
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
