// Controller de mensajes (Seccion 9 y Seccion 34 - API REST). Lectura para
// el panel y borrado desde la vista de chat en vivo. Los mensajes se crean
// via webhook (entrantes) o via worker (salientes), nunca directamente.

const messageModel = require('../models/message.model');
const conversationModel = require('../models/conversation.model');
const customerModel = require('../models/customer.model');
const queueModel = require('../models/messageQueue.model');
const evolutionService = require('../services/evolution.service');
const whatsappSessionService = require('../services/whatsappSession.service');
const mediaService = require('../services/media.service');
const aiService = require('../services/ai.service');
const logModel = require('../models/automationLog.model');
const logger = require('../utils/logger');

// Contexto compartido por sugerencias y resumen: historial reciente de la
// conversacion en formato de transcripcion.
async function buildTranscript(conversationId, limit = 30) {
  const history = (await messageModel.listRecentByConversation(conversationId, limit)) || [];
  return history
    .map((m) => `${m.direction === 'INBOUND' ? 'Cliente' : 'Bot'}: ${String(m.content || '').trim()}`)
    .filter((t) => t.length > 2)
    .join('\n');
}

// La vista de chat en vivo (lectura de mensajes de una conversacion, envios,
// edicion y borrado) solo opera sobre conversaciones de la sesion de WhatsApp
// activa. Las conversaciones de sesiones cerradas siguen en la base como
// historial permanente, pero no se exponen en la bandeja activa.
async function assertConversationInLiveSession(conversation) {
  const session = await whatsappSessionService.getLiveSession();
  if (!session || !conversation || Number(conversation.session_id) !== Number(session.id)) {
    const err = new Error('Conversacion no disponible: pertenece a una sesion de WhatsApp cerrada');
    err.status = 409;
    throw err;
  }
  return session;
}

async function list(req, res, next) {
  try {
    const limit = Math.min(parseInt(req.query.limit, 10) || 50, 200);
    const offset = parseInt(req.query.offset, 10) || 0;

    if (req.query.conversation_id) {
      if (!/^\d+$/.test(String(req.query.conversation_id))) {
        return res.status(400).json({ error: 'conversation_id debe ser un numero entero' });
      }
      const conversation = await conversationModel.findById(req.query.conversation_id);
      if (!conversation) return res.status(404).json({ error: 'Conversacion no encontrada' });
      await assertConversationInLiveSession(conversation);
      // Chat en vivo: con since_id el panel pide SOLO los mensajes nuevos
      // (polling incremental: sin duplicados ni recargar el historial).
      if (req.query.since_id && /^\d+$/.test(String(req.query.since_id))) {
        const fresh = await messageModel.listSince(
          req.query.conversation_id,
          req.query.since_id,
          { limit }
        );
        return res.json(fresh);
      }
      // Historial paginado del chat en vivo: ?paged=1 (primera carga) y
      // ?paged=1&before_ts=...&before_id=... (boton "cargar anteriores").
      // Devuelve { items, hasMore } con los mensajes en orden cronologico.
      const wantsPaged =
        req.query.paged === '1' ||
        req.query.paged === 'true' ||
        req.query.before_ts !== undefined ||
        req.query.before_id !== undefined;
      if (wantsPaged && typeof messageModel.listBefore === 'function') {
        const beforeTsRaw = req.query.before_ts;
        const beforeIdRaw = req.query.before_id;
        const hasTs = beforeTsRaw !== undefined && beforeTsRaw !== null && String(beforeTsRaw).trim() !== '';
        const hasId = beforeIdRaw !== undefined && beforeIdRaw !== null && String(beforeIdRaw).trim() !== '';
        if (hasTs !== hasId) {
          return res.status(400).json({ error: 'before_ts y before_id deben enviarse juntos' });
        }
        let beforeTs = null;
        let beforeId = null;
        if (hasTs) {
          const tsDate = new Date(String(beforeTsRaw));
          if (Number.isNaN(tsDate.getTime())) {
            return res.status(400).json({ error: 'before_ts debe ser una fecha valida' });
          }
          if (!/^\d+$/.test(String(beforeIdRaw).trim())) {
            return res.status(400).json({ error: 'before_id debe ser un numero entero' });
          }
          beforeTs = tsDate.toISOString();
          beforeId = parseInt(beforeIdRaw, 10);
        }
        const safeLimit = Math.min(Math.max(limit, 1), 100);
        const rows = (await messageModel.listBefore(req.query.conversation_id, {
          limit: safeLimit,
          beforeTs,
          beforeId,
        })) || [];
        const items = rows.slice().reverse();
        let hasMore;
        if (hasTs) {
          hasMore = rows.length >= safeLimit;
        } else if (typeof messageModel.countByConversation === 'function') {
          const total = await messageModel.countByConversation(req.query.conversation_id);
          hasMore = Number(total) > items.length;
        } else {
          hasMore = rows.length >= safeLimit;
        }
        return res.json({ items, hasMore });
      }
      const messages = await messageModel.listByConversation(req.query.conversation_id, {
        limit,
        offset,
      });
      return res.json(messages);
    }

    // Historial permanente (sin conversation_id): no se restringe a la sesion
    // activa ni se modifica.
    const messages = await messageModel.list({ limit, offset });
    res.json(messages);
  } catch (err) {
    next(err);
  }
}

