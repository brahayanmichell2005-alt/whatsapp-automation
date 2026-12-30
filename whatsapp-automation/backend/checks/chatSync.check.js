// Verifica la sincronizacion del Chat en Vivo con el historial real de
// WhatsApp (chatSync.service): interpretacion de registros de Evolution,
// importacion idempotente sin duplicar contactos/mensajes, reanudacion por
// presupuesto (PARTIAL -> DONE), lock, respeto de sesion CONNECTED, y los
// contratos de backend/frontend que la conectan al panel.
//
// Ejecutar:  npm run check

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setEnv, load, inject, SRC } = require('./_harness');

const REPO = path.resolve(SRC, '..', '..');
const readSource = (rel) => fs.readFileSync(path.join(REPO, rel), 'utf8');

const ENV = {
  DATABASE_URL: 'postgresql://check:check@127.0.0.1:5432/check',
  NODE_ENV: 'test',
  EVOLUTION_INSTANCE: 'whatsapp-bot',
};

function functionBody(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `no se encontro la funcion ${name}`);
  // 1) Saltar la lista de parametros balanceando parentesis (puede traer
  //    valores por defecto con llaves como `options = {}`).
  let i = source.indexOf('(', start);
  let parens = 0;
  for (; i < source.length; i += 1) {
    if (source[i] === '(') parens += 1;
    else if (source[i] === ')') {
      parens -= 1;
      if (parens === 0) break;
    }
  }
  // 2) Balancear las llaves del cuerpo desde la primera que sigue a los parametros.
  let depth = 0;
  let started = false;
  for (let j = i + 1; j < source.length; j += 1) {
    const ch = source[j];
    if (ch === '{') {
      depth += 1;
      started = true;
    } else if (ch === '}') {
      depth -= 1;
      if (started && depth === 0) return source.slice(start, j + 1);
    }
  }
  throw new Error(`no se pudo cerrar la funcion ${name}`);
}

// ---------------------------------------------------------------------------
// 1) Reglas de interpretacion de registros de Evolution/Baileys
// ---------------------------------------------------------------------------
function loadInternals() {
  setEnv(ENV);
  inject('services/evolution.service.js', {
    findChats: async () => [],
    findContacts: async () => [],
    findMessages: async () => ({ records: [], total: 0, pages: 0, page: 1 }),
  });
  inject('services/media.service.js', {
    extractMedia: extractMediaFake,
    decryptMedia: async () => null,
  });
  inject('models/whatsappSession.model.js', { findById: async () => null });
  inject('models/customer.model.js', {});
  inject('models/conversation.model.js', {});
  inject('models/message.model.js', {});
  inject('models/automationLog.model.js', { record: async () => ({}) });
  return load('services/chatSync.service.js')._internals;
}

function extractMediaFake(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const candidates = [
    ['AUDIO', raw.audioMessage],
    ['IMAGE', raw.imageMessage],
    ['STICKER', raw.stickerMessage],
    ['VIDEO', raw.videoMessage],
    ['DOCUMENT', raw.documentMessage],
  ];
  for (const [kind, m] of candidates) {
    if (!m) continue;
    if (m.viewOnce === true) return null;
    const key = m.mediaKey || m.mediakey || null;
    if (!m.url || !key) return null;
    return {
      kind,
      url: m.url,
      mediaKey: key,
      mimetype: m.mimetype || null,
      seconds: m.seconds || null,
      fileName: m.fileName || null,
      fileLength: m.fileLength || null,
    };
  }
  return null;
}

