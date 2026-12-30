// Sincronizacion del Chat en Vivo con el historial real de WhatsApp.
//
// Por que existe: Evolution API solo envia por webhook los mensajes que
// llegan DESPUES de conectar. Los chats, contactos y mensajes anteriores
// (y los que se perdieron mientras la funcion serverless estaba apagada)
// siguen en la base de Evolution/Baileys y se leen con /chat/findChats,
// /chat/findContacts y /chat/findMessages. Este servicio los importa al CRM
// de forma incremental, idempotente y acotada por presupuesto (Vercel
// serverless: cada invocacion tiene un maxDuration).
//
// Garantias:
//   - Solo trabaja sobre la sesion CONNECTED indicada (nunca mezcla cuentas).
//   - Historial importado NO dispara reglas, IA ni respuestas automaticas;
//     solo registra clientes/conversaciones/mensajes y respeta customers.ai_paused.
//   - No duplica mensajes (dedupe por external_message_id) ni contactos
//     (findOrCreateByPhone / findByRemoteJid).
//   - Lock atomico en whatsapp_sessions (sync_status RUNNING + stale 90 s);
//     cursor JSONB para reanudar en la siguiente invocacion si se agota el
//     presupuesto.
//   - No usa WebSockets (no existen en Vercel): los webhooks siguen siendo la
//     via en tiempo real y esta sincronizacion reconcilia cada ~60 s.

const crypto = require('crypto');
const evolutionService = require('./evolution.service');
const mediaService = require('./media.service');
const whatsappSessionModel = require('../models/whatsappSession.model');
const customerModel = require('../models/customer.model');
const conversationModel = require('../models/conversation.model');
const messageModel = require('../models/message.model');
const logModel = require('../models/automationLog.model');
const eventParser = require('../utils/evolutionEventParser');
const logger = require('../utils/logger');

const PAGE_SIZE = 50;
const INITIAL_CHAT_CAP = 80;
const INITIAL_MSG_LIMIT = 100;
const INCREMENTAL_MSG_LIMIT = 500;
const SYNC_INTERVAL_MS = 60 * 1000;
const STALE_LOCK_SECONDS = 90;
const MEDIA_DOWNLOAD_BUDGET = 10;
const AVATAR_BUDGET = 6;
const PROFILE_BUDGET = 4;
const MAX_FAILURES = 3;
const OVERLAP_MS = 2000;
const MAX_MEDIA_BYTES = 16 * 1024 * 1024;

const MEDIA_KINDS = ['IMAGE', 'AUDIO', 'VIDEO', 'DOCUMENT', 'STICKER'];
const DEFAULT_MIME = {
  IMAGE: 'image/jpeg',
  AUDIO: 'audio/ogg',
  VIDEO: 'video/mp4',
  STICKER: 'image/webp',
  DOCUMENT: 'application/octet-stream',
};

const ACK_BY_NAME = {
  ERROR: 'FAILED',
  PENDING: 'PENDING',
  SERVER_ACK: 'SENT',
  DELIVERY_ACK: 'DELIVERED',
  READ: 'READ',
  PLAYED: 'READ',
};
const ACK_NAMES_BY_INDEX = ['ERROR', 'PENDING', 'SERVER_ACK', 'DELIVERY_ACK', 'READ', 'PLAYED'];
const STATUS_RANK = { FAILED: 0, PENDING: 0, SENT: 1, DELIVERED: 2, READ: 3 };

function clamp(value, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return min;
  return Math.min(Math.max(n, min), max);
}

function idleState() {
  return {
    status: 'IDLE',
    error: null,
    initial_done: false,
    phase: null,
    total_chats: 0,
    done_chats: 0,
    initial_sync_at: null,
    last_sync_at: null,
    started_at: null,
    finished_at: null,
    session_id: null,
  };
}

function stateFromSession(row) {
  if (!row) return idleState();
  const cursor = row.sync_cursor && typeof row.sync_cursor === 'object' ? row.sync_cursor : null;
  return {
    status: row.sync_status || 'IDLE',
    error: row.sync_error || null,
    initial_done: Boolean(row.initial_sync_at),
    phase: cursor && cursor.phase ? cursor.phase : null,
    total_chats: Number(row.sync_total_chats) || 0,
    done_chats: Number(row.sync_done_chats) || 0,
    initial_sync_at: row.initial_sync_at || null,
    last_sync_at: row.last_sync_at || null,
    started_at: row.sync_started_at || null,
    finished_at: row.sync_finished_at || null,
    session_id: row.id || null,
  };
}

async function safeLog(entry) {
  try {
    if (typeof logModel.record === 'function') await logModel.record(entry);
  } catch (err) {
    /* la bitacora nunca debe frenar la sincronizacion */
  }
}

// ---------------------------------------------------------------------------
// Utilidades de datos de Evolution/Baileys
// ---------------------------------------------------------------------------
function normalizeJid(raw) {
  if (!raw) return null;
  let jid = String(raw).trim();
  if (!jid) return null;
  // "51999...:12@s.whatsapp.net" -> "51999...@s.whatsapp.net"
  const at = jid.indexOf('@');
  if (at > 0) {
    const user = jid.slice(0, at).split(':')[0];
    const domain = jid.slice(at + 1);
    jid = `${user}@${domain}`;
  }
  return jid;
}

function isSyncableJid(jid) {
  if (!jid || typeof jid !== 'string') return false;
  const j = normalizeJid(jid);
  if (!j) return false;
  if (j === 'status@broadcast') return false;
  return /@(s\.whatsapp\.net|c\.us|lid)$/i.test(j);
}

function jidDigits(jid) {
  if (!jid) return null;
  const user = String(jid).split('@')[0].split(':')[0];
  const digits = user.replace(/\D/g, '');
  return digits.length >= 6 ? digits : null;
}