async function getById(req, res, next) {
  try {
    const message = await messageModel.findById(req.params.id);
    if (!message) return res.status(404).json({ error: 'Mensaje no encontrado' });
    res.json(message);
  } catch (err) {
    next(err);
  }
}

// Borrado desde la vista de chat en vivo. Borra el mensaje del panel y, si
// fue enviado por el bot, intenta borrarlo tambien en WhatsApp para todos.
// Los mensajes recibidos solo se pueden borrar del panel (WhatsApp no
// permite que un tercero borre mensajes de otra persona).
async function remove(req, res, next) {
  try {
    const id = parseInt(req.params.id, 10);
    if (!/^\d+$/.test(String(req.params.id)) || Number.isNaN(id)) {
      return res.status(400).json({ error: 'id invalido' });
    }
    const message = await messageModel.findById(id);
    if (!message) return res.status(404).json({ error: 'Mensaje no encontrado' });

    const conversation = await conversationModel.findById(message.conversation_id);
    if (!conversation) return res.status(404).json({ error: 'Conversacion no encontrada' });
    await assertConversationInLiveSession(conversation);
    const customer = await customerModel.findById(conversation.customer_id);

    let whatsappRevoked = false;
    let whatsappError = null;
    if (message.direction === 'OUTBOUND' && message.external_message_id && customer) {
      const digits = String(customer.phone || '').replace(/\D/g, '');
      const chatJid = customer.remote_jid || (digits ? `${digits}@s.whatsapp.net` : null);
      if (chatJid) {
        try {
          const result = await evolutionService.revokeMessage({
            externalId: message.external_message_id,
            chatJid,
            fromMe: true,
          });
          whatsappRevoked = Boolean(result.revoked);
          if (!whatsappRevoked) whatsappError = result.error || null;
        } catch (err) {
          whatsappError = err.message;
          logger.warn({ err: err.message, messageId: id }, 'Fallo el borrado del mensaje en WhatsApp');
        }
      }
    }

    await messageModel.remove(id);
    await logModel.record({
      eventType: 'message_deleted',
      level: 'INFO',
      message: `Mensaje ${id} borrado del panel${whatsappRevoked ? ' y de WhatsApp' : ''}${
        whatsappError ? ' (WhatsApp: la API no soporta el borrado en esta version)' : ''
      }`,
      metadata: { messageId: id, whatsappRevoked },
    });

    res.json({ ok: true, deletedFromPanel: true, whatsappRevoked, whatsappError: whatsappError || null });
  } catch (err) {
    next(err);
  }
}