describe('chatSync: interpretacion de datos de Evolution/Baileys', () => {
  test('normalizeJid quita el sufijo de dispositivo y rechaza valores vacios', () => {
    const { normalizeJid, isSyncableJid, jidDigits } = loadInternals();
    assert.equal(normalizeJid('51999000111:12@s.whatsapp.net'), '51999000111@s.whatsapp.net');
    assert.equal(normalizeJid('  23030151516353@lid '), '23030151516353@lid');
    assert.equal(normalizeJid(''), null);
    assert.equal(normalizeJid(null), null);

    // Grupos, difusion y canales no son conversaciones 1:1 del chat en vivo.
    assert.equal(isSyncableJid('120363000000000000@g.us'), false);
    assert.equal(isSyncableJid('status@broadcast'), false);
    assert.equal(isSyncableJid('123456@newsletter'), false);
    assert.equal(isSyncableJid('51999000111@s.whatsapp.net'), true);
    assert.equal(isSyncableJid('51999000111@c.us'), true);
    assert.equal(isSyncableJid('23030151516353@lid'), true);

    assert.equal(jidDigits('51999000111:3@s.whatsapp.net'), '51999000111');
    assert.equal(jidDigits('abc@s.whatsapp.net'), null);
  });

  test('timestampMsOf entiende segundos, milisegundos, string, ISO, Date y Long de protobuf', () => {
    const { timestampMsOf } = loadInternals();
    assert.equal(timestampMsOf({ messageTimestamp: 1700000000 }), 1700000000000);
    assert.equal(timestampMsOf({ messageTimestamp: 1700000000000 }), 1700000000000);
    assert.equal(timestampMsOf({ messageTimestamp: '1700000000' }), 1700000000000);
    assert.equal(timestampMsOf({ timestamp: '2024-01-02T03:04:05.000Z' }), Date.parse('2024-01-02T03:04:05.000Z'));
    assert.equal(timestampMsOf({ timestamp: new Date('2024-01-02T03:04:05.000Z') }), Date.parse('2024-01-02T03:04:05.000Z'));
    // Long {low, high} en segundos: 1700000000 = high 0, low 1700000000
    assert.equal(timestampMsOf({ messageTimestamp: { low: 1700000000, high: 0 } }), 1700000000000);
    assert.equal(timestampMsOf({ messageTimestamp: { value: '1700000000' } }), 1700000000000);
    assert.equal(timestampMsOf({}), 0);
    assert.equal(timestampMsOf(null), 0);
  });

  test('extractChats ignora grupos/estados, deduplica por JID y ordena por ultima actividad', () => {
    const { extractChats } = loadInternals();
    const rows = [
      { remoteJid: '120363000000000000@g.us', lastMessage: { messageTimestamp: 9999999999 } },
      { remoteJid: 'status@broadcast', lastMessage: { messageTimestamp: 9999999998 } },
      { remoteJid: '51999000111@s.whatsapp.net', pushName: 'Ana', lastMessage: { messageTimestamp: 1000 } },
      { remoteJid: '51999000111:4@s.whatsapp.net', pushName: 'Ana Nueva', lastMessage: { messageTimestamp: 3000 } },
      { key: { remoteJid: '51944644742@c.us' }, conversationTimestamp: 2000 },
      { remoteJid: '51944644742@c.us', lastMessage: { messageTimestamp: 1500 } }, // mas viejo: se ignora
      { remoteJid: '23030151516353@lid', lastMessage: { messageTimestamp: '4000' } },
    ];
    const chats = extractChats(rows);
    assert.deepEqual(
      chats.map((c) => c.jid),
      ['23030151516353@lid', '51999000111@s.whatsapp.net', '51944644742@c.us']
    );
    assert.equal(chats[1].pushName, 'Ana Nueva');
    assert.equal(chats[1].lastTs, 3000000);
    assert.equal(chats[2].lastTs, 2000000);
  });

  test('findAltPhoneDigits resuelve el telefono real de un chat @lid sin confundirlo con el del dueno', () => {
    const { findAltPhoneDigits } = loadInternals();
    // remoteJidAlt en el chat
    assert.equal(findAltPhoneDigits({ remoteJidAlt: '51999000111@s.whatsapp.net' }, []), '51999000111');
    // senderPn en un mensaje entrante
    assert.equal(
      findAltPhoneDigits({}, [{ key: { remoteJid: '2303@lid', fromMe: false, senderPn: '51944644742@s.whatsapp.net' } }]),
      '51944644742'
    );
    // En fromMe, senderPn es el numero del dueno: se ignora; solo vale remoteJidAlt
    assert.equal(
      findAltPhoneDigits({}, [{ key: { remoteJid: '2303@lid', fromMe: true, senderPn: '51910989309@s.whatsapp.net' } }]),
      null
    );
    assert.equal(
      findAltPhoneDigits({}, [{ key: { remoteJid: '2303@lid', fromMe: true, senderPn: '51910989309@s.whatsapp.net', remoteJidAlt: '51944644742@s.whatsapp.net' } }]),
      '51944644742'
    );
    assert.equal(findAltPhoneDigits({}, [{ key: { remoteJid: '2303@lid' } }]), null);
  });

  test('ackStatusFromRecord traduce ACK numerico o por nombre y conserva el estado mas avanzado', () => {
    const { ackStatusFromRecord } = loadInternals();
    assert.equal(ackStatusFromRecord({ status: 0 }), 'FAILED');
    assert.equal(ackStatusFromRecord({ status: 2 }), 'SENT');
    assert.equal(ackStatusFromRecord({ status: 3 }), 'DELIVERED');
    assert.equal(ackStatusFromRecord({ status: 4 }), 'READ');
    assert.equal(ackStatusFromRecord({ status: 'PLAYED' }), 'READ');
    assert.equal(ackStatusFromRecord({ status: 'delivery_ack' }), 'DELIVERED');
    assert.equal(ackStatusFromRecord({ MessageUpdate: [{ status: 2 }, { status: 4 }, { status: 3 }] }), 'READ');
    assert.equal(ackStatusFromRecord({ update: { status: 3 } }), 'DELIVERED');
    assert.equal(ackStatusFromRecord({}), null);
    assert.equal(ackStatusFromRecord(null), null);
  });

  test('buildMessageFromRecord: texto, imagen, audio, sticker, documento, ubicacion, ver una vez y eventos ignorados', () => {
    const { buildMessageFromRecord } = loadInternals();

    const texto = buildMessageFromRecord(
      { key: { id: 'M1', remoteJid: '51999000111@s.whatsapp.net', fromMe: false }, message: { conversation: 'Hola' } },
      1000
    );
    assert.equal(texto.externalMessageId, 'M1');
    assert.equal(texto.direction, 'INBOUND');
    assert.equal(texto.messageType, 'TEXT');
    assert.equal(texto.content, 'Hola');
    assert.equal(texto.status, 'DELIVERED');
    assert.equal(texto.mediaKind, null);

    const saliente = buildMessageFromRecord(
      {
        key: { id: 'M2', remoteJid: '51999000111@s.whatsapp.net', fromMe: true },
        message: { extendedTextMessage: { text: 'Respuesta' } },
        MessageUpdate: [{ status: 4 }],
      },
      2000
    );
    assert.equal(saliente.direction, 'OUTBOUND');
    assert.equal(saliente.content, 'Respuesta');
    assert.equal(saliente.status, 'READ');

    const imagen = buildMessageFromRecord(
      {
        key: { id: 'M3', remoteJid: '51999000111@s.whatsapp.net' },
        message: {
          imageMessage: { caption: 'Mira esto', url: 'https://cdn.example/img', mediaKey: 'a2V5', mimetype: 'image/jpeg' },
        },
      },
      3000
    );
    assert.equal(imagen.mediaKind, 'IMAGE');
    assert.equal(imagen.messageType, 'IMAGE');
    assert.equal(imagen.content, 'Mira esto');
    assert.equal(imagen.media.url, 'https://cdn.example/img');
    assert.equal(imagen.media.mediaKey, 'a2V5');
    assert.equal(imagen.media.mimetype, 'image/jpeg');

    const audio = buildMessageFromRecord(
      {
        key: { id: 'M4', remoteJid: '51999000111@s.whatsapp.net' },
        message: { audioMessage: { url: 'https://cdn.example/audio', mediaKey: 'a2V5', seconds: 5, mimetype: 'audio/ogg; codecs=opus' } },
      },
      4000
    );
    assert.equal(audio.mediaKind, 'AUDIO');
    assert.equal(audio.media.seconds, 5);
    assert.equal(audio.content, null);

    const sticker = buildMessageFromRecord(
      { key: { id: 'M5', remoteJid: '51999000111@s.whatsapp.net' }, message: { stickerMessage: { url: 'https://cdn.example/s', mediaKey: 'a2V5' } } },
      5000
    );
    assert.equal(sticker.mediaKind, 'STICKER');
    assert.equal(sticker.messageType, 'OTHER'); // la BD solo acepta tipos conocidos
    assert.equal(sticker.media.mimetype, 'image/webp'); // MIME por defecto del sticker

    const documento = buildMessageFromRecord(
      {
        key: { id: 'M6', remoteJid: '51999000111@s.whatsapp.net' },
        message: { documentMessage: { fileName: 'factura.pdf', mimetype: 'application/pdf' } }, // sin url: no descargable
      },
      6000
    );
    assert.equal(documento.mediaKind, 'DOCUMENT');
    assert.equal(documento.media.mimetype, 'application/pdf');
    assert.equal(Boolean(documento.media.url), false);
    assert.equal(documento.mediaMeta.fileName, 'factura.pdf');

    const ubicacion = buildMessageFromRecord(
      {
        key: { id: 'M7', remoteJid: '51999000111@s.whatsapp.net' },
        message: { locationMessage: { name: 'Tienda', address: 'Av. Siempre Viva 123' } },
      },
      7000
    );
    assert.equal(ubicacion.messageType, 'LOCATION');
    assert.match(ubicacion.content, /Tienda/);
    assert.match(ubicacion.content, /Av\. Siempre Viva 123/);

    const viewOnce = buildMessageFromRecord(
      {
        key: { id: 'M8', remoteJid: '51999000111@s.whatsapp.net' },
        message: { viewOnceMessage: { message: { imageMessage: { url: 'https://cdn.example/x', mediaKey: 'a2V5' } } } },
      },
      8000
    );
    assert.equal(viewOnce.mediaKind, 'VIEW_ONCE');
    assert.equal(viewOnce.messageType, 'OTHER');
    assert.equal(viewOnce.content, null);
    assert.equal(viewOnce.media, null); // jamas se descarga ni guarda el archivo

    const ephemeral = buildMessageFromRecord(
      {
        key: { id: 'M9', remoteJid: '51999000111@s.whatsapp.net' },
        message: { ephemeralMessage: { message: { extendedTextMessage: { text: 'Temporal' } } } },
      },
      9000
    );
    assert.equal(ephemeral.messageType, 'TEXT');
    assert.equal(ephemeral.content, 'Temporal');

    // Eventos que no son mensajes visibles: no se inventan burbujas.
    assert.equal(buildMessageFromRecord({ key: { id: 'P1' }, message: { protocolMessage: { type: 0 } } }, 10000), null);
    assert.equal(buildMessageFromRecord({ key: { id: 'R1' }, message: { reactionMessage: { text: '👍' } } }, 10000), null);
    assert.equal(buildMessageFromRecord({ key: { id: 'E1' }, message: {} }, 10000), null);
    assert.equal(buildMessageFromRecord({ key: { id: 'E2' } }, 10000), null);

    // Sin key.id: id deterministico (no duplica si se repite el mismo registro).
    const sinId = buildMessageFromRecord(
      { key: { remoteJid: '51999000111@s.whatsapp.net' }, message: { conversation: 'Sin id' }, messageTimestamp: 11000 },
      11000
    );
    const sinId2 = buildMessageFromRecord(
      { key: { remoteJid: '51999000111@s.whatsapp.net' }, message: { conversation: 'Sin id' }, messageTimestamp: 11000 },
      11000
    );
    assert.match(sinId.externalMessageId, /^sync:/);
    assert.equal(sinId.externalMessageId, sinId2.externalMessageId);
  });

  test('parseEvolutionMedia acepta base64 puro, data URI, Buffer, arreglo y rechaza vacios', () => {
    const { parseEvolutionMedia } = loadInternals();
    const bytes = Buffer.from('hola-mundo');
    assert.deepEqual(parseEvolutionMedia({ base64: bytes.toString('base64') }), bytes);
    assert.deepEqual(parseEvolutionMedia({ base64: `data:image/jpeg;base64,${bytes.toString('base64')}` }), bytes);
    assert.deepEqual(parseEvolutionMedia({ buffer: bytes }), bytes);
    assert.deepEqual(parseEvolutionMedia({ buffer: Array.from(bytes) }), bytes);
    assert.deepEqual(parseEvolutionMedia({ data: { base64: bytes.toString('base64') } }), bytes);
    assert.equal(parseEvolutionMedia(null), null);
    assert.equal(parseEvolutionMedia({ base64: '' }), null);
    assert.equal(parseEvolutionMedia({}), null);
  });

  test('normalizeCursor sanea JIDs y canResume decide si hay un pase pendiente', () => {
    const { normalizeCursor, canResume } = loadInternals();
    const cur = normalizeCursor({
      phase: 'initial',
      jids: ['51999000111@s.whatsapp.net', '120363000000000000@g.us', '2303@lid'],
      index: 1,
      total: 2,
      completed: false,
    });
    assert.equal(cur.phase, 'initial');
    assert.deepEqual(cur.jids, ['51999000111@s.whatsapp.net', '2303@lid']);
    assert.equal(cur.index, 1);
    assert.equal(cur.total, 2);
    assert.equal(canResume(cur), true);
    assert.equal(canResume({ ...cur, index: 2 }), false);
    assert.equal(canResume({ ...cur, completed: true }), false);
    assert.equal(canResume(null), false);
    assert.equal(canResume({ jids: [], index: 0 }), false);
    assert.equal(normalizeCursor({ phase: 'otra' }).phase, 'initial');
  });
});