function phoneDigitsFromJidish(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (!/@(s\.whatsapp\.net|c\.us)$/i.test(raw)) return null;
  const digits = raw.split('@')[0].split(':')[0].replace(/\D/g, '');
  return digits.length >= 6 ? digits : null;
}

// messageTimestamp puede venir en segundos, milisegundos, string o como Long
// de protobuf ({low, high}). Devuelve milisegundos o 0 si no se puede leer.
function timestampMsOf(record) {
  if (!record) return 0;
  const raw =
    record.messageTimestamp !== undefined
      ? record.messageTimestamp
      : record.timestamp !== undefined
        ? record.timestamp
        : record.createdAt !== undefined
          ? record.createdAt
          : null;
  if (raw === null || raw === undefined) return 0;
  if (typeof raw === 'object') {
    if (raw instanceof Date) return raw.getTime() || 0;
    if ('low' in raw || 'high' in raw) {
      const low = Number(raw.low) || 0;
      const high = Number(raw.high) || 0;
      const n = high * 4294967296 + (low >>> 0);
      if (!n) return 0;
      return n < 1e12 ? n * 1000 : n;
    }
    const inner = raw.value !== undefined ? raw.value : raw.seconds !== undefined ? raw.seconds : null;
    if (inner === null) return 0;
    return timestampMsOf({ timestamp: inner });
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return 0;
    return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw);
  }
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (!s) return 0;
    if (/^\d+(\.\d+)?$/.test(s)) return timestampMsOf({ timestamp: Number(s) });
    const parsed = Date.parse(s);
    return Number.isNaN(parsed) ? 0 : parsed;
  }
  return 0;
}

// Ultima actividad conocida de un chat (para ordenar y decidir incremental).
function chatLastTs(row) {
  if (!row || typeof row !== 'object') return 0;
  return (
    timestampMsOf(row.lastMessage) ||
    timestampMsOf({ timestamp: row.conversationTimestamp }) ||
    timestampMsOf({ timestamp: row.updatedAt }) ||
    timestampMsOf(row) ||
    0
  );
}

function extractChats(rows) {
  const map = new Map();
  for (const row of rows || []) {
    if (!row || typeof row !== 'object') continue;
    const rawJid =
      row.remoteJid ||
      (row.key && row.key.remoteJid) ||
      (typeof row.id === 'string' ? row.id : null) ||
      row.jid;
    const jid = normalizeJid(rawJid);
    if (!isSyncableJid(jid)) continue;
    const lastTs = chatLastTs(row);
    const prev = map.get(jid);
    if (prev && prev.lastTs >= lastTs) continue;
    map.set(jid, {
      jid,
      lastTs,
      pushName: row.pushName || row.name || null,
      avatar: row.profilePicUrl || null,
      row,
    });
  }
  return Array.from(map.values()).sort((a, b) => (b.lastTs || 0) - (a.lastTs || 0));
}

function buildContactMap(contacts) {
  const map = new Map();
  for (const c of contacts || []) {
    if (!c || typeof c !== 'object') continue;
    const jid = normalizeJid(c.remoteJid || (c.key && c.key.remoteJid) || c.id);
    const name = c.pushName || c.name || c.verifiedName || c.notify || null;
    const avatar = c.profilePicUrl || c.picture || null;
    const info = { name, avatar };
    if (jid) {
      map.set(jid, info);
      const digits = jidDigits(jid);
      if (digits) map.set(digits, info);
    }
  }
  return map;
}

function isUsableName(name) {
  if (typeof customerModel.isUsableName === 'function') return customerModel.isUsableName(name);
  if (typeof name !== 'string') return false;
  const n = name.trim();
  return n.length >= 2 && /\p{L}/u.test(n);
}

function pickUsableName(candidates) {
  for (const c of candidates || []) {
    if (isUsableName(c)) return String(c).trim().slice(0, 150);
  }
  return null;
}

// Busca el telefono alterno de un chat @lid (remoteJidAlt / senderPn en
// entrantes; participantAlt). En fromMe, senderPn es el numero del dueno, por
// eso solo se acepta remoteJidAlt. Devuelve digitos o null.
function findAltPhoneDigits(chatRow, records) {
  const scanKey = (key) => {
    if (!key || typeof key !== 'object') return null;
    const alt = phoneDigitsFromJidish(key.remoteJidAlt);
    if (alt) return alt;
    if (key.fromMe !== true) {
      const sender = phoneDigitsFromJidish(key.senderPn) || phoneDigitsFromJidish(key.participantPn);
      if (sender) return sender;
      if (key.participant && key.participant !== key.remoteJid) {
        const part = phoneDigitsFromJidish(key.participant);
        if (part) return part;
      }
    }
    return null;
  };
  if (chatRow && typeof chatRow === 'object') {
    const direct =
      phoneDigitsFromJidish(chatRow.remoteJidAlt) ||
      phoneDigitsFromJidish(chatRow.phoneNumber) ||
      scanKey(chatRow.lastMessage && chatRow.lastMessage.key);
    if (direct) return direct;
  }
  for (const rec of records || []) {
    if (!rec) continue;
    const hit = scanKey(rec.key) || phoneDigitsFromJidish(rec.remoteJidAlt) || scanKey(rec);
    if (hit) return hit;
  }
  return null;
}

function unwrapMessage(raw) {
  let current = raw && typeof raw === 'object' ? raw : null;
  for (let i = 0; i < 5 && current && typeof current === 'object'; i += 1) {
    if (current.ephemeralMessage && current.ephemeralMessage.message) {
      current = current.ephemeralMessage.message;
      continue;
    }
    if (current.documentWithCaptionMessage && current.documentWithCaptionMessage.message) {
      current = current.documentWithCaptionMessage.message;
      continue;
    }
    if (current.editedMessage && current.editedMessage.message) {
      current = current.editedMessage.message;
      continue;
    }
    if (current.ptvMessage) {
      current = { videoMessage: current.ptvMessage };
      break;
    }
    break;
  }
  return current;
}