// Envio desde el panel (operador humano). Difiere de la respuesta automatica:
// cancela la respuesta pendiente de la IA para que bot y operador no manden
// cosas contradictorias a la vez, envia por WhatsApp y registra el mensaje
// como OUTBOUND con marca de origen PANEL (Seccion 5 y 6 del modulo).
async function send(req, res, next) {
  try {
    const conversationId = parseInt(req.body.conversation_id, 10);
    const text = String(req.body.text || '').trim();
    if (!/^\d+$/.test(String(req.body.conversation_id)) || Number.isNaN(conversationId)) {
      return res.status(400).json({ error: 'conversation_id debe ser un numero entero' });
    }
    if (!text) return res.status(400).json({ error: 'El texto no puede estar vacio' });
    if (text.length > 4096) {
      return res.status(400).json({ error: 'El mensaje supera el limite de 4096 caracteres' });
    }

    const conversation = await conversationModel.findById(conversationId);
    if (!conversation) return res.status(404).json({ error: 'Conversacion no encontrada' });
    await assertConversationInLiveSession(conversation);
    const customer = await customerModel.findById(conversation.customer_id);
    if (!customer) return res.status(404).json({ error: 'Cliente no encontrado' });

    // La respuesta automatica pendiente pierde sentido si el operador
    // respondio a mano: se cancela antes de enviar.
    await queueModel.cancelPendingByCustomer(customer.id);

    // Los chats @lid no tienen telefono real: se usa el JID guardado.
    const recipient = customer.remote_jid || customer.phone;
    const connection = await evolutionService.checkConnection();
    if (connection.status !== 'CONNECTED') {
      return res.status(503).json({ error: 'WhatsApp no esta conectado. Escanea el QR en la pestana Estado.' });
    }
    const result = await evolutionService.sendTextMessage(recipient, text);

    const message = await messageModel.create({
      conversationId: conversation.id,
      customerId: customer.id,
      direction: 'OUTBOUND',
      messageType: 'TEXT',
      content: text,
      externalMessageId: result.externalMessageId,
      status: 'SENT',
    });
    await conversationModel.touchLastMessage(conversation.id);
    await customerModel.touchLastMessage(customer.id);

    await logModel.record({
      eventType: 'panel_send',
      level: 'INFO',
      message: `Mensaje enviado desde el panel a ${customer.phone}`,
      metadata: { messageId: message.id, conversationId: conversation.id },
    });

    res.status(201).json(message);
  } catch (err) {
    next(err);
  }
}

// ---------------------------------------------------------------------------
// Chat en vivo: adjuntos y mensajes especiales desde el panel.
// El archivo viaja en base64 dentro del JSON (Vercel serverless no tiene
// filesystem persistente; multipart obligaria a otra dependencia).
// ---------------------------------------------------------------------------
const MAX_UPLOAD_BYTES = 3 * 1024 * 1024; // 3 MB (base64 -> ~4 MB de body)

const MEDIA_KINDS = {
  image: { kind: 'IMAGE', mediatype: 'image', label: 'Imagen' },
  video: { kind: 'VIDEO', mediatype: 'video', label: 'Video' },
  document: { kind: 'DOCUMENT', mediatype: 'document', label: 'Documento' },
  audio: { kind: 'AUDIO', mediatype: 'audio', label: 'Audio' },
  sticker: { kind: 'STICKER', mediatype: 'image', label: 'Sticker' },
};

function decodeBase64(raw) {
  const text = String(raw || '');
  const base64 = text.includes(',') ? text.slice(text.indexOf(',') + 1) : text;
  const buffer = Buffer.from(base64, 'base64');
  if (!buffer.length) return null;
  return buffer;
}

async function loadConversationContext(conversationId) {
  const conversation = await conversationModel.findById(conversationId);
  if (!conversation) {
    const err = new Error('Conversacion no encontrada');
    err.status = 404;
    throw err;
  }
  await assertConversationInLiveSession(conversation);
  const customer = await customerModel.findById(conversation.customer_id);
  if (!customer) {
    const err = new Error('Cliente no encontrado');
    err.status = 404;
    throw err;
  }
  return { conversation, customer };
}