// ---------------------------------------------------------------------------
// 2) maybeSync con dobles en memoria: lock, idempotencia, reanudacion
// ---------------------------------------------------------------------------
function setupSync(options = {}) {
  setEnv(ENV);
  const calls = [];
  const logs = [];
  const customers = [];
  const conversations = [];
  const messages = [];
  let customerSeq = 0;
  let convSeq = 0;
  let msgSeq = 0;

  const row = {
    id: 7,
    status: 'CONNECTED',
    sync_status: null,
    sync_error: null,
    initial_sync_at: null,
    last_sync_at: null,
    sync_started_at: null,
    sync_finished_at: null,
    sync_cursor: null,
    sync_total_chats: 0,
    sync_done_chats: 0,
    ...(options.row || {}),
  };
  let locked = false;

  const sessionModel = {
    findById: async (id) => {
      calls.push(['session.findById', id]);
      return Number(id) === row.id ? { ...row } : null;
    },
    claimSync: async (id) => {
      calls.push(['session.claimSync', id]);
      if (options.claim === false) return null;
      if (locked || row.status !== 'CONNECTED') return null;
      locked = true;
      row.sync_status = 'RUNNING';
      row.sync_started_at = new Date().toISOString();
      row.sync_error = null;
      return { ...row };
    },
    saveSyncProgress: async (id, data) => {
      calls.push(['session.saveSyncProgress', id, data]);
      if (data.status) row.sync_status = data.status;
      if (data.cursor !== undefined) row.sync_cursor = data.cursor ? JSON.parse(JSON.stringify(data.cursor)) : null;
      if (data.totalChats !== undefined && data.totalChats !== null) row.sync_total_chats = data.totalChats;
      if (data.doneChats !== undefined && data.doneChats !== null) row.sync_done_chats = data.doneChats;
      return { ...row };
    },
    releaseSync: async (id, data) => {
      calls.push(['session.releaseSync', id, data]);
      locked = false;
      row.sync_status = data.status;
      row.sync_error = data.error || null;
      if (data.cursor !== undefined) row.sync_cursor = data.cursor ? JSON.parse(JSON.stringify(data.cursor)) : null;
      if (data.totalChats !== undefined && data.totalChats !== null) row.sync_total_chats = data.totalChats;
      if (data.doneChats !== undefined && data.doneChats !== null) row.sync_done_chats = data.doneChats;
      row.last_sync_at = new Date().toISOString();
      row.sync_finished_at = new Date().toISOString();
      if (data.initial === true && !row.initial_sync_at) row.initial_sync_at = new Date().toISOString();
      return { ...row };
    },
  };

  const customerModel = {
    isUsableName: (name) => typeof name === 'string' && name.trim().length >= 2 && /\p{L}/u.test(name),
    findByRemoteJid: async (jid) => {
      calls.push(['customer.findByRemoteJid', jid]);
      const c = customers.find((x) => x.remote_jid === jid);
      return c ? { ...c } : null;
    },
    findOrCreateByPhone: async (phone, name, remoteJid) => {
      calls.push(['customer.findOrCreateByPhone', phone, name || null, remoteJid || null]);
      let c = customers.find((x) => x.phone === phone);
      if (!c) {
        c = { id: ++customerSeq, phone, name: null, remote_jid: null, avatar_url: null, ai_paused: false };
        customers.push(c);
      }
      if (remoteJid && c.remote_jid !== remoteJid) c.remote_jid = remoteJid;
      if (!customerModel.isUsableName(c.name) && customerModel.isUsableName(name)) c.name = String(name).trim().slice(0, 150);
      return { ...c };
    },
    updateContactProfile: async (id, { name, avatarUrl, remoteJid, fillName }) => {
      calls.push(['customer.updateContactProfile', id]);
      const c = customers.find((x) => x.id === id);
      if (!c) return null;
      if (fillName && !customerModel.isUsableName(c.name) && customerModel.isUsableName(name)) c.name = String(name).trim().slice(0, 150);
      if (avatarUrl) c.avatar_url = avatarUrl;
      if (remoteJid) c.remote_jid = remoteJid;
      return { ...c };
    },
    touchLastMessageAt: async (id, at) => {
      calls.push(['customer.touchLastMessageAt', id, at]);
    },
  };

  const conversationModel = {
    findOrCreateOpenByCustomer: async (customerId, sessionId) => {
      calls.push(['conversation.findOrCreateOpenByCustomer', customerId, sessionId]);
      let c = conversations.find((x) => x.customer_id === customerId && x.session_id === sessionId && x.status === 'OPEN');
      if (!c) {
        c = { id: ++convSeq, customer_id: customerId, session_id: sessionId, status: 'OPEN', last_message_at: null };
        conversations.push(c);
      }
      return { ...c };
    },
    touchLastMessageAt: async (id, at) => {
      calls.push(['conversation.touchLastMessageAt', id, at]);
      const c = conversations.find((x) => x.id === id);
      // Igual que el modelo real (GREATEST): la fecha solo avanza.
      if (c && (!c.last_message_at || at > c.last_message_at)) c.last_message_at = at;
    },
  };

  const messageModel = {
    findByExternalId: async (ext) => {
      calls.push(['message.findByExternalId', ext]);
      const m = messages.find((x) => x.external_message_id === ext);
      return m ? { ...m } : null;
    },
    create: async (data) => {
      calls.push(['message.create', data]);
      const found = messages.find((x) => x.external_message_id === data.externalMessageId);
      if (found) return { ...found };
      const m = {
        id: ++msgSeq,
        conversation_id: data.conversationId,
        customer_id: data.customerId,
        direction: data.direction,
        // Igual que message.model.create: STICKER se guarda como OTHER.
        message_type: data.mediaKind === 'STICKER' ? 'OTHER' : data.messageType || 'TEXT',
        content: data.content,
        external_message_id: data.externalMessageId,
        status: data.status,
        media_url: data.media ? data.media.url : null,
        media_key: data.media ? data.media.mediaKey : null,
        media_mime: data.media ? data.media.mimetype : null,
        media_kind: data.mediaKind || null,
        media_data: data.mediaData || null,
        media_meta: data.mediaMeta || null,
        created_at: data.createdAt || null,
        sent_at: data.sentAt || null,
      };
      messages.push(m);
      return { ...m };
    },
    updateStatusByExternalId: async (ext, status) => {
      calls.push(['message.updateStatusByExternalId', ext, status]);
      const m = messages.find((x) => x.external_message_id === ext);
      if (!m) return null;
      m.status = status;
      return { id: m.id, status: m.status };
    },
  };

  const realNow = Date.now;
  let now = realNow();
  const advance = options.advanceClockOn || {};
  const evo = {
    chats: options.chats || [],
    contacts: options.contacts || [],
    messagesByJid: options.messagesByJid || {},
    mediaResponse: options.mediaResponse || null,
    findChats: async (opts) => {
      calls.push(['evolution.findChats', opts]);
      return evo.chats;
    },
    findContacts: async (opts) => {
      calls.push(['evolution.findContacts', opts]);
      return evo.contacts;
    },
    findMessages: async (jid, opts) => {
      calls.push(['evolution.findMessages', jid, opts]);
      // El salto de reloj ocurre una sola vez por JID (simula una llamada lenta).
      if (advance[jid]) {
        now += advance[jid];
        advance[jid] = 0;
      }
      const records = evo.messagesByJid[jid] || [];
      return { records, total: records.length, pages: 1, page: 1 };
    },
    getBase64FromMediaMessage: async (payload) => {
      calls.push(['evolution.getBase64FromMediaMessage', payload]);
      return evo.mediaResponse;
    },
    fetchProfile: async (jid) => {
      calls.push(['evolution.fetchProfile', jid]);
      return null;
    },
    fetchProfilePicture: async (jid) => {
      calls.push(['evolution.fetchProfilePicture', jid]);
      return null;
    },
  };

  if (options.seedMessages) messages.push(...options.seedMessages.map((m) => ({ ...m })));
  if (options.seedCustomers) customers.push(...options.seedCustomers.map((c) => ({ ...c })));
  if (options.seedConversations) conversations.push(...options.seedConversations.map((c) => ({ ...c })));

  Date.now = () => now;

  inject('services/evolution.service.js', evo);
  inject('services/media.service.js', {
    extractMedia: extractMediaFake,
    decryptMedia: async () => null,
  });
  inject('models/whatsappSession.model.js', sessionModel);
  inject('models/customer.model.js', customerModel);
  inject('models/conversation.model.js', conversationModel);
  inject('models/message.model.js', messageModel);
  inject('models/automationLog.model.js', {
    record: async (entry) => {
      logs.push(entry);
      return {};
    },
  });

  const service = load('services/chatSync.service.js');
  return {
    service,
    row,
    evo,
    calls,
    logs,
    customers,
    conversations,
    messages,
    advanceNow: (ms) => {
      now += ms;
    },
    restoreClock: () => {
      Date.now = realNow;
    },
  };
}