function ackStatusFromRecord(record) {
  if (!record || typeof record !== 'object') return null;
  const sources = [];
  if (Array.isArray(record.MessageUpdate)) sources.push(...record.MessageUpdate);
  else if (record.MessageUpdate && typeof record.MessageUpdate === 'object') sources.push(record.MessageUpdate);
  if (record.status !== undefined) sources.push({ status: record.status });
  if (record.update && record.update.status !== undefined) sources.push(record.update);
  let best = null;
  for (const item of sources) {
    if (!item || typeof item !== 'object') continue;
    const raw = item.status !== undefined ? item.status : item.update && item.update.status;
    const name = typeof raw === 'number' ? ACK_NAMES_BY_INDEX[raw] : String(raw || '').toUpperCase();
    const st = ACK_BY_NAME[name] || null;
    if (!st) continue;
    if (!best || (STATUS_RANK[st] || 0) > (STATUS_RANK[best] || 0)) best = st;
  }
  return best;
}

function hashId(parts) {
  return crypto.createHash('sha1').update(JSON.stringify(parts)).digest('hex').slice(0, 24);
}

function extractContactText(m) {
  const single = m.contactMessage;
  if (single) {
    const name = single.displayName || single.vcard && (single.vcard.match(/FN:(.+)/) || [])[1];
    return `👤 Contacto: ${String(name || '').trim() || 'sin nombre'}`.slice(0, 500);
  }
  const many = m.contactsArrayMessage;
  if (many) {
    const names = (many.contacts || [])
      .map((c) => c && (c.displayName || c.vcard && (c.vcard.match(/FN:(.+)/) || [])[1]))
      .filter(Boolean)
      .slice(0, 10);
    const label = names.length ? names.join(', ') : `${(many.contacts || []).length} contactos`;
    return `👤 Contacto: ${label}`.slice(0, 500);
  }
  return null;
}

// Traduce un registro crudo de /chat/findMessages a los datos que se guardan
// en `messages`. Devuelve null para eventos que no son mensajes visibles
// (protocolo, reacciones, vacios) y para "ver una vez" conserva solo la marca.
function buildMessageFromRecord(record, ts) {
  if (!record || typeof record !== 'object') return null;
  const key = record.key && typeof record.key === 'object' ? record.key : {};
  const direction = key.fromMe === true || record.fromMe === true ? 'OUTBOUND' : 'INBOUND';
  const remoteJid = normalizeJid(key.remoteJid || record.remoteJid || null);
  const rawMessage = record.message && typeof record.message === 'object' ? record.message : null;
  if (!rawMessage) return null;

  const keyId = key.id || (typeof record.id === 'string' && !/^\d+$/.test(record.id) ? record.id : null);
  const externalMessageId = keyId
    ? String(keyId).slice(0, 180)
    : `sync:${remoteJid || 'chat'}:${hashId([remoteJid, ts || 0, direction, record.messageType || '', JSON.stringify(rawMessage).slice(0, 180)])}`;

  // "Ver una vez": se registra el aviso sin descargar ni guardar el archivo.
  const viewOnce = eventParser.findViewOnce(rawMessage);
  if (viewOnce) {
    return {
      externalMessageId,
      direction,
      messageType: 'OTHER',
      mediaKind: 'VIEW_ONCE',
      content: null,
      media: null,
      mediaMeta: {
        viewOnce: true,
        subtype: viewOnce.subtype || 'OTHER',
        wrapper: viewOnce.wrapper || null,
      },
      status: direction === 'OUTBOUND' ? ackStatusFromRecord(record) || 'SENT' : 'DELIVERED',
    };
  }

  const m = unwrapMessage(rawMessage);
  if (!m || typeof m !== 'object') return null;
  if (m.protocolMessage || m.reactionMessage || m.encReactionMessage) return null;
  if (m.senderKeyDistributionMessage && Object.keys(m).length <= 2) return null;

  const text = eventParser.extractTextContent(m);
  const caption = typeof text === 'string' && text.trim() ? text : null;

  let mediaKind = null;
  let messageType = 'TEXT';
  let content = caption;
  let mediaMeta = null;

  if (m.imageMessage) {
    mediaKind = 'IMAGE';
    messageType = 'IMAGE';
  } else if (m.audioMessage) {
    mediaKind = 'AUDIO';
    messageType = 'AUDIO';
  } else if (m.videoMessage) {
    mediaKind = 'VIDEO';
    messageType = 'VIDEO';
  } else if (m.stickerMessage) {
    mediaKind = 'STICKER';
    messageType = 'OTHER';
  } else if (m.documentMessage) {
    mediaKind = 'DOCUMENT';
    messageType = 'DOCUMENT';
    if (!content && m.documentMessage.fileName) content = null;
  } else if (m.locationMessage) {
    messageType = 'LOCATION';
    const loc = m.locationMessage;
    content =
      [loc.name, loc.address].filter(Boolean).join(' — ').trim() ||
      (loc.degreesLatitude !== undefined && loc.degreesLongitude !== undefined
        ? `${loc.degreesLatitude}, ${loc.degreesLongitude}`
        : null);
  } else if (m.contactMessage || m.contactsArrayMessage) {
    messageType = 'OTHER';
    content = extractContactText(m) || caption;
  } else if (m.pollCreationMessage || m.pollCreationMessageV2 || m.pollCreationMessageV3) {
    messageType = 'OTHER';
    const poll = m.pollCreationMessage || m.pollCreationMessageV2 || m.pollCreationMessageV3;
    content = `📊 ${String((poll && poll.name) || 'Encuesta').trim()}`.slice(0, 500);
  } else if (m.eventMessage) {
    messageType = 'OTHER';
    content = `📅 ${String((m.eventMessage && m.eventMessage.name) || 'Evento').trim()}`.slice(0, 500);
  } else if (m.conversation || m.extendedTextMessage) {
    messageType = 'TEXT';
  } else {
    // Mensajes sin texto ni multimedia conocida (protocolo, sistema, etc.):
    // no se inventan burbujas vacias.
    return null;
  }

  let media = null;
  if (mediaKind && MEDIA_KINDS.includes(mediaKind)) {
    media = mediaService.extractMedia(m);
    const rawMime =
      (m.imageMessage && m.imageMessage.mimetype) ||
      (m.audioMessage && m.audioMessage.mimetype) ||
      (m.videoMessage && m.videoMessage.mimetype) ||
      (m.stickerMessage && m.stickerMessage.mimetype) ||
      (m.documentMessage && m.documentMessage.mimetype) ||
      null;
    if (media) {
      if (!media.mimetype && rawMime) media.mimetype = rawMime;
      if (!media.mimetype) media.mimetype = DEFAULT_MIME[mediaKind] || null;
      mediaMeta = {
        seconds: media.seconds || null,
        fileName: media.fileName || null,
        fileLength: media.fileLength || null,
      };
    } else {
      // Sin URL/mediaKey (o no descargable): se guarda el tipo y el MIME para
      // que el panel pueda pedir el archivo a Evolution de forma perezosa.
      media = { kind: mediaKind, mimetype: rawMime || DEFAULT_MIME[mediaKind] || null };
      mediaMeta = m.documentMessage && m.documentMessage.fileName
        ? { fileName: m.documentMessage.fileName }
        : null;
    }
  }

  return {
    externalMessageId,
    direction,
    messageType,
    mediaKind,
    content: content || null,
    media,
    mediaMeta,
    status: direction === 'OUTBOUND' ? ackStatusFromRecord(record) || 'SENT' : 'DELIVERED',
    unwrapped: m,
  };
}