async function ensureWhatsappConnected() {
  const connection = await evolutionService.checkConnection();
  if (connection.status !== 'CONNECTED') {
    const err = new Error('WhatsApp no esta conectado. Escanea el QR en la pestana Estado.');
    err.status = 503;
    throw err;
  }
}

function recipientOf(customer) {
  return customer.remote_jid || customer.phone;
}

async function registerPanelMessage({ conversation, customer, result, messageType, content, kind, bytes, mimetype, meta }) {
  const message = await messageModel.create({
    conversationId: conversation.id,
    customerId: customer.id,
    direction: 'OUTBOUND',
    messageType,
    content: content || null,
    externalMessageId: result ? result.externalMessageId : null,
    status: 'SENT',
    media: kind ? { kind, mimetype, url: null, mediaKey: null } : null,
    mediaData: bytes || null,
    mediaMeta: meta || null,
  });
  await conversationModel.touchLastMessage(conversation.id);
  await customerModel.touchLastMessage(customer.id);
  return message;
}

async function sendMedia(req, res, next) {
  try {
    const conversationId = parseInt(req.body.conversation_id, 10);
    if (!/^\d+$/.test(String(req.body.conversation_id)) || Number.isNaN(conversationId)) {
      return res.status(400).json({ error: 'conversation_id debe ser un numero entero' });
    }
    const spec = MEDIA_KINDS[String(req.body.kind || '').toLowerCase()];
    if (!spec) {
      return res.status(400).json({ error: 'Tipo de adjunto no valido (image, video, document, audio o sticker)' });
    }
    const bytes = decodeBase64(req.body.data);
    if (!bytes) return res.status(400).json({ error: 'El archivo esta vacio' });
    if (bytes.length > MAX_UPLOAD_BYTES) {
      return res.status(413).json({ error: 'El archivo supera 3 MB. Comprime el archivo o envia un enlace.' });
    }

    const { conversation, customer } = await loadConversationContext(conversationId);
    await ensureWhatsappConnected();
    await queueModel.cancelPendingByCustomer(customer.id);

    const mimetype = String(req.body.mimetype || '').trim() || 'application/octet-stream';
    const fileName = String(req.body.filename || `${spec.kind.toLowerCase()}-${Date.now()}`).slice(0, 180);
    const caption = String(req.body.caption || '').trim().slice(0, 1024);
    const recipient = recipientOf(customer);
    const base64 = bytes.toString('base64');

    let result;
    if (spec.kind === 'AUDIO') {
      result = await evolutionService.sendAudioMessage(recipient, { media: base64, mimetype });
    } else if (spec.kind === 'STICKER') {
      result = await evolutionService.sendStickerMessage(recipient, { sticker: base64, mimetype });
    } else {
      result = await evolutionService.sendMediaMessage(recipient, {
        mediatype: spec.mediatype,
        mimetype,
        fileName,
        caption,
        media: base64,
      });
    }

    const message = await registerPanelMessage({
      conversation,
      customer,
      result,
      messageType: spec.kind,
      content: caption || null,
      kind: spec.kind,
      bytes,
      mimetype,
      meta: { fileName, size: bytes.length },
    });

    await logModel.record({
      eventType: 'panel_send_media',
      level: 'INFO',
      message: `${spec.label} enviado desde el panel a ${customer.phone}`,
      metadata: { messageId: message.id, conversationId: conversation.id, kind: spec.kind },
    });

    return res.status(201).json(message);
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    return next(err);
  }
}

async function sendContact(req, res, next) {
  try {
    const conversationId = parseInt(req.body.conversation_id, 10);
    if (!/^\d+$/.test(String(req.body.conversation_id)) || Number.isNaN(conversationId)) {
      return res.status(400).json({ error: 'conversation_id debe ser un numero entero' });
    }
    const name = String(req.body.name || '').trim().slice(0, 120);
    const phone = String(req.body.phone || '').replace(/\D/g, '');
    if (!name) return res.status(400).json({ error: 'El nombre del contacto es obligatorio' });
    if (phone.length < 6) return res.status(400).json({ error: 'El telefono del contacto no es valido' });

    const { conversation, customer } = await loadConversationContext(conversationId);
    await ensureWhatsappConnected();
    await queueModel.cancelPendingByCustomer(customer.id);

    const result = await evolutionService.sendContactMessage(recipientOf(customer), { name, phoneNumber: phone });
    const message = await registerPanelMessage({
      conversation,
      customer,
      result,
      messageType: 'OTHER',
      content: `👤 Contacto: ${name}\n+${phone}`,
      kind: 'CONTACT',
    });
    return res.status(201).json(message);
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    return next(err);
  }
}