function countCalls(calls, name) {
  return calls.filter((c) => c[0] === name).length;
}

describe('chatSync: importacion inicial, incremental y reanudacion', () => {
  test('1) importa chats reales 1:1 sin duplicar contactos/mensajes, respeta grupos y marca initial_sync_at', async () => {
    // Marcas de tiempo cercanas al reloj real para que el pase incremental
    // considere recientes a los chats.
    const nowSec = Math.floor(Date.now() / 1000);
    const ts = nowSec * 1000;
    const ctx = setupSync({
      chats: [
        { remoteJid: '120363000000000000@g.us', pushName: 'Grupo', lastMessage: { messageTimestamp: nowSec + 5 } },
        { remoteJid: 'status@broadcast', lastMessage: { messageTimestamp: nowSec + 6 } },
        {
          remoteJid: '51944644742@s.whatsapp.net',
          pushName: 'Anjely Alarcón',
          profilePicUrl: 'https://pps.whatsapp.net/foto1.jpg',
          lastMessage: { messageTimestamp: nowSec },
        },
        {
          remoteJid: '23030151516353@lid',
          lastMessage: { messageTimestamp: nowSec + 10 },
        },
      ],
      contacts: [{ remoteJid: '51944644742@s.whatsapp.net', pushName: 'Anjely Alarcón' }],
      messagesByJid: {
        '51944644742@s.whatsapp.net': [
          { key: { id: 'IN-1', remoteJid: '51944644742@s.whatsapp.net', fromMe: false }, message: { conversation: 'Hola' }, messageTimestamp: nowSec },
          { key: { id: 'OUT-1', remoteJid: '51944644742@s.whatsapp.net', fromMe: true }, message: { conversation: 'Buenas' }, messageTimestamp: nowSec + 1, status: 'READ' },
        ],
        '23030151516353@lid': [
          {
            key: { id: 'LID-IN-1', remoteJid: '23030151516353@lid', fromMe: false, senderPn: '51944644742@s.whatsapp.net' },
            message: { conversation: 'Mensaje por LID' },
            messageTimestamp: nowSec + 10,
          },
        ],
      },
    });
    try {
      const before = ctx.service.idleState();
      assert.equal(before.status, 'IDLE');

      const state = await ctx.service.maybeSync({ id: 7, status: 'CONNECTED' }, { budgetMs: 8000, source: 'test' });
      assert.equal(state.status, 'DONE');
      assert.equal(state.initial_done, true);
      assert.equal(ctx.row.initial_sync_at !== null, true);
      assert.equal(state.total_chats, 2); // solo los 2 chats 1:1 (grupo y difusion ignorados)
      assert.equal(state.done_chats, 2);

      // El chat @lid resuelve su telefono real por senderPn (51944644742), el
      // mismo del chat telefonico: un solo contacto, sin duplicar.
      assert.equal(ctx.customers.length, 1);
      const c1 = ctx.customers[0];
      assert.equal(c1.phone, '51944644742');
      assert.equal(c1.name, 'Anjely Alarcón');
      assert.equal(c1.avatar_url, 'https://pps.whatsapp.net/foto1.jpg');
      // Conserva el JID @lid para poder responder (Evolution acepta JID completo).
      assert.equal(c1.remote_jid, '23030151516353@lid');
      // ai_paused no se toca.
      assert.equal(c1.ai_paused, false);

      // Una sola conversacion de la sesion activa con los 3 mensajes reales.
      assert.equal(ctx.conversations.length, 1);
      assert.equal(ctx.conversations[0].session_id, 7);
      assert.equal(ctx.messages.length, 3);
      const in1 = ctx.messages.find((m) => m.external_message_id === 'IN-1');
      assert.equal(in1.direction, 'INBOUND');
      assert.equal(in1.content, 'Hola');
      assert.equal(in1.created_at, new Date(ts).toISOString());
      const out1 = ctx.messages.find((m) => m.external_message_id === 'OUT-1');
      assert.equal(out1.direction, 'OUTBOUND');
      assert.equal(out1.status, 'READ');
      assert.equal(out1.sent_at, new Date(ts + 1000).toISOString());
      const lid = ctx.messages.find((m) => m.external_message_id === 'LID-IN-1');
      assert.equal(lid.content, 'Mensaje por LID');
      assert.equal(lid.created_at, new Date(ts + 10000).toISOString());

      // La sincronizacion NO dispara reglas/IA: nunca se llaman esos servicios.
      const names = ctx.calls.map((c) => c[0]);
      assert.equal(names.some((n) => /ai\.|rule|worker|queue/.test(n)), false);

      // Ultima actividad real (solo avanza) en la conversacion.
      assert.equal(ctx.conversations[0].last_message_at, new Date(ts + 10000).toISOString());

      // Bitacora: inicio y fin.
      assert.deepEqual(ctx.logs.map((l) => l.eventType), ['chat_sync_started', 'chat_sync_done']);

      // Segunda pasada (incremental forzada): no duplica nada.
      const again = await ctx.service.syncNow({ id: 7, status: 'CONNECTED' }, { budgetMs: 8000 });
      assert.equal(again.status, 'DONE');
      assert.equal(ctx.messages.length, 3);
      assert.equal(ctx.customers.length, 1);
      assert.equal(ctx.conversations.length, 1);
      // Contactos solo se piden en el pase inicial.
      assert.equal(countCalls(ctx.calls, 'evolution.findContacts'), 1);
      // El pase incremental consulto otra vez los 2 chats con actividad reciente
      // (1 pagina cada uno en inicial + 1 en incremental = 4 llamadas).
      const msgsCalls = ctx.calls.filter((c) => c[0] === 'evolution.findMessages');
      assert.equal(msgsCalls.length, 4);
      assert.equal(msgsCalls.filter((c) => c[1] === '51944644742@s.whatsapp.net').length, 2);
      assert.equal(msgsCalls.filter((c) => c[1] === '23030151516353@lid').length, 2);
    } finally {
      ctx.restoreClock();
    }
  });

  test('2) no duplica mensajes que ya llegaron por webhook y actualiza su ACK saliente', async () => {
    const ts = 1700000000000;
    const ctx = setupSync({
      chats: [{ remoteJid: '51944644742@s.whatsapp.net', lastMessage: { messageTimestamp: Math.floor(ts / 1000) } }],
      messagesByJid: {
        '51944644742@s.whatsapp.net': [
          { key: { id: 'IN-EXIST', remoteJid: '51944644742@s.whatsapp.net', fromMe: false }, message: { conversation: 'Ya estaba' }, messageTimestamp: Math.floor(ts / 1000) },
          { key: { id: 'OUT-EXIST', remoteJid: '51944644742@s.whatsapp.net', fromMe: true }, message: { conversation: 'Enviado' }, messageTimestamp: Math.floor(ts / 1000) + 1, status: 'READ' },
        ],
      },
      seedMessages: [
        { id: 50, conversation_id: 3, customer_id: 9, direction: 'INBOUND', external_message_id: 'IN-EXIST', status: 'DELIVERED', content: 'Ya estaba' },
        { id: 51, conversation_id: 3, customer_id: 9, direction: 'OUTBOUND', external_message_id: 'OUT-EXIST', status: 'SENT', content: 'Enviado' },
      ],
    });
    try {
      const state = await ctx.service.maybeSync({ id: 7, status: 'CONNECTED' }, { budgetMs: 8000 });
      assert.equal(state.status, 'DONE');
      // No se creo ningun mensaje nuevo: los dos ya existian.
      const creates = ctx.calls.filter((c) => c[0] === 'message.create');
      assert.equal(creates.length, 0);
      assert.equal(ctx.messages.length, 2);
      // El saliente existente se puso al dia con el ACK real de WhatsApp.
      const out = ctx.messages.find((m) => m.external_message_id === 'OUT-EXIST');
      assert.equal(out.status, 'READ');
      // El entrante no cambia.
      const inn = ctx.messages.find((m) => m.external_message_id === 'IN-EXIST');
      assert.equal(inn.status, 'DELIVERED');
    } finally {
      ctx.restoreClock();
    }
  });

  test('3) un presupuesto agotado deja PARTIAL y la siguiente invocacion reanuda sin repetir chats', async () => {
    const ts = 1700000000000;
    const ctx = setupSync({
      // Los chats se ordenan por ultima actividad: A (mas nuevo) primero, B despues.
      chats: [
        { remoteJid: '51999000111@s.whatsapp.net', lastMessage: { messageTimestamp: Math.floor(ts / 1000) + 1 } },
        { remoteJid: '51944644742@s.whatsapp.net', lastMessage: { messageTimestamp: Math.floor(ts / 1000) } },
      ],
      messagesByJid: {
        '51999000111@s.whatsapp.net': [
          { key: { id: 'A-1', remoteJid: '51999000111@s.whatsapp.net' }, message: { conversation: 'Chat A' }, messageTimestamp: Math.floor(ts / 1000) + 1 },
        ],
        '51944644742@s.whatsapp.net': [
          { key: { id: 'B-1', remoteJid: '51944644742@s.whatsapp.net' }, message: { conversation: 'Chat B' }, messageTimestamp: Math.floor(ts / 1000) },
        ],
      },
      // Al pedir los mensajes del segundo chat (B, una sola vez) el reloj supera el presupuesto.
      advanceClockOn: { '51944644742@s.whatsapp.net': 5000 },
    });
    try {
      const first = await ctx.service.maybeSync({ id: 7, status: 'CONNECTED' }, { budgetMs: 1500 });
      assert.equal(first.status, 'PARTIAL');
      assert.equal(first.initial_done, false);
      assert.equal(ctx.row.initial_sync_at, null);
      assert.equal(first.done_chats, 1);
      assert.equal(first.total_chats, 2);
      assert.equal(ctx.messages.length, 1); // solo el chat A alcanzo a importarse
      assert.equal(ctx.messages[0].external_message_id, 'A-1');
      const partialLog = ctx.logs[ctx.logs.length - 1];
      assert.equal(partialLog.eventType, 'chat_sync_done');
      assert.equal(partialLog.level, 'WARN');
      assert.equal(partialLog.metadata.status, 'PARTIAL');
      // El cursor quedo guardado con el indice avanzado.
      assert.equal(ctx.row.sync_cursor.index, 1);
      assert.equal(countCalls(ctx.calls, 'evolution.findChats'), 1);

      // Siguiente invocacion: reanuda y termina solo el chat B.
      ctx.calls.length = 0;
      const second = await ctx.service.maybeSync({ id: 7, status: 'CONNECTED' }, { budgetMs: 8000 });
      assert.equal(second.status, 'DONE');
      assert.equal(second.initial_done, true);
      assert.equal(ctx.row.initial_sync_at !== null, true);
      assert.equal(ctx.messages.length, 2);
      // No se reconstruyo el pase: no se volvio a listar chats/contactos.
      assert.equal(countCalls(ctx.calls, 'evolution.findChats'), 0);
      assert.equal(countCalls(ctx.calls, 'evolution.findContacts'), 0);
      // Solo se pidieron mensajes del chat pendiente (B), no del ya procesado (A).
      const msgJids = ctx.calls.filter((c) => c[0] === 'evolution.findMessages').map((c) => c[1]);
      assert.deepEqual(msgJids, ['51944644742@s.whatsapp.net']);
    } finally {
      ctx.restoreClock();
    }
  });

  test('4) respeta la sesion no CONNECTED, el lock RUNNING vigente y el lock ocupado sin tocar Evolution', async () => {
    // Sesion desconectada: no toma lock ni consulta Evolution.
    let ctx = setupSync({ row: { status: 'DISCONNECTED' } });
    try {
      const st = await ctx.service.maybeSync({ id: 7, status: 'CONNECTED' }, { budgetMs: 6000 });
      assert.equal(st.status, ctx.row.sync_status || 'IDLE');
      assert.equal(countCalls(ctx.calls, 'session.claimSync'), 0);
      assert.equal(countCalls(ctx.calls, 'evolution.findChats'), 0);
    } finally {
      ctx.restoreClock();
    }

    // RUNNING recien iniciado: devuelve su estado sin reejecutar.
    ctx = setupSync({
      row: {
        sync_status: 'RUNNING',
        sync_started_at: new Date().toISOString(),
        sync_total_chats: 10,
        sync_done_chats: 3,
      },
    });
    try {
      const st = await ctx.service.maybeSync({ id: 7, status: 'CONNECTED' }, { budgetMs: 6000 });
      assert.equal(st.status, 'RUNNING');
      assert.equal(st.total_chats, 10);
      assert.equal(st.done_chats, 3);
      assert.equal(countCalls(ctx.calls, 'session.claimSync'), 0);
      assert.equal(countCalls(ctx.calls, 'evolution.findChats'), 0);
    } finally {
      ctx.restoreClock();
    }

    // Lock ocupado por otra invocacion (claimSync devuelve null).
    ctx = setupSync({ claim: false });
    try {
      const st = await ctx.service.maybeSync({ id: 7, status: 'CONNECTED' }, { budgetMs: 6000 });
      assert.equal(st.status, 'IDLE');
      assert.equal(countCalls(ctx.calls, 'session.claimSync'), 1);
      assert.equal(countCalls(ctx.calls, 'evolution.findChats'), 0);
    } finally {
      ctx.restoreClock();
    }
  });

  test('5) no reejecuta si el ultimo pase fue hace menos de 60 s; syncNow si fuerza', async () => {
    const recent = new Date().toISOString();
    const ctx = setupSync({
      row: {
        sync_status: 'DONE',
        initial_sync_at: recent,
        last_sync_at: recent,
        sync_cursor: { v: 1, phase: 'initial', jids: [], index: 0, completed: true },
      },
      chats: [],
    });
    try {
      const skipped = await ctx.service.maybeSync({ id: 7, status: 'CONNECTED' }, { budgetMs: 6000 });
      assert.equal(skipped.status, 'DONE');
      assert.equal(countCalls(ctx.calls, 'session.claimSync'), 0);
      assert.equal(countCalls(ctx.calls, 'evolution.findChats'), 0);

      const forced = await ctx.service.syncNow({ id: 7, status: 'CONNECTED' }, { budgetMs: 6000 });
      assert.equal(forced.status, 'DONE');
      assert.equal(countCalls(ctx.calls, 'session.claimSync'), 1);
      assert.equal(countCalls(ctx.calls, 'evolution.findChats'), 1);
    } finally {
      ctx.restoreClock();
    }
  });

  test('6) descarga multimedia por Evolution cuando el mensaje importado no trae URL', async () => {
    const ts = 1700000000000;
    const bytes = Buffer.from('imagen-descargada');
    const ctx = setupSync({
      chats: [{ remoteJid: '51999000111@s.whatsapp.net', lastMessage: { messageTimestamp: Math.floor(ts / 1000) } }],
      messagesByJid: {
        '51999000111@s.whatsapp.net': [
          {
            key: { id: 'IMG-1', remoteJid: '51999000111@s.whatsapp.net', fromMe: false },
            message: { imageMessage: { mimetype: 'image/jpeg', caption: 'Foto' } },
            messageTimestamp: Math.floor(ts / 1000),
          },
        ],
      },
      mediaResponse: { base64: bytes.toString('base64'), mimetype: 'image/jpeg' },
    });
    try {
      const state = await ctx.service.maybeSync({ id: 7, status: 'CONNECTED' }, { budgetMs: 8000 });
      assert.equal(state.status, 'DONE');
      assert.equal(ctx.messages.length, 1);
      const m = ctx.messages[0];
      assert.equal(m.media_kind, 'IMAGE');
      assert.equal(m.media_mime, 'image/jpeg');
      assert.deepEqual(m.media_data, bytes);
      const base64Call = ctx.calls.find((c) => c[0] === 'evolution.getBase64FromMediaMessage');
      assert.ok(base64Call);
      assert.equal(base64Call[1].key.id, 'IMG-1');
      assert.equal(base64Call[1].key.remoteJid, '51999000111@s.whatsapp.net');
      assert.equal(base64Call[1].key.fromMe, false);
    } finally {
      ctx.restoreClock();
    }
  });

  test('7) tras 3 fallos seguidos el chat se omite y el pase termina sin reintentarlo para siempre', async () => {
    const ctx = setupSync({
      chats: [{ remoteJid: '51999000111@s.whatsapp.net', lastMessage: { messageTimestamp: 1700000000 } }],
      messagesByJid: {},
    });
    ctx.evo.findMessages = async () => {
      throw new Error('Evolution no responde');
    };
    try {
      const r1 = await ctx.service.maybeSync({ id: 7, status: 'CONNECTED' }, { budgetMs: 6000 });
      assert.equal(r1.status, 'PARTIAL');
      assert.equal(ctx.row.sync_cursor.retry['51999000111@s.whatsapp.net'], true);
      const r2 = await ctx.service.maybeSync({ id: 7, status: 'CONNECTED' }, { budgetMs: 6000 });
      assert.equal(r2.status, 'PARTIAL');
      const r3 = await ctx.service.maybeSync({ id: 7, status: 'CONNECTED' }, { budgetMs: 6000 });
      assert.equal(r3.status, 'DONE');
      assert.match(r3.error || '', /no se pudieron sincronizar/i);
      assert.equal(r3.initial_done, true);
      assert.equal(ctx.row.sync_cursor.retry['51999000111@s.whatsapp.net'], undefined);
    } finally {
      ctx.restoreClock();
    }
  });
});