function parseEvolutionMedia(data) {
  if (!data || typeof data !== 'object') return null;
  const raw = data.base64 || data.buffer || (data.data && data.data.base64) || null;
  if (!raw) return null;
  if (Buffer.isBuffer(raw)) return raw;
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

// Descarga best-effort del archivo durante la importacion: primero intenta el
// CDN con la mediaKey (sin depender de Evolution), y si falla pide a Evolution
// que lo desencripte con la sesion viva. Si ambos fallan, el mensaje queda sin
// bytes y /api/messages/:id/media lo reintenta cuando el operador lo abre.
async function downloadMediaForRecord({ built, jid, deadline }) {
  if (built.media && built.media.url && built.media.mediaKey) {
    try {
      const decrypted = await mediaService.decryptMedia({
        kind: built.mediaKind,
        url: built.media.url,
        mediaKey: built.media.mediaKey,
      });
      if (decrypted && Buffer.isBuffer(decrypted.buffer) && decrypted.buffer.length) {
        return { buffer: decrypted.buffer, mimetype: built.media.mimetype || null };
      }
    } catch (err) {
      /* se intenta con Evolution */
    }
  }
  if (typeof evolutionService.getBase64FromMediaMessage === 'function' && Date.now() < deadline - 300) {
    try {
      const data = await evolutionService.getBase64FromMediaMessage({
        key: {
          id: built.externalMessageId,
          remoteJid: jid,
          fromMe: built.direction === 'OUTBOUND',
        },
        message: built.unwrapped || undefined,
        timeoutMs: clamp(deadline - Date.now(), 2000, 15000),
      });
      const buffer = parseEvolutionMedia(data);
      if (buffer && buffer.length && buffer.length <= MAX_MEDIA_BYTES) {
        return { buffer, mimetype: (data && data.mimetype) || (built.media && built.media.mimetype) || null };
      }
    } catch (err) {
      /* archivo no disponible: se reintenta perezosamente en /media */
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Cursor / pase de sincronizacion
// ---------------------------------------------------------------------------
function normalizeCursor(raw) {
  const c = raw && typeof raw === 'object' ? raw : {};
  const jids = Array.isArray(c.jids) ? c.jids.map(normalizeJid).filter(isSyncableJid) : [];
  return {
    v: 1,
    phase: c.phase === 'incremental' ? 'incremental' : 'initial',
    jids,
    index: Math.max(parseInt(c.index, 10) || 0, 0),
    done: c.done && typeof c.done === 'object' ? { ...c.done } : {},
    failures: c.failures && typeof c.failures === 'object' ? { ...c.failures } : {},
    retry: c.retry && typeof c.retry === 'object' ? { ...c.retry } : {},
    total: Number(c.total) || jids.length,
    completed: c.completed === true,
    startedAt: Number(c.startedAt) || Date.now(),
    sinceTs: typeof c.sinceTs === 'number' ? c.sinceTs : null,
    messages: Number(c.messages) || 0,
    meta: c.meta && typeof c.meta === 'object' ? { ...c.meta } : {},
  };
}

function canResume(cursor) {
  return Boolean(
    cursor &&
      cursor.completed !== true &&
      Array.isArray(cursor.jids) &&
      cursor.jids.length > 0 &&
      Number(cursor.index || 0) < cursor.jids.length
  );
}

async function buildPass({ session, phase, prevCursor, opts, deadline, ctx }) {
  const prevDone = prevCursor && prevCursor.done && typeof prevCursor.done === 'object' ? prevCursor.done : {};
  const prevRetry =
    prevCursor && prevCursor.retry && typeof prevCursor.retry === 'object' ? prevCursor.retry : {};

  // Contactos: solo en el pase inicial (enriquece nombres/fotos). Nunca frena
  // la sincronizacion si el proveedor no los devuelve.
  let contacts = [];
  if (phase === 'initial' && typeof evolutionService.findContacts === 'function') {
    try {
      contacts = await evolutionService.findContacts({
        timeoutMs: clamp(deadline - Date.now(), 2000, 15000),
      });
    } catch (err) {
      logger.warn({ err: err.message }, 'No se pudieron leer los contactos de Evolution API');
    }
  }
  ctx.contactMap = buildContactMap(contacts);

  const chatRows = await evolutionService.findChats({
    timeoutMs: clamp(deadline - Date.now(), 2000, 15000),
  });
  let chats = extractChats(chatRows);

  const retry = {};
  for (const [jid, flag] of Object.entries(prevRetry)) {
    if (flag === true && isSyncableJid(jid)) retry[normalizeJid(jid)] = true;
  }

  const sinceTs = phase === 'incremental' ? Date.now() : null;
  if (phase === 'incremental') {
    const base = sinceTs;
    chats = chats.filter(
      (c) => retry[c.jid] === true || !c.lastTs || c.lastTs > base - OVERLAP_MS
    );
  }
  const known = new Set(chats.map((c) => c.jid));
  for (const jid of Object.keys(retry)) {
    if (!known.has(jid)) {
      chats.push({
        jid,
        lastTs: Number(prevDone[jid]) || sinceTs || 0,
        pushName: null,
        avatar: null,
        row: null,
      });
    }
  }

  const explicitCap = parseInt(opts.maxChats, 10);
  if (phase === 'initial') {
    const cap = Number.isFinite(explicitCap) && explicitCap > 0 ? clamp(explicitCap, 1, 500) : INITIAL_CHAT_CAP;
    if (chats.length > cap) chats = chats.slice(0, cap);
  } else if (Number.isFinite(explicitCap) && explicitCap > 0 && chats.length > explicitCap) {
    chats = chats.slice(0, clamp(explicitCap, 1, 500));
  }

  const cursor = {
    v: 1,
    phase,
    jids: chats.map((c) => c.jid),
    index: 0,
    done: { ...prevDone },
    failures: {},
    retry,
    total: chats.length,
    completed: false,
    startedAt: Date.now(),
    sinceTs,
    messages: 0,
    meta: {},
  };
  for (const c of chats) {
    cursor.meta[c.jid] = {
      lastTs: Number(c.lastTs) || 0,
      name: c.pushName || null,
      avatar: c.avatar || null,
    };
  }
  return cursor;
}

// ---------------------------------------------------------------------------
// Procesamiento de un chat
// ---------------------------------------------------------------------------
async function processChat({ session, chat, phase, cursor, opts, deadline, ctx }) {
  const jid = chat.jid;
  const isInitial = phase === 'initial';
  const rawCap = parseInt(opts.maxMessagesPerChat, 10);
  const cap = isInitial
    ? Number.isFinite(rawCap) && rawCap > 0
      ? clamp(rawCap, 10, 1000)
      : INITIAL_MSG_LIMIT
    : Number.isFinite(rawCap) && rawCap > 0
      ? clamp(rawCap, 50, 2000)
      : INCREMENTAL_MSG_LIMIT;
  const maxPages = Math.max(1, Math.ceil(cap / PAGE_SIZE));
  const prevWatermark = Number(cursor.done[jid]) || 0;
  const passStart = typeof cursor.sinceTs === 'number' ? cursor.sinceTs : Date.now();
  const cutoff = isInitial
    ? 0
    : Math.max(0, Math.min(passStart, prevWatermark || passStart) - OVERLAP_MS);

  // 1) Leer paginas (Evolution devuelve los mensajes mas nuevos primero).
  const records = [];
  let reachedCutoff = false;
  for (let page = 1; page <= maxPages; page += 1) {
    if (Date.now() > deadline) return { interrupted: true };
    const res = await evolutionService.findMessages(jid, {
      page,
      offset: PAGE_SIZE,
      timeoutMs: clamp(deadline - Date.now(), 2000, 15000),
    });
    const pageRecords = res && Array.isArray(res.records) ? res.records : [];
    if (!pageRecords.length) break;
    const sorted = pageRecords.slice().sort((a, b) => timestampMsOf(b) - timestampMsOf(a));
    for (const rec of sorted) {
      const ts = timestampMsOf(rec);
      if (cutoff > 0 && ts > 0 && ts < cutoff) {
        reachedCutoff = true;
        break;
      }
      records.push(rec);
      if (records.length >= cap) break;
    }
    if (reachedCutoff || records.length >= cap) break;
    const totalPages = Number(res && res.pages) || 1;
    if (page >= totalPages) break;
    if (pageRecords.length < PAGE_SIZE) break;
  }

  // 2) Resolver cliente (telefono o @lid) sin duplicar contactos.
  const isLid = /@lid$/i.test(jid);
  let customer = null;
  let phoneDigits = jidDigits(jid);
  if (isLid) {
    if (typeof customerModel.findByRemoteJid === 'function') {
      customer = await customerModel.findByRemoteJid(jid).catch(() => null);
    }
    if (!customer) {
      const alt = findAltPhoneDigits(chat.row, records);
      if (alt) phoneDigits = alt;
    }
  }
  if (!customer && !phoneDigits) {
    // No es un JID de telefono/LID valido: se omite sin romper el pase.
    return { skipped: true };
  }

  // Nombre/foto: chat.pushName + agenda (findContacts) + perfil publico.
  const contactInfo =
    (phoneDigits && ctx.contactMap.get(phoneDigits)) ||
    ctx.contactMap.get(jid) ||
    (chat.row && chat.row.remoteJid && ctx.contactMap.get(normalizeJid(chat.row.remoteJid))) ||
    null;
  let desiredName = pickUsableName([chat.pushName, contactInfo && contactInfo.name]);
  let desiredAvatar = chat.avatar || (contactInfo && contactInfo.avatar) || null;

  if (!customer) {
    const remoteToStore = isLid ? jid : null;
    customer = await customerModel.findOrCreateByPhone(phoneDigits, desiredName, remoteToStore);
  }
  if (!customer) throw new Error('No se pudo identificar al cliente del chat');

  if (!desiredName && !isUsableName(customer.name) && ctx.profiles < ctx.profileBudget && Date.now() < deadline - 1500) {
    if (typeof evolutionService.fetchProfile === 'function') {
      ctx.profiles += 1;
      try {
        const profile = await evolutionService.fetchProfile(jid);
        desiredName = pickUsableName([
          profile && profile.name,
          profile && profile.pushName,
          profile && profile.notify,
          profile && profile.verifiedName,
        ]);
        if (!desiredAvatar && profile) desiredAvatar = profile.picture || profile.profilePicUrl || null;
      } catch (err) {
        /* perfil no disponible */
      }
    }
  }
  if (!desiredAvatar && !customer.avatar_url && ctx.avatars < ctx.avatarBudget && Date.now() < deadline - 1500) {
    if (typeof evolutionService.fetchProfilePicture === 'function') {
      ctx.avatars += 1;
      try {
        const picture = await evolutionService.fetchProfilePicture(jid);
        if (typeof picture === 'string' && /^https?:\/\//i.test(picture)) desiredAvatar = picture;
      } catch (err) {
        /* foto no disponible */
      }
    }
  }

  const fillName = !isUsableName(customer.name) && isUsableName(desiredName);
  const avatarChanged = Boolean(desiredAvatar) && desiredAvatar !== customer.avatar_url;
  const jidChanged = Boolean(isLid && jid && customer.remote_jid !== jid);
  if (typeof customerModel.updateContactProfile === 'function' && (fillName || avatarChanged || jidChanged)) {
    try {
      const updated = await customerModel.updateContactProfile(customer.id, {
        name: fillName ? desiredName : null,
        avatarUrl: avatarChanged ? desiredAvatar : null,
        remoteJid: jidChanged ? jid : null,
        fillName,
      });
      if (updated) customer = updated;
    } catch (err) {
      logger.warn({ err: err.message, customerId: customer.id }, 'No se pudo actualizar el perfil del contacto');
    }
  }

  // 3) Importar mensajes: dedupe antes de crear, conversacion solo si hay
  //    al menos un mensaje nuevo, sin disparar reglas/IA.
  let conv = null;
  let inserted = 0;
  let maxTs = 0;
  for (const rec of records) {
    if (Date.now() > deadline) return { interrupted: true };
    const ts = timestampMsOf(rec);
    const built = buildMessageFromRecord(rec, ts);
    if (!built) continue;
    if (cutoff > 0 && ts > 0 && ts < cutoff) continue;

    const existing = await messageModel.findByExternalId(built.externalMessageId);
    if (existing) {
      // Si el mensaje ya existia por webhook, solo se pone al dia su ACK.
      if (
        existing.direction === 'OUTBOUND' &&
        built.status &&
        existing.status !== built.status &&
        typeof messageModel.updateStatusByExternalId === 'function'
      ) {
        try {
          await messageModel.updateStatusByExternalId(built.externalMessageId, built.status);
        } catch (err) {
          /* el siguiente pase lo reintenta */
        }
      }
      if (ts) maxTs = Math.max(maxTs, ts);
      continue;
    }

    if (!conv) {
      const cacheKey = `${session.id}:${customer.id}`;
      conv = ctx.convCache.get(cacheKey) || null;
      if (!conv) {
        conv = await conversationModel.findOrCreateOpenByCustomer(customer.id, session.id);
        if (conv) ctx.convCache.set(cacheKey, conv);
      }
    }
    if (!conv || !conv.id) throw new Error('No se pudo abrir la conversacion del cliente');

    let mediaData = null;
    let mediaMime = built.media && built.media.mimetype ? built.media.mimetype : null;
    if (
      built.mediaKind &&
      MEDIA_KINDS.includes(built.mediaKind) &&
      ctx.mediaDownloads < ctx.mediaBudget &&
      Date.now() < deadline - 400
    ) {
      ctx.mediaDownloads += 1;
      const downloaded = await downloadMediaForRecord({ built, jid, deadline });
      if (downloaded) {
        mediaData = downloaded.buffer;
        if (downloaded.mimetype) mediaMime = downloaded.mimetype;
      }
    }

    const createdAtIso = ts ? new Date(ts).toISOString() : null;
    const mediaObj =
      built.mediaKind && MEDIA_KINDS.includes(built.mediaKind)
        ? {
            kind: built.mediaKind,
            url: (built.media && built.media.url) || null,
            mediaKey: (built.media && built.media.mediaKey) || null,
            mimetype: mediaMime || DEFAULT_MIME[built.mediaKind] || null,
          }
        : null;

    const created = await messageModel.create({
      conversationId: conv.id,
      customerId: customer.id,
      direction: built.direction,
      messageType: built.messageType,
      content: built.content,
      externalMessageId: built.externalMessageId,
      status: built.status || (built.direction === 'OUTBOUND' ? 'SENT' : 'DELIVERED'),
      media: mediaObj,
      mediaData,
      mediaKind: built.mediaKind || null,
      mediaMeta: built.mediaMeta || null,
      createdAt: createdAtIso,
      sentAt: built.direction === 'OUTBOUND' ? createdAtIso : null,
    });
    if (created && created.id) {
      inserted += 1;
      ctx.inserted += 1;
      if (ts) maxTs = Math.max(maxTs, ts);
    }
  }

  // 4) Marcas de tiempo reales (solo avanzan) al terminar el chat.
  if (inserted > 0 && conv) {
    const at = new Date(maxTs || Date.now()).toISOString();
    if (typeof conversationModel.touchLastMessageAt === 'function') {
      try {
        await conversationModel.touchLastMessageAt(conv.id, at);
      } catch (err) {
        /* no critico */
      }
    }
    if (typeof customerModel.touchLastMessageAt === 'function') {
      try {
        await customerModel.touchLastMessageAt(customer.id, at);
      } catch (err) {
        /* no critico */
      }
    }
  }

  // 5) Watermark del chat (solo si se proceso completo, no interrumpido).
  let nextWatermark = Math.max(prevWatermark, maxTs || 0);
  if (isInitial) nextWatermark = Math.max(nextWatermark, Number(chat.lastTs) || 0);
  cursor.done[jid] = nextWatermark;
  delete cursor.retry[jid];
  delete cursor.failures[jid];
  return { inserted, existing: 0, conversationId: conv ? conv.id : null, customerId: customer.id };
}

async function persistProgress(sessionId, cursor) {
  try {
    await whatsappSessionModel.saveSyncProgress(sessionId, {
      status: 'RUNNING',
      cursor,
      totalChats: cursor.total,
      doneChats: cursor.index,
    });
  } catch (err) {
    logger.warn({ err: err.message }, 'No se pudo guardar el avance de la sincronizacion de chats');
  }
}

// ---------------------------------------------------------------------------
// API publica
// ---------------------------------------------------------------------------
// Decide si toca sincronizar y, si es asi, toma el lock y ejecuta un tramo
// acotado por `budgetMs`. Siempre devuelve el estado de sincronizacion.
async function maybeSync(session, opts = {}) {
  if (!session || !session.id) return idleState();
  let row = session;
  try {
    row = (await whatsappSessionModel.findById(session.id)) || session;
  } catch (err) {
    row = session;
  }
  if (!row || row.status !== 'CONNECTED') return stateFromSession(row);

  const now = Date.now();
  const budgetMs = clamp(parseInt(opts.budgetMs, 10) || 6000, 1500, 45000);
  const source = opts.source || 'auto';
  const force = opts.force === true;
  const syncStatus = row.sync_status || 'IDLE';
  const staleMs = STALE_LOCK_SECONDS * 1000;
  const startedMs = row.sync_started_at ? new Date(row.sync_started_at).getTime() : 0;
  const runningFresh = syncStatus === 'RUNNING' && startedMs > 0 && now - startedMs < staleMs;
  if (runningFresh) return stateFromSession(row);

  const lastMs = row.last_sync_at ? new Date(row.last_sync_at).getTime() : 0;
  const due =
    force ||
    !row.initial_sync_at ||
    syncStatus === 'PARTIAL' ||
    !row.last_sync_at ||
    now - lastMs >= SYNC_INTERVAL_MS;
  if (!due) return stateFromSession(row);

  let claimed = null;
  try {
    claimed = await whatsappSessionModel.claimSync(row.id, STALE_LOCK_SECONDS);
  } catch (err) {
    logger.warn({ err: err.message, sessionId: row.id }, 'No se pudo tomar el lock de sincronizacion');
    return stateFromSession(row);
  }
  if (!claimed) {
    try {
      const fresh = await whatsappSessionModel.findById(row.id);
      return stateFromSession(fresh || row);
    } catch (err) {
      return stateFromSession(row);
    }
  }

  const startedAt = Date.now();
  const deadline = startedAt + Math.max(budgetMs - 900, 800);
  const ctx = {
    deadline,
    mediaDownloads: 0,
    mediaBudget: MEDIA_DOWNLOAD_BUDGET,
    avatars: 0,
    avatarBudget: AVATAR_BUDGET,
    profiles: 0,
    profileBudget: PROFILE_BUDGET,
    contactMap: new Map(),
    convCache: new Map(),
    inserted: 0,
  };

  await safeLog({
    eventType: 'chat_sync_started',
    level: 'INFO',
    message: `Sincronizacion de chats iniciada (${source})`,
    metadata: { session_id: row.id, source, budget_ms: budgetMs, force },
  });

  const prevCursor =
    row.sync_cursor && typeof row.sync_cursor === 'object' ? row.sync_cursor : null;
  let cursor = null;
  let phase = null;
  let status = 'DONE';
  let errorMsg = null;
  let released = null;

  try {
    if (canResume(prevCursor)) {
      // Reanuda el pase incompleto exactamente donde quedo (mismo phase/jids).
      cursor = normalizeCursor(prevCursor);
      phase = cursor.phase;
    } else {
      const requested = opts.mode === 'initial' || opts.mode === 'incremental' ? opts.mode : null;
      phase = requested || (!row.initial_sync_at ? 'initial' : 'incremental');
      cursor = await buildPass({
        session: row,
        phase,
        prevCursor,
        opts,
        deadline,
        ctx,
      });
    }

    while (cursor.index < cursor.jids.length) {
      if (Date.now() > deadline) {
        status = 'PARTIAL';
        break;
      }
      const jid = cursor.jids[cursor.index];
      const meta = (cursor.meta && cursor.meta[jid]) || { lastTs: 0, name: null, avatar: null };
      const chat = {
        jid,
        lastTs: Number(meta.lastTs) || 0,
        pushName: meta.name || null,
        avatar: meta.avatar || null,
        row: null,
      };

      // Incremental: si el chat no tuvo actividad desde el pase anterior y no
      // esta marcado para reintento, no hace falta pedir sus mensajes.
      if (
        phase === 'incremental' &&
        cursor.retry[jid] !== true &&
        typeof cursor.sinceTs === 'number' &&
        chat.lastTs > 0 &&
        chat.lastTs <= cursor.sinceTs - OVERLAP_MS
      ) {
        cursor.done[jid] = Math.max(Number(cursor.done[jid]) || 0, chat.lastTs, cursor.sinceTs);
        cursor.index += 1;
        continue;
      }

      let outcome;
      try {
        outcome = await processChat({ session: row, chat, phase, cursor, opts, deadline, ctx });
      } catch (err) {
        cursor.failures[jid] = (Number(cursor.failures[jid]) || 0) + 1;
        if (cursor.failures[jid] >= MAX_FAILURES) {
          delete cursor.retry[jid];
          const prevDone = Number(cursor.done[jid]) || 0;
          cursor.done[jid] = Math.max(prevDone, chat.lastTs || 0, Date.now());
          logger.warn(
            { jid, attempts: cursor.failures[jid], err: err.message },
            'Chat omitido tras varios fallos de sincronizacion'
          );
        } else {
          cursor.retry[jid] = true;
        }
        cursor.index += 1;
        await persistProgress(row.id, cursor);
        continue;
      }

      if (outcome && outcome.interrupted) {
        status = 'PARTIAL';
        break;
      }
      cursor.index += 1;
      if (outcome && outcome.inserted) cursor.messages = (Number(cursor.messages) || 0) + outcome.inserted;
      await persistProgress(row.id, cursor);
    }

    const retryLeft = Object.keys(cursor.retry).filter((jid) => cursor.retry[jid] === true);
    if (status === 'PARTIAL' || cursor.index < cursor.jids.length) {
      status = 'PARTIAL';
      cursor.completed = false;
    } else if (retryLeft.length > 0) {
      // El pase recorrio todos los chats pero algunos fallaron: se reintentan
      // solo esos en la siguiente invocacion (sin repetir todo el listado).
      status = 'PARTIAL';
      cursor.jids = retryLeft;
      cursor.index = 0;
      cursor.total = retryLeft.length;
      cursor.completed = false;
      const keep = {};
      for (const jid of retryLeft) if (cursor.meta[jid]) keep[jid] = cursor.meta[jid];
      cursor.meta = keep;
    } else {
      status = 'DONE';
      cursor.completed = true;
    }

    const definitiveFailures = Object.values(cursor.failures || {}).filter((n) => Number(n) >= MAX_FAILURES).length;
    if (definitiveFailures > 0) {
      errorMsg = `${definitiveFailures} chat(s) no se pudieron sincronizar tras ${MAX_FAILURES} intentos`;
    } else if (status === 'PARTIAL' && retryLeft.length > 0) {
      errorMsg = `${retryLeft.length} chat(s) quedaron pendientes para el siguiente intento`;
    }
  } catch (err) {
    status = 'ERROR';
    errorMsg = String(err && err.message ? err.message : err).slice(0, 300);
    if (!cursor) cursor = prevCursor;
    logger.warn({ err: err.message, sessionId: row.id, source }, 'Fallo la sincronizacion de chats con WhatsApp');
  }

  const initialDone = phase === 'initial' && status === 'DONE';
  try {
    released = await whatsappSessionModel.releaseSync(row.id, {
      status,
      error: errorMsg,
      cursor,
      totalChats: cursor ? cursor.total : Number(row.sync_total_chats) || 0,
      doneChats: cursor ? cursor.index : Number(row.sync_done_chats) || 0,
      initial: initialDone,
    });
  } catch (err) {
    logger.warn({ err: err.message, sessionId: row.id }, 'No se pudo cerrar el estado de sincronizacion');
  }

  const finalState = stateFromSession(
    released || {
      ...row,
      sync_status: status,
      sync_error: errorMsg,
      sync_cursor: cursor || row.sync_cursor || null,
      sync_total_chats: cursor ? cursor.total : row.sync_total_chats,
      sync_done_chats: cursor ? cursor.index : row.sync_done_chats,
      initial_sync_at: initialDone ? row.initial_sync_at || new Date().toISOString() : row.initial_sync_at,
      last_sync_at: new Date().toISOString(),
      sync_started_at: new Date(startedAt).toISOString(),
      sync_finished_at: new Date().toISOString(),
    }
  );

  const elapsed = Date.now() - startedAt;
  if (status === 'ERROR') {
    await safeLog({
      eventType: 'chat_sync_error',
      level: 'WARN',
      message: `Error sincronizando chats: ${errorMsg || 'desconocido'}`,
      metadata: { session_id: row.id, source, phase, elapsed_ms: elapsed },
    });
  } else {
    await safeLog({
      eventType: 'chat_sync_done',
      level: status === 'PARTIAL' ? 'WARN' : 'INFO',
      message:
        status === 'PARTIAL'
          ? `Sincronizacion de chats parcial (${finalState.done_chats}/${finalState.total_chats} chats, ${cursor ? cursor.messages : 0} mensajes nuevos)`
          : `Sincronizacion de chats completada (${finalState.total_chats} chats, ${cursor ? cursor.messages : 0} mensajes nuevos)`,
      metadata: {
        session_id: row.id,
        source,
        phase,
        status,
        total_chats: finalState.total_chats,
        done_chats: finalState.done_chats,
        inserted: ctx.inserted,
        media_downloads: ctx.mediaDownloads,
        elapsed_ms: elapsed,
        error: errorMsg || null,
      },
    });
  }
  return finalState;
}

// Sincronizacion manual (POST /api/instance/sync): fuerza la ejecucion aunque
// la ultima haya sido hace menos de 60 s; respeta el lock y el presupuesto.
async function syncNow(session, opts = {}) {
  return maybeSync(session, { ...opts, force: true, source: opts.source || 'manual' });
}

function getState(session) {
  return stateFromSession(session);
}

module.exports = {
  maybeSync,
  syncNow,
  getState,
  idleState,
  // Exportados solo para pruebas unitarias de las reglas de interpretacion.
  _internals: {
    normalizeJid,
    isSyncableJid,
    jidDigits,
    timestampMsOf,
    chatLastTs,
    extractChats,
    buildContactMap,
    findAltPhoneDigits,
    unwrapMessage,
    ackStatusFromRecord,
    buildMessageFromRecord,
    parseEvolutionMedia,
    normalizeCursor,
    canResume,
    stateFromSession,
    INITIAL_CHAT_CAP,
    INITIAL_MSG_LIMIT,
    INCREMENTAL_MSG_LIMIT,
    SYNC_INTERVAL_MS,
    OVERLAP_MS,
    MAX_FAILURES,
  },
};