async function sendPoll(req, res, next) {
  try {
    const conversationId = parseInt(req.body.conversation_id, 10);
    if (!/^\d+$/.test(String(req.body.conversation_id)) || Number.isNaN(conversationId)) {
      return res.status(400).json({ error: 'conversation_id debe ser un numero entero' });
    }
    const question = String(req.body.question || '').trim().slice(0, 255);
    const options = (Array.isArray(req.body.options) ? req.body.options : [])
      .map((o) => String(o || '').trim().slice(0, 100))
      .filter(Boolean)
      .slice(0, 10);
    if (!question) return res.status(400).json({ error: 'La pregunta de la encuesta es obligatoria' });
    if (options.length < 2) return res.status(400).json({ error: 'La encuesta necesita al menos 2 opciones' });

    const { conversation, customer } = await loadConversationContext(conversationId);
    await ensureWhatsappConnected();
    await queueModel.cancelPendingByCustomer(customer.id);

    const result = await evolutionService.sendPollMessage(recipientOf(customer), {
      name: question,
      values: options,
      selectableCount: 1,
    });
    const message = await registerPanelMessage({
      conversation,
      customer,
      result,
      messageType: 'OTHER',
      content: `📊 ${question}\n${options.map((o) => `• ${o}`).join('\n')}`,
      kind: 'POLL',
    });
    return res.status(201).json(message);
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    return next(err);
  }
}

async function sendEvent(req, res, next) {
  try {
    const conversationId = parseInt(req.body.conversation_id, 10);
    if (!/^\d+$/.test(String(req.body.conversation_id)) || Number.isNaN(conversationId)) {
      return res.status(400).json({ error: 'conversation_id debe ser un numero entero' });
    }
    const name = String(req.body.name || '').trim().slice(0, 200);
    const description = String(req.body.description || '').trim().slice(0, 1024);
    const startTime = String(req.body.start_time || '').trim();
    const location = String(req.body.location || '').trim().slice(0, 200);
    if (!name) return res.status(400).json({ error: 'El nombre del evento es obligatorio' });
    if (!startTime) return res.status(400).json({ error: 'La fecha y hora del evento son obligatorias' });

    const { conversation, customer } = await loadConversationContext(conversationId);
    await ensureWhatsappConnected();
    await queueModel.cancelPendingByCustomer(customer.id);

    const recipient = recipientOf(customer);
    // Se intenta el evento nativo; si la version de Evolution no lo trae se
    // envia como texto formateado (el cliente recibe la misma informacion).
    const native = await evolutionService.sendEventMessage(recipient, {
      name,
      description,
      startTime,
      location,
    });
    const startAt = new Date(startTime);
    const when = Number.isNaN(startAt.getTime()) ? startTime : startAt.toLocaleString('es-PE', { timeZone: 'America/Lima' });
    const content = `📅 ${name}\n${when}${location ? `\n📍 ${location}` : ''}${description ? `\n${description}` : ''}`;
    const result = native || (await evolutionService.sendTextMessage(recipient, content));

    const message = await registerPanelMessage({
      conversation,
      customer,
      result,
      messageType: 'OTHER',
      content,
      kind: 'EVENT',
    });
    return res.status(201).json(message);
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    return next(err);
  }
}