// ---------------------------------------------------------------------------
// 3) Contratos estaticos: hooks backend y frontend del chat en vivo
// ---------------------------------------------------------------------------
describe('chatSync: contratos de integracion backend y frontend', () => {
  test('backend: hooks de sincronizacion en webhook, instance, dashboard, conversaciones y mensajes', () => {
    const webhook = readSource('backend/src/controllers/webhook.controller.js');
    assert.match(webhook, /chatSyncService\.maybeSync\(\s*\{ id: sessionInfo\.session_id, status: 'CONNECTED' \},\s*\{ budgetMs: 6000, source: 'webhook' \}/);

    const instance = readSource('backend/src/controllers/instance.controller.js');
    assert.match(instance, /sync = await chatSyncService\.maybeSync\(synced, \{ budgetMs: 6000, source: 'status' \}\)/);
    assert.match(instance, /res\.json\(\{ \.\.\.synced, sync \}\)/);
    assert.match(instance, /\{ id: data\.session_id, status: 'CONNECTED' \},\s*\{ budgetMs: 6000, source: 'qrcode' \}/);
    assert.match(instance, /async function syncNow/);
    assert.match(instance, /evolutionService\.checkConnection\(\{ fresh: true \}\)/);
    assert.match(instance, /res\.status\(409\)\.json\(\{[\s\S]{0,120}no esta conectado/);
    assert.match(instance, /Math\.min\(Math\.max\(budgetRaw, 3000\), 45000\)/);
    assert.match(instance, /chatSyncService\.syncNow\(/);
    assert.match(instance, /source: 'manual'/);
    assert.match(instance, /res\.json\(\{ ok: true, sync \}\)/);
    assert.match(instance, /module\.exports = \{ getStatus, createInstance, getQrCode, logout, setWebhook, syncNow \}/);

    const routes = readSource('backend/src/routes/instance.routes.js');
    assert.match(routes, /router\.post\('\/sync', requireAuth, instanceController\.syncNow\)/);

    const health = readSource('backend/src/routes/dashboard.routes.js');
    assert.match(health, /whatsapp_sync: syncState/);
    assert.match(health, /chatSyncService\.maybeSync\(synced, \{ budgetMs: 4000, source: 'health' \}\)/);
    assert.match(health, /chatSyncService\.idleState\(\)/);
    assert.match(health, /chatSyncService\.getState\(synced\)/);

    const conv = readSource('backend/src/controllers/conversation.controller.js');
    assert.match(conv, /const search = String\(req\.query\.search \|\| ''\)\.trim\(\)\.slice\(0, 120\)/);
    assert.match(conv, /listForChat\(\{ limit, offset, sessionId: session\.id, search \}\)/);

    const msg = readSource('backend/src/controllers/message.controller.js');
    assert.match(msg, /req\.query\.paged === '1'/);
    assert.match(msg, /before_ts y before_id deben enviarse juntos/);
    assert.match(msg, /messageModel\.listBefore\(/);
    assert.match(msg, /return res\.json\(\{ items, hasMore \}\)/);
    assert.match(msg, /function parseEvolutionMedia/);
    assert.match(msg, /evolutionService\.getBase64FromMediaMessage\(\{/);
    assert.match(msg, /status\(410\)\.json\(\{ error: 'Archivo no disponible/);
    assert.match(msg, /status\(404\)\.json\(\{ error: 'El archivo multimedia no esta disponible/);
  });

  test('frontend: busqueda en servidor, paginacion, avisos, estado de sync y conflicto 409', () => {
    const app = readSource('public/js/app.js');
    const html = readSource('public/index.html');
    const css = readSource('public/css/style.css');

    // apiFetch conserva el codigo HTTP en errores (necesario para el 409) sin
    // romper el contrato de seguridad del mensaje de error.
    const apiFetch = functionBody(app, 'apiFetch');
    assert.match(apiFetch, /throw new Error\(body\.error \|\| `Error \$\{res\.status\}`\)/);
    assert.match(apiFetch, /if \(res\.status === 409\)/);
    assert.match(apiFetch, /conflict\.status = 409/);

    const loadList = functionBody(app, 'loadChatList');
    assert.match(loadList, /new URLSearchParams\(\{ view: 'chat', limit: '50' \}\)/);
    assert.match(loadList, /if \(filtro\) params\.set\('search', filtro\)/);
    assert.match(loadList, /last_message_direction === 'INBOUND'/);
    assert.match(loadList, /notifyIncomingMessage\(/);
    assert.match(loadList, /chatAvatarHtml\(c\)/);
    assert.match(loadList, /err\.status === 409/);
    assert.match(loadList, /handleChatSessionConflict\(\)/);
    assert.match(loadList, /img\[data-avatar\]/);

    const refresh = functionBody(app, 'refreshChatMessages');
    assert.match(refresh, /paged=1&limit=60/);
    assert.match(refresh, /since_id=\$\{chatState\.sinceId\}/);
    assert.match(refresh, /data\.hasMore === true/);
    assert.match(refresh, /err\.status === 409/);
    assert.match(refresh, /notifyIncomingMessage\(/);

    const older = functionBody(app, 'loadOlderMessages');
    assert.match(older, /before_ts: String\(chatState\.oldestTs\)/);
    assert.match(older, /before_id: String\(chatState\.oldestId\)/);
    assert.match(older, /scrollHeight - prevHeight \+ prevTop/);
    assert.match(older, /err\.status === 409/);

    const open = functionBody(app, 'openChat');
    assert.match(open, /chatState\.hasMoreHistory = false/);
    assert.match(open, /updateHistoryBar\(\)/);
    assert.match(open, /chatState\.activeConv/);

    assert.match(functionBody(app, 'notifyIncomingMessage'), /chatMutedMap\(\)/);
    assert.match(functionBody(app, 'chatMutedMap'), /wa_chat_muted/);
    assert.match(functionBody(app, 'notifyIncomingMessage'), /new Notification\(/);
    assert.match(functionBody(app, 'notifyIncomingMessage'), /document\.hidden \|\| !document\.hasFocus\(\)/);
    assert.match(functionBody(app, 'handleChatSessionConflict'), /resetChatForDisconnected\(\)/);
    assert.match(functionBody(app, 'handleChatSessionConflict'), /fetchHealth\(\)/);
    assert.match(functionBody(app, 'updateDocumentTitle'), /document\.title/);
    assert.match(functionBody(app, 'chatAvatarHtml'), /customer_avatar_url/);
    assert.match(functionBody(app, 'appendOutgoingMessage'), /\.chat-empty/);

    const syncUi = functionBody(app, 'updateChatSyncUi');
    assert.match(syncUi, /'chat-sync'/);
    assert.match(syncUi, /RUNNING/);
    assert.match(syncUi, /PARTIAL/);
    assert.match(syncUi, /DONE/);
    const connUi = functionBody(app, 'updateChatConnUi');
    assert.match(connUi, /updateChatSyncUi\(\)/);
    const badge = functionBody(app, 'updateWhatsappBadge');
    assert.match(badge, /info\.sync !== undefined/);
    assert.match(badge, /waSync = null/);
    const health = functionBody(app, 'fetchHealth');
    assert.match(health, /sync: data\.whatsapp_sync \|\| null/);
    const reset = functionBody(app, 'resetChatForDisconnected');
    assert.match(reset, /waSync = null/);
    assert.match(reset, /updateHistoryBar\(\)/);
    assert.match(reset, /updateChatConnUi\(\)/);

    // La busqueda dispara con debounce; el boton de historial y el poll de la lista.
    const initIdx = app.indexOf('(function initChatEvents()');
    const initBlock = app.slice(initIdx, initIdx + 2500);
    assert.match(initBlock, /setTimeout\(\(\) => loadChatList\(\), 300\)/);
    assert.match(initBlock, /getElementById\('chat-load-older'\)/);
    assert.match(initBlock, /loadOlderMessages/);
    assert.match(app, /if \(chatState\.tick % 2 === 1\) loadChatList\(\)/);

    // HTML: pill de sincronizacion en la barra y boton de historial antes de los mensajes.
    const toolbarStart = html.indexOf('id="chat-search"');
    const toolbar = html.slice(toolbarStart, toolbarStart + 700);
    assert.match(toolbar, /id="chat-sync"/);
    assert.match(toolbar, /id="chat-conn"/);
    assert.ok(html.indexOf('id="chat-load-older"') > 0);
    assert.ok(html.indexOf('id="chat-load-older"') < html.indexOf('id="chat-messages"'));

    // CSS: estados de sync, avatar y barra de historial.
    assert.match(css, /\.chat-sync\.ok/);
    assert.match(css, /\.chat-sync\.wait/);
    assert.match(css, /\.chat-sync\.err/);
    assert.match(css, /\.chat-avatar-img/);
    assert.match(css, /\.chat-history-bar/);
    assert.match(css, /\.views \.chat-sync/);
  });

  test('migracion: columnas de sincronizacion, avatar e indice de mensajes', () => {
    const sql = readSource('database/chat-sync.sql');
    for (const col of [
      'sync_status',
      'sync_error',
      'initial_sync_at',
      'last_sync_at',
      'sync_started_at',
      'sync_finished_at',
      'sync_cursor',
      'sync_total_chats',
      'sync_done_chats',
    ]) {
      assert.match(sql, new RegExp(`ADD COLUMN IF NOT EXISTS ${col}`), `falta ${col}`);
    }
    assert.match(sql, /customers[\s\S]*avatar_url/);
    assert.match(sql, /idx_messages_conversation_created/);
  });
});