// Estados de los mensajes salientes (ticks del chat en vivo).
async function statuses(req, res, next) {
  try {
    const conversationId = parseInt(req.query.conversation_id, 10);
    if (!/^\d+$/.test(String(req.query.conversation_id)) || Number.isNaN(conversationId)) {
      return res.status(400).json({ error: 'conversation_id debe ser un numero entero' });
    }
    const conversation = await conversationModel.findById(conversationId);
    if (!conversation) return res.status(404).json({ error: 'Conversacion no encontrada' });
    await assertConversationInLiveSession(conversation);
    const rows = await messageModel.listStatuses(conversationId);
    return res.json(rows);
  } catch (err) {
    return next(err);
  }
}

// "Vaciar chat": borra solo el historial local de esa conversacion.
async function clearConversation(req, res, next) {
  try {
    const conversationId = parseInt(req.query.conversation_id, 10);
    if (!/^\d+$/.test(String(req.query.conversation_id)) || Number.isNaN(conversationId)) {
      return res.status(400).json({ error: 'conversation_id debe ser un numero entero' });
    }
    const conversation = await conversationModel.findById(conversationId);
    if (!conversation) return res.status(404).json({ error: 'Conversacion no encontrada' });
    await assertConversationInLiveSession(conversation);
    const deleted = await messageModel.deleteByConversation(conversationId);
    return res.json({ deleted });
  } catch (err) {
    return next(err);
  }
}

// Sirve el archivo multimedia de un mensaje (audio, imagen, sticker, video o
// documento) para pintarlo en el panel. Autenticacion: Bearer normal o
// ?token= en la URL (necesario para <img>/<audio>, que no pueden mandar
// cabeceras). Orden de fuentes: 1) bytes guardados en llegada (media_data,
// siempre disponibles), 2) descifrado on-demand del CDN de WhatsApp
// (mensajes viejos anteriores al almacenamiento, mientras la URL siga viva).
// Sin session no hay archivo: nada queda expuesto.
const MIME_BY_KIND = {
  AUDIO: 'audio/ogg',
  IMAGE: 'image/jpeg',
  STICKER: 'image/webp',
  VIDEO: 'video/mp4',
  DOCUMENT: 'application/octet-stream',
};

const EXT_BY_MIME = {
  'audio/ogg': '.ogg',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'video/mp4': '.mp4',
  'application/pdf': '.pdf',
};

function contentDisposition(req, message) {
  if (!req.query.download) return 'inline';
  const meta = message.media_meta || {};
  const base = String(meta.fileName || `archivo${EXT_BY_MIME[message.media_mime] || ''}`)
    .replace(/[^\w.\-() ]/g, '_')
    .slice(0, 120);
  return `attachment; filename="${base}"`;
}

// Interpreta la respuesta de /chat/getBase64FromMediaMessage de Evolution
// (base64 string con o sin prefijo data:, Buffer o arreglo de bytes).
function parseEvolutionMedia(data) {
  if (!data || typeof data !== 'object') return null;
  const raw = data.base64 || data.buffer || (data.data && data.data.base64) || null;
  if (!raw) return null;
  if (Buffer.isBuffer(raw)) return raw.length ? raw : null;
  if (Array.isArray(raw)) {
    try {
      const buf = Buffer.from(raw);
      return buf.length ? buf : null;
    } catch (err) {
      return null;
    }
  }
  if (typeof raw === 'string') {
    const base64 = raw.includes(',') ? raw.slice(raw.indexOf(',') + 1) : raw;
    try {
      const buf = Buffer.from(base64, 'base64');
      return buf.length ? buf : null;
    } catch (err) {
      return null;
    }
  }
  return null;
}

// Ultimo recurso para mensajes importados sin bytes ni CDN vigente: pide a
// Evolution que desencripte el archivo con la sesion viva. Todo va con guards
// porque en pruebas/entornos sin algun modelo la funcion simplemente no aplica.
async function fetchMediaFromEvolution(messageId, mediaRow, kind) {
  if (typeof evolutionService.getBase64FromMediaMessage !== 'function') return null;
  if (typeof messageModel.findById !== 'function') return null;
  if (typeof conversationModel.findById !== 'function' || typeof customerModel.findById !== 'function') return null;
  const msg = await messageModel.findById(messageId);
  if (!msg || !msg.external_message_id) return null;
  const conversation = await conversationModel.findById(msg.conversation_id);
  if (!conversation) return null;
  const customer = await customerModel.findById(conversation.customer_id);
  if (!customer) return null;
  const digits = String(customer.phone || '').replace(/\D/g, '');
  const remoteJid = customer.remote_jid || (digits ? `${digits}@s.whatsapp.net` : null);
  if (!remoteJid) return null;
  try {
    const data = await evolutionService.getBase64FromMediaMessage({
      key: {
        id: msg.external_message_id,
        remoteJid,
        fromMe: msg.direction === 'OUTBOUND',
      },
      timeoutMs: 15000,
    });
    const buffer = parseEvolutionMedia(data);
    if (!buffer) return null;
    return {
      buffer,
      mimetype: (data && data.mimetype) || mediaRow.media_mime || MIME_BY_KIND[kind] || null,
    };
  } catch (err) {
    return null;
  }
}

async function media(req, res, next) {
  try {
    const message = await messageModel.getMediaData(req.params.id);
    if (!message) {
      return res.status(404).json({ error: 'El mensaje no tiene archivo multimedia' });
    }
    const kind = String(message.media_kind || '').toUpperCase();
    const isMedia = Object.prototype.hasOwnProperty.call(MIME_BY_KIND, kind);
    // Mensajes importados sin descarga guardan media_kind/media_mime pero no
    // media_url: tambien son archivos multimedia y se intenta el fallback.
    if (!message.media_data && !message.media_url && !isMedia) {
      return res.status(404).json({ error: 'El mensaje no tiene archivo multimedia' });
    }

    const sendBytes = (bytes, mime) => {
      res.setHeader('Content-Type', mime || message.media_mime || MIME_BY_KIND[kind] || 'application/octet-stream');
      // must-revalidate: los bytes de la BD no cambian, pero si un dia quedara
      // una entrada corrupta en cache, el navegador la refresca en vez de
      // quedarse 24 h mostrando basura.
      res.setHeader('Cache-Control', 'private, max-age=3600, must-revalidate');
      res.setHeader('Content-Disposition', contentDisposition(req, message));
      res.setHeader('Content-Length', bytes.length);
      return res.send(bytes);
    };

    const autoCache = async (buffer, mime) => {
      if (typeof messageModel.cacheMediaData !== 'function') return;
      try {
        await messageModel.cacheMediaData(req.params.id, buffer, mime || message.media_mime || null);
      } catch (err) {
        /* el auto-cache nunca rompe la respuesta */
      }
    };

    // 1) Bytes guardados en llegada/sincronizacion: siempre disponibles.
    if (message.media_data) {
      return sendBytes(Buffer.from(message.media_data));
    }

    // 2) Mensajes anteriores al almacenamiento: descifrar del CDN si aun vive.
    if (message.media_url) {
      const decrypted = await mediaService.decryptMedia({
        kind: message.media_kind || 'IMAGE',
        url: message.media_url,
        mediaKey: message.media_key,
      });
      if (decrypted && Buffer.isBuffer(decrypted.buffer) && decrypted.buffer.length) {
        // Auto-cache: la primera vez que el panel descarga del CDN, los bytes
        // quedan en la BD. Asi el archivo sigue visible aunque la URL expire.
        await autoCache(decrypted.buffer, message.media_mime);
        return sendBytes(decrypted.buffer);
      }
    }

    // 3) Fallback: pedir el archivo a Evolution con la sesion viva (mensajes
    //    importados sin bytes y con CDN vencido o sin URL).
    if (isMedia) {
      const fetched = await fetchMediaFromEvolution(req.params.id, message, kind);
      if (fetched && fetched.buffer && fetched.buffer.length) {
        await autoCache(fetched.buffer, fetched.mimetype);
        return sendBytes(fetched.buffer, fetched.mimetype);
      }
    }

    if (message.media_url) {
      return res.status(410).json({ error: 'Archivo no disponible (la URL de WhatsApp ya vencio)' });
    }
    return res.status(404).json({ error: 'El archivo multimedia no esta disponible en WhatsApp' });
  } catch (err) {
    next(err);
  }
}

// Respuesta SUGERIDA por la IA para la conversacion: solo se propone, NUNCA
// se envia (diferencia explicita entre propuesta y mensaje real, Seccion 5).
async function suggestions(req, res, next) {
  try {
    const conversationId = parseInt(req.query.conversation_id, 10);
    if (!/^\d+$/.test(String(req.query.conversation_id)) || Number.isNaN(conversationId)) {
      return res.status(400).json({ error: 'conversation_id debe ser un numero entero' });
    }
    const conversation = await conversationModel.findById(conversationId);
    if (!conversation) return res.status(404).json({ error: 'Conversacion no encontrada' });
    await assertConversationInLiveSession(conversation);
    const customer = await customerModel.findById(conversation.customer_id);

    if (!aiService.isEnabled()) {
      return res.status(503).json({ error: 'La IA no esta configurada' });
    }
    const transcript = await buildTranscript(conversationId);
    if (!transcript) {
      return res.json({ suggestion: null, reason: 'La conversacion todavia no tiene mensajes' });
    }
    let text = null;
    try {
      text = await aiService.chat(
        'Eres el asistente de WhatsApp de un negocio. Con la conversacion, redacta UNA respuesta corta, natural y en espanol para el cliente. Responde unicamente con el texto del mensaje, sin comillas, sin explicaciones y sin decir que eres una IA.',
        [{ role: 'user', content: `Conversacion reciente:\n${transcript}\n\nRedacta la siguiente respuesta como el Bot.` }],
        1000
      );
    } catch (err) {
      logger.warn({ err: err.message, conversationId }, 'La IA no pudo generar una sugerencia');
      await logModel.record({
        eventType: 'ai_suggestion_failed',
        level: 'WARN',
        message: `Sugerencia falló: ${err.message}`,
        metadata: { conversationId },
      }).catch(() => {});
    }
    res.json({ suggestion: (text || '').trim() || null, reason: text ? null : 'La IA no respondio, intenta de nuevo' });
  } catch (err) {
    next(err);
  }
}

// Resumen de la conversacion para el panel contextual (Seccion 5).
async function summary(req, res, next) {
  try {
    const conversationId = parseInt(req.query.conversation_id, 10);
    if (!/^\d+$/.test(String(req.query.conversation_id)) || Number.isNaN(conversationId)) {
      return res.status(400).json({ error: 'conversation_id debe ser un numero entero' });
    }
    const conversation = await conversationModel.findById(conversationId);
    if (!conversation) return res.status(404).json({ error: 'Conversacion no encontrada' });
    await assertConversationInLiveSession(conversation);

    if (!aiService.isEnabled()) {
      return res.status(503).json({ error: 'La IA no esta configurada' });
    }
    const transcript = await buildTranscript(conversationId, 50);
    if (!transcript) {
      return res.json({ summary: null, reason: 'La conversacion todavia no tiene mensajes' });
    }
    let text = null;
    try {
      text = await aiService.chat(
        'Eres un asistente que resume conversaciones de WhatsApp para el operador del panel. Escribe un resumen breve en espanol (3-5 lineas): de que habla la conversacion, que pide el cliente y si hay algo pendiente por resolver. Solo el resumen, sin saludos.',
        [{ role: 'user', content: `Conversacion:\n${transcript}\n\nResume la conversacion para el operador.` }],
        1000
      );
    } catch (err) {
      logger.warn({ err: err.message, conversationId }, 'La IA no pudo resumir la conversacion');
      await logModel.record({
        eventType: 'ai_summary_failed',
        level: 'WARN',
        message: `Resumen falló: ${err.message}`,
        metadata: { conversationId },
      }).catch(() => {});
    }
    res.json({ summary: (text || '').trim() || null, reason: text ? null : 'La IA no respondio, intenta de nuevo' });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  list,
  getById,
  remove,
  send,
  sendMedia,
  sendContact,
  sendPoll,
  sendEvent,
  statuses,
  clearConversation,
  media,
  suggestions,
  summary,
};
