// Cliente de Evolution API (v2). Contrato que usan el resto de modulos:
//   checkConnection()   -> { status: CONNECTED|CONNECTING|DISCONNECTED|ERROR, ... }  (nunca lanza)
//   getConnectionState()-> respuesta cruda de /instance/connectionState
//   createInstance()    -> crea la instancia (si ya existe, lo tolera)
//   getQrCode(opts)     -> QR o codigo de vinculacion (si opts.number); crea la instancia si falta
//   logoutInstance()    -> cierra la sesion de WhatsApp
//   deleteInstance()    -> elimina la instancia (credenciales/cache en Evolution)
//   getAccountInfo()    -> datos de la cuenta vinculada (mejor esfuerzo)
//   sendTextMessage()   -> { externalMessageId, raw }
//   mapConnectionStatus(state)

const axios = require('axios');
const env = require('../config/env');
const logger = require('../utils/logger');
const { pool } = require('../config/database');

// Eventos que el backend realmente procesa (ver evolutionEventParser).
const WEBHOOK_EVENTS = ['MESSAGES_UPSERT', 'MESSAGES_UPDATE', 'CONNECTION_UPDATE', 'QRCODE_UPDATED'];

// La URL de Evolution API se toma de EVOLUTION_API_URL (Vercel) si existe;
// solo si falta se usa evolution_api_url de system_settings. Asi una URL
// vieja guardada en la base no deja al backend apuntando a un host muerto.
// La cache evita consultar la DB en cada mensaje.
const URL_CACHE_MS = 30000;
let cachedBaseUrl = null;
let cachedBaseUrlAt = 0;

// El estado de conexion se consulta en cada mensaje del worker y en el panel.
// Una cache muy corta (5 s) evita repetir la misma llamada a Evolution dentro
// de un tick o entre peticiones simultaneas sin ocultar una desconexion real.
const CONNECTION_CACHE_MS = 5000;
let cachedConnection = null;
let cachedConnectionAt = 0;

function instanceName() {
  return String(env.EVOLUTION_INSTANCE || '').trim();
}

function normalizeBaseUrl(value) {
  return String(value || '').trim().replace(/\/+$/, '');
}

async function getBaseUrl() {
  if (cachedBaseUrl !== null && Date.now() - cachedBaseUrlAt < URL_CACHE_MS) {
    return cachedBaseUrl;
  }

  // Prioridad: EVOLUTION_API_URL de Vercel si existe (fuente controlada);
  // solo si no esta definida se toma el override de system_settings. Asi se
  // evita que una URL vieja guardada en la base de datos deje al backend
  // apuntando a un servidor de Evolution muerto o desvinculado.
  let url = normalizeBaseUrl(env.EVOLUTION_API_URL);
  if (!url) {
    try {
      const { rows } = await pool.query(
        "SELECT \"value\" FROM system_settings WHERE \"key\" = 'evolution_api_url' LIMIT 1"
      );
      url = normalizeBaseUrl(rows[0] && rows[0].value);
    } catch (err) {
      logger.warn({ err: err.message }, 'No se pudo leer evolution_api_url de system_settings');
    }
  }

  cachedBaseUrl = url;
  cachedBaseUrlAt = Date.now();
  return url;
}

function clearUrlCache() {
  cachedBaseUrl = null;
  cachedBaseUrlAt = 0;
  clearConnectionCache();
}

function clearConnectionCache() {
  cachedConnection = null;
  cachedConnectionAt = 0;
}

function isConfigured() {
  return Boolean(env.EVOLUTION_API_KEY && instanceName());
}

function missingConfig() {
  const missing = [];
  if (!env.EVOLUTION_API_KEY) missing.push('EVOLUTION_API_KEY');
  if (!instanceName()) missing.push('EVOLUTION_INSTANCE');
  return missing;
}

// Cliente creado en cada llamada: asi siempre usa la URL resuelta (DB o env) y
// nunca revienta al cargar el modulo si falta alguna variable.
function client(baseURL) {
  return axios.create({
    baseURL,
    timeout: 15000,
    headers: { apikey: env.EVOLUTION_API_KEY, 'Content-Type': 'application/json' },
  });
}

// Evolution a veces devuelve 500 con el texto de una excepcion de Prisma
// (su propia base de datos). El cuerpo incluye codigo minificado y no aporta
// nada al usuario; se resume a una accion concreta y el detalle queda en logs.
const PRISMA_HINT =
  'Evolution API no pudo consultar su base de datos. Es un fallo temporal del conector: ' +
  'reintenta en unos segundos y, si persiste, reinicia o actualiza Evolution API.';

function isPrismaFailure(text) {
  return /Invalid `?[\w.]*prisma[\w.]*`? invocation/i.test(text)
    || /this\.prismaRepository\./i.test(text)
    || /PrismaClient/i.test(text);
}

function extractUpstream(data) {
  if (!data) return '';
  if (typeof data === 'string') return data.trim();
  if (Array.isArray(data.response && data.response.message)) return data.response.message.join(', ').trim();
  if (Array.isArray(data.message)) return data.message.join(', ').trim();
  if (typeof data.message === 'string') return data.message.trim();
  if (data.response && typeof data.response.message === 'string') return data.response.message.trim();
  if (typeof data.error === 'string') return data.error.trim();
  if (data.error && typeof data.error.message === 'string') return data.error.message.trim();
  try {
    return JSON.stringify(data);
  } catch (err) {
    return '';
  }
}

function upstreamMessage(err) {
  const raw = extractUpstream(err && err.response && err.response.data)
    || (err && err.message)
    || 'error desconocido';
  if (isPrismaFailure(raw)) return PRISMA_HINT;
  return raw.slice(0, 300);
}

function isInstanceMissing(err) {
  if (isHostingFallback(err)) return false;
  const status = err && err.response && err.response.status;
  if (status === 404) return true;
  return status === 400 && /does not exist|no existe|not found/i.test(upstreamMessage(err));
}

// Railway (y otros proxys) responden 404 "Application not found" cuando el
// servicio de Evolution API ya no existe o esta detenido. Eso NO significa que
// falte la instancia: crear una instancia nueva contra ese host tampoco puede
// funcionar. Se detecta para dar un error claro en vez de "fallo crear instancia".
function isHostingFallback(err) {
  const response = err && err.response;
  if (!response || response.status !== 404) return false;
  const headers = response.headers || {};
  const fallbackHeader = headers['x-railway-fallback'];
  return Boolean(fallbackHeader) || /application not found/i.test(upstreamMessage(err));
}

function evolutionHost(baseURL) {
  try {
    return new URL(baseURL || env.EVOLUTION_API_URL).host;
  } catch (err) {
    return 'la URL configurada';
  }
}


// Error seguro para el navegador: NUNCA reenvia 401/403 de Evolution (el panel
// los interpretaria como "sesion expirada" y cerraria la sesion del usuario).
function serviceError(step, err, baseURL) {
  if (isHostingFallback(err)) {
    const out = new Error(
      `Evolution API no esta disponible en ${evolutionHost(baseURL)}: el servicio de hosting responde 404 "Application not found". ` +
        'Restaura o redeploya Evolution API (Railway/Render/VPS) y actualiza EVOLUTION_API_URL si cambia el dominio.'
    );
    out.status = 503;
    out.code = 'EVOLUTION_UPSTREAM_DOWN';
    out.upstreamStatus = 404;
    return out;
  }
  const upstream = err && err.response ? err.response.status : null;
  const timeout = err && (err.code === 'ECONNABORTED' || err.code === 'ETIMEDOUT');
  const rawUpstream = extractUpstream(err && err.response && err.response.data);
  // El detalle completo (p. ej. la causa real de Prisma) queda en los logs del
  // servidor; al usuario solo se le muestra un mensaje accionable.
  if (rawUpstream && (isPrismaFailure(rawUpstream) || (upstream && upstream >= 500))) {
    logger.error(
      { step, upstreamStatus: upstream, upstream: rawUpstream.slice(0, 2000) },
      'Respuesta de error de Evolution API'
    );
  }
  const out = new Error(
    `Evolution API: fallo "${step}"${upstream ? ` (HTTP ${upstream})` : ''}: ${upstreamMessage(err)}`
  );
  out.status = timeout ? 504 : 502;
  out.upstreamStatus = upstream;
  return out;
}

async function requireConfig() {
  const missing = missingConfig();
  if (missing.length) {
    const e = new Error(`Evolution API sin configurar. Faltan variables: ${missing.join(', ')}`);
    e.status = 503;
    throw e;
  }
  const baseURL = await getBaseUrl();
  if (!baseURL) {
    const e = new Error(
      'Evolution API sin URL: define EVOLUTION_API_URL en Vercel o evolution_api_url en system_settings'
    );
    e.status = 503;
    throw e;
  }
  return baseURL;
}

function mapConnectionStatus(state) {
  switch (String(state || '').toLowerCase()) {
    case 'open':
      return 'CONNECTED';
    case 'connecting':
      return 'CONNECTING';
    case 'close':
    case 'closed':
      return 'DISCONNECTED';
    default:
      return 'DISCONNECTED';
  }
}

function extractState(data) {
  const root = (data && (data.data || data.response)) || data || {};
  return (root.instance && (root.instance.state || root.instance.status)) || root.state || root.status || null;
}

async function getConnectionState() {
  const baseURL = await requireConfig();
  try {
    const { data } = await client(baseURL).get(`/instance/connectionState/${encodeURIComponent(instanceName())}`);
    return data;
  } catch (err) {
    if (isHostingFallback(err)) throw serviceError('consultar estado', err, baseURL);
    if (isInstanceMissing(err)) {
      const e = new Error('La instancia de WhatsApp todavia no existe en Evolution API');
      e.status = 404;
      e.instanceMissing = true;
      throw e;
    }
    throw serviceError('consultar estado', err, baseURL);
  }
}

// Estado para el panel. Nunca lanza: una instancia que aun no existe es
// "DESCONECTADO" (hay que vincularla), no un error interno.
// opts.fresh = true omite la cache corta (p. ej. tras generar un QR).
async function checkConnection(opts = {}) {
  const fresh = Boolean(opts && opts.fresh === true);
  if (!fresh && cachedConnection && Date.now() - cachedConnectionAt < CONNECTION_CACHE_MS) {
    return { ...cachedConnection };
  }
  let result;
  if (!isConfigured()) {
    result = { status: 'ERROR', reason: `Faltan variables: ${missingConfig().join(', ')}` };
  } else {
    try {
      const data = await getConnectionState();
      const state = extractState(data);
      result = { status: mapConnectionStatus(state), state, instance: instanceName() };
    } catch (err) {
      if (err.instanceMissing) {
        result = { status: 'DISCONNECTED', state: 'not_created', instance: instanceName() };
      } else {
        logger.warn({ err: err.message }, 'No se pudo consultar el estado de WhatsApp');
        result = { status: 'ERROR', reason: err.message, code: err.code || null };
      }
    }
  }
  cachedConnection = { ...result };
  cachedConnectionAt = Date.now();
  return { ...result };
}

function webhookConfig() {
  if (!env.WEBHOOK_URL) return undefined;
  const cfg = {
    enabled: true,
    url: env.WEBHOOK_URL,
    byEvents: false,
    base64: false,
    events: WEBHOOK_EVENTS,
  };
  if (env.WEBHOOK_SECRET) cfg.headers = { 'x-webhook-token': env.WEBHOOK_SECRET };
  return cfg;
}

async function createInstance(extra = {}) {
  const baseURL = await requireConfig();
  const body = {
    instanceName: instanceName(),
    integration: 'WHATSAPP-BAILEYS',
    qrcode: true,
    ...extra,
    // Pide a Baileys que sincronice el historial completo al vincular. Va
    // despues de ...extra para que no se pierda, pero respeta settings propios.
    settings: { syncFullHistory: true, ...((extra && extra.settings) || {}) },
  };
  const webhook = webhookConfig();
  if (webhook) body.webhook = webhook;
  try {
    const { data } = await client(baseURL).post('/instance/create', body);
    return data;
  } catch (err) {
    const status = err.response && err.response.status;
    // 403/409 "ya existe": otro proceso la creo antes -> se tolera.
    if ((status === 403 || status === 409) && /already|exist|in use|ya existe/i.test(upstreamMessage(err))) {
      return { instance: { instanceName: instanceName(), status: 'already_exists' } };
    }
    throw serviceError('crear instancia', err, baseURL);
  }
}

function normalizeConnect(data) {
  const root = (data && (data.data || data.response)) || data || {};
  const qr = root.qrcode || root.qrCode || {};
  return {
    base64: qr.base64 || root.base64 || null,
    code: qr.code || root.code || null,
    pairingCode: qr.pairingCode || root.pairingCode || null,
  };
}

function digitsOnly(value) {
  return String(value || '').replace(/\D/g, '');
}

// Obtiene el QR o, si se indica `number` (con codigo de pais), el codigo de
// vinculacion de 8 caracteres. Si la instancia no existe, la crea y reintenta.
async function getQrCode(options = {}) {
  const baseURL = await requireConfig();
  const number = digitsOnly(options.number);
  const params = number ? { number } : undefined;
  const path = `/instance/connect/${encodeURIComponent(instanceName())}`;

  const connect = async () => {
    const { data } = await client(baseURL).get(path, { params });
    return data;
  };

  let created = false;
  let data;
  try {
    data = await connect();
  } catch (err) {
    if (isHostingFallback(err)) throw serviceError('obtener QR', err, baseURL);
    if (!isInstanceMissing(err)) throw serviceError('obtener QR', err, baseURL);
    logger.info(`La instancia ${instanceName()} no existe en Evolution API: se crea automaticamente`);
    await createInstance();
    created = true;
    try {
      data = await connect();
    } catch (err2) {
      throw serviceError('obtener QR tras crear la instancia', err2, baseURL);
    }
  }

  const result = normalizeConnect(data);
  const state = extractState(data);
  return {
    success: true,
    instance: instanceName(),
    created,
    mode: number ? 'pairing' : 'qr',
    status: state ? mapConnectionStatus(state) : 'CONNECTING',
    base64: result.base64,
    code: result.code,
    pairingCode: result.pairingCode,
    qrcode: result,
    // Evolution a veces responde {count:0} mientras prepara la sesion.
    pending: !result.base64 && !result.pairingCode && !result.code,
  };
}

// Registra (o actualiza) el webhook de la instancia YA existente para que
// Evolution API envie los mensajes al backend. Idempotente.
async function setWebhook(options = {}) {
  const baseURL = await requireConfig();
  const url = env.WEBHOOK_URL || options.url;
  if (!url) {
    const e = new Error('Falta WEBHOOK_URL: no se sabe a que direccion enviar los mensajes');
    e.status = 503;
    throw e;
  }
  const cfg = { enabled: true, url, byEvents: false, base64: false, events: WEBHOOK_EVENTS };
  if (env.WEBHOOK_SECRET) cfg.headers = { 'x-webhook-token': env.WEBHOOK_SECRET };
  const path = `/webhook/set/${encodeURIComponent(instanceName())}`;
  try {
    await client(baseURL).post(path, { webhook: cfg });
  } catch (err) {
    const status = err.response && err.response.status;
    if (status !== 400 && status !== 422) throw serviceError('configurar webhook', err, baseURL);
    // Algunas versiones esperan el cuerpo sin el envoltorio "webhook".
    try {
      await client(baseURL).post(path, cfg);
    } catch (err2) {
      throw serviceError('configurar webhook', err2, baseURL);
    }
  }
  let verified = null;
  try {
    const { data } = await client(baseURL).get(`/webhook/find/${encodeURIComponent(instanceName())}`);
    const w = (data && data.webhook) || data || {};
    verified = Boolean(w.enabled && w.url === url);
  } catch (e) {
    /* la verificacion es informativa */
  }
  return { configured: true, verified, url, events: WEBHOOK_EVENTS, secretHeader: Boolean(env.WEBHOOK_SECRET) };
}

async function logoutInstance() {
  const baseURL = await requireConfig();
  try {
    const { data } = await client(baseURL).delete(`/instance/logout/${encodeURIComponent(instanceName())}`);
    return data;
  } catch (err) {
    if (isInstanceMissing(err)) return { status: 'SUCCESS', message: 'La instancia no existe; nada que cerrar' };
    throw serviceError('cerrar sesion', err, baseURL);
  }
}

// Elimina la instancia en Evolution API. Ademas de cerrar la sesion (logout),
// esto descarta credenciales, chats/contactos en cache y la configuracion de
// la instancia, de modo que una reconexion arranca limpia y no recupera nada
// de la sesion anterior. Tolerante a instancia inexistente.
async function deleteInstance() {
  const baseURL = await requireConfig();
  try {
    const { data } = await client(baseURL).delete(`/instance/delete/${encodeURIComponent(instanceName())}`);
    return data;
  } catch (err) {
    if (isInstanceMissing(err)) return { status: 'SUCCESS', message: 'La instancia no existe; nada que eliminar' };
    throw serviceError('eliminar instancia', err, baseURL);
  }
}

// Datos de la cuenta vinculada (telefono, nombre de perfil, JID). Mejor
// esfuerzo: nunca lanza; si Evolution no responde o no trae datos devuelve {}.
// Se usa para enriquecer la sesion activa, sin bloquear el estado/QR.
function pickAccountFromInstance(data, wantedInstance) {
  let list = [];
  if (Array.isArray(data)) list = data;
  else if (data && Array.isArray(data.instances)) list = data.instances;
  else if (data && typeof data === 'object') list = [data];
  if (!list.length) return {};
  const nameOf = (it) => {
    if (!it || typeof it !== 'object') return '';
    return String(
      it.name || it.instanceName || (it.instance && (it.instance.instanceName || it.instance.name)) || ''
    ).trim();
  };
  const chosen = (wantedInstance && list.find((it) => nameOf(it) === wantedInstance)) || list[0];
  if (!chosen || typeof chosen !== 'object') return {};
  const instance = chosen.instance && typeof chosen.instance === 'object' ? chosen.instance : {};
  const ownerRaw =
    chosen.ownerJid || chosen.owner || chosen.wuid || instance.ownerJid || instance.owner || null;
  const ownerJid = ownerRaw ? String(ownerRaw) : null;
  const phoneRaw = chosen.number || chosen.phone || ownerJid || null;
  const phone = phoneRaw ? digitsOnly(String(phoneRaw).split('@')[0]) || null : null;
  const profileName =
    String(chosen.profileName || chosen.pushName || instance.profileName || '').trim() || null;
  const state =
    chosen.connectionStatus || chosen.state || chosen.status ||
    instance.state || instance.status || null;
  return { ownerJid, phone, profileName, state };
}

async function getAccountInfo() {
  try {
    const baseURL = await requireConfig();
    const { data } = await client(baseURL).get('/instance/fetchInstances', {
      params: { instanceName: instanceName() },
      timeout: 4000,
    });
    return pickAccountFromInstance(data, instanceName());
  } catch (err) {
    return {};
  }
}

async function sendTextMessage(phone, text) {
  const baseURL = await requireConfig();
  const raw = String(phone || '').trim();
  // Evolution API acepta un JID completo para chats @lid; no hay que
  // reducirlo a digitos porque entonces lo interpreta como un telefono.
  const number = raw.includes('@') ? raw : digitsOnly(raw);
  try {
    const { data } = await client(baseURL).post(`/message/sendText/${encodeURIComponent(instanceName())}`, {
      number,
      text,
    });
    return {
      externalMessageId: (data && data.key && data.key.id) || (data && data.messageId) || null,
      raw: data,
    };
  } catch (err) {
    throw serviceError('enviar mensaje', err, baseURL);
  }
}

// ---------------------------------------------------------------------------
// Envios multimedia desde el panel (chat en vivo). Todos reciben el archivo
// como base64 (sin multipart: Vercel serverless + JSON es lo mas simple y
// estable). El limite real lo aplica el controller (~3 MB por archivo).
// ---------------------------------------------------------------------------
function recipientOf(phone) {
  const raw = String(phone || '').trim();
  return raw.includes('@') ? raw : digitsOnly(raw);
}

async function sendMediaMessage(phone, { mediatype, mimetype, fileName, caption, media }) {
  const baseURL = await requireConfig();
  try {
    const { data } = await client(baseURL).post(`/message/sendMedia/${encodeURIComponent(instanceName())}`, {
      number: recipientOf(phone),
      mediatype,
      mimetype,
      fileName,
      caption: caption || undefined,
      media,
    });
    return {
      externalMessageId: (data && data.key && data.key.id) || (data && data.messageId) || null,
      raw: data,
    };
  } catch (err) {
    throw serviceError('enviar archivo', err, baseURL);
  }
}

// Nota de voz de WhatsApp (no un archivo de audio adjunto).
async function sendAudioMessage(phone, { media, mimetype }) {
  const baseURL = await requireConfig();
  try {
    const { data } = await client(baseURL).post(`/message/sendAudio/${encodeURIComponent(instanceName())}`, {
      number: recipientOf(phone),
      audio: media,
      mimetype: mimetype || 'audio/ogg',
    });
    return {
      externalMessageId: (data && data.key && data.key.id) || (data && data.messageId) || null,
      raw: data,
    };
  } catch (err) {
    throw serviceError('enviar audio', err, baseURL);
  }
}

async function sendStickerMessage(phone, { sticker, mimetype }) {
  const baseURL = await requireConfig();
  try {
    const { data } = await client(baseURL).post(`/message/sendSticker/${encodeURIComponent(instanceName())}`, {
      number: recipientOf(phone),
      sticker,
      mimetype: mimetype || 'image/webp',
    });
    return {
      externalMessageId: (data && data.key && data.key.id) || (data && data.messageId) || null,
      raw: data,
    };
  } catch (err) {
    throw serviceError('enviar sticker', err, baseURL);
  }
}

async function sendContactMessage(phone, { name, phoneNumber }) {
  const baseURL = await requireConfig();
  const number = digitsOnly(phoneNumber);
  try {
    const { data } = await client(baseURL).post(`/message/sendContact/${encodeURIComponent(instanceName())}`, {
      number: recipientOf(phone),
      contact: [
        {
          fullName: name,
          wuid: number,
          phoneNumber: `+${number}`,
        },
      ],
    });
    return {
      externalMessageId: (data && data.key && data.key.id) || (data && data.messageId) || null,
      raw: data,
    };
  } catch (err) {
    throw serviceError('enviar contacto', err, baseURL);
  }
}

async function sendPollMessage(phone, { name, values, selectableCount = 1 }) {
  const baseURL = await requireConfig();
  try {
    const { data } = await client(baseURL).post(`/message/sendPoll/${encodeURIComponent(instanceName())}`, {
      number: recipientOf(phone),
      name,
      selectableCount,
      values,
    });
    return {
      externalMessageId: (data && data.key && data.key.id) || (data && data.messageId) || null,
      raw: data,
    };
  } catch (err) {
    throw serviceError('enviar encuesta', err, baseURL);
  }
}

// Evento de calendario: Evolution API no lo soporta en todas sus versiones.
// Se intenta la ruta nativa; si no existe (404) se devuelve null para que el
// controller envie un texto con los datos del evento como respaldo.
async function sendEventMessage(phone, { name, description, startTime, location }) {
  const baseURL = await requireConfig();
  try {
    const { data } = await client(baseURL).post(`/message/sendEvent/${encodeURIComponent(instanceName())}`, {
      number: recipientOf(phone),
      name,
      description,
      startTime,
      location,
    });
    return {
      externalMessageId: (data && data.key && data.key.id) || (data && data.messageId) || null,
      raw: data,
    };
  } catch (err) {
    const status = err && err.response && err.response.status;
    if (status === 404 || status === 405) return null;
    throw serviceError('enviar evento', err, baseURL);
  }
}

// Nombre del contacto tal como lo tiene guardado el telefono vinculado
// (agenda de WhatsApp). Evolution API lo expone en chat/findContacts. Es
// "mejor esfuerzo": ante cualquier fallo devuelve null y no frena el bot.
async function findContactName(phoneOrJid) {
  try {
    const baseURL = await requireConfig();
    const raw = String(phoneOrJid || '').trim();
    if (!raw) return null;
    const jid = raw.includes('@') ? raw : `${digitsOnly(raw)}@s.whatsapp.net`;
    const { data } = await client(baseURL).post(
      `/chat/findContacts/${encodeURIComponent(instanceName())}`,
      { where: { remoteJid: jid } },
      { timeout: 4000 }
    );
    const list = Array.isArray(data) ? data : data && Array.isArray(data.contacts) ? data.contacts : [];
    const digits = digitsOnly(raw);
    for (const c of list) {
      const name = String((c && (c.pushName || c.name || c.verifiedName)) || '').trim();
      if (name.length >= 2 && /\p{L}/u.test(name) && name.replace(/\D/g, '') !== digits) return name.slice(0, 150);
    }
    return null;
  } catch (err) {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Sincronizacion con WhatsApp real (Chat en Vivo)
// Evolution API v2 expone el historial de la instancia mediante /chat/find*.
// Todas normalizan las distintas formas de respuesta (array directo,
// {records}, {messages:{records}}, {contacts}/{chats}) y lanzan serviceError
// si el proveedor falla, para que el sincronizador lo registre y reintente.
// ---------------------------------------------------------------------------
function normalizeList(data, keys = []) {
  if (Array.isArray(data)) return data;
  if (!data || typeof data !== 'object') return [];
  for (const key of keys) {
    if (Array.isArray(data[key])) return data[key];
  }
  if (Array.isArray(data.records)) return data.records;
  if (Array.isArray(data.data)) return data.data;
  return [];
}

function optionTimeout(options, fallback = 20000, max = 30000) {
  const n = parseInt(options && options.timeoutMs, 10);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(Math.max(n, 2000), max);
}

async function findChats(options = {}) {
  const baseURL = await requireConfig();
  try {
    const { timeoutMs: _timeoutMs, ...body } = options && typeof options === 'object' ? options : {};
    const { data } = await client(baseURL).post(
      `/chat/findChats/${encodeURIComponent(instanceName())}`,
      body,
      { timeout: optionTimeout(options, 20000) }
    );
    return normalizeList(data, ['chats', 'records']);
  } catch (err) {
    throw serviceError('listar chats', err, baseURL);
  }
}

async function findContacts(options = {}) {
  const baseURL = await requireConfig();
  try {
    const { timeoutMs: _timeoutMs, ...body } = options && typeof options === 'object' ? options : {};
    const { data } = await client(baseURL).post(
      `/chat/findContacts/${encodeURIComponent(instanceName())}`,
      body,
      { timeout: optionTimeout(options, 20000) }
    );
    return normalizeList(data, ['contacts', 'records']);
  } catch (err) {
    throw serviceError('listar contactos', err, baseURL);
  }
}

async function findMessages(remoteJid, options = {}) {
  const baseURL = await requireConfig();
  const jid = String(remoteJid || '').trim();
  if (!jid) return { records: [], total: 0, pages: 0, page: 1 };
  const page = Math.max(parseInt(options.page, 10) || 1, 1);
  const offset = Math.min(Math.max(parseInt(options.offset, 10) || 50, 1), 200);
  try {
    const { data } = await client(baseURL).post(
      `/chat/findMessages/${encodeURIComponent(instanceName())}`,
      { where: { key: { remoteJid: jid } }, page, offset },
      { timeout: optionTimeout(options, 25000, 30000) }
    );
    const root = (data && data.messages) || data || {};
    const records = Array.isArray(data)
      ? data
      : Array.isArray(root.records)
        ? root.records
        : normalizeList(data, ['messages', 'records']);
    return {
      records,
      total: Number(root.total) || records.length,
      pages: Number(root.pages) || 1,
      page: Number(root.currentPage || root.page) || page,
    };
  } catch (err) {
    throw serviceError('listar mensajes', err, baseURL);
  }
}

// Archivo multimedia historico en base64: Evolution lo desencripta con la
// sesion viva de Baileys. Puede fallar (400) si el archivo ya no existe en
// el telefono; el llamador lo trata como "media no disponible".
async function getBase64FromMediaMessage({ key, message, timeoutMs } = {}) {
  const baseURL = await requireConfig();
  if (!key || !key.id) return null;
  try {
    const body = { message: { key, ...(message ? { message } : {}) }, convertToMp4: false };
    const { data } = await client(baseURL).post(
      `/chat/getBase64FromMediaMessage/${encodeURIComponent(instanceName())}`,
      body,
      { timeout: optionTimeout({ timeoutMs }, 25000, 30000) }
    );
    return data || null;
  } catch (err) {
    throw serviceError('descargar archivo multimedia', err, baseURL);
  }
}

// Foto de perfil publica del contacto (mejor esfuerzo: nunca lanza).
async function fetchProfilePicture(number) {
  const raw = String(number || '').trim();
  if (!raw) return null;
  try {
    const baseURL = await requireConfig();
    const target = raw.includes('@') ? raw : digitsOnly(raw);
    const { data } = await client(baseURL).post(
      `/chat/fetchProfilePictureUrl/${encodeURIComponent(instanceName())}`,
      { number: target },
      { timeout: 8000 }
    );
    const url = data && (data.profilePictureUrl || data.picture || data.url);
    return typeof url === 'string' && /^https?:\/\//i.test(url) ? url : null;
  } catch (err) {
    return null;
  }
}

// Perfil publico (nombre, foto, estado) de un numero (mejor esfuerzo).
async function fetchProfile(number) {
  const raw = String(number || '').trim();
  if (!raw) return null;
  try {
    const baseURL = await requireConfig();
    const target = raw.includes('@') ? raw : digitsOnly(raw);
    const { data } = await client(baseURL).post(
      `/chat/fetchProfile/${encodeURIComponent(instanceName())}`,
      { number: target },
      { timeout: 8000 }
    );
    return data || null;
  } catch (err) {
    return null;
  }
}

// Ajustes de la instancia (p. ej. syncFullHistory en instancias ya creadas).
// Mejor esfuerzo: algunas versiones de Evolution no traen la ruta.
async function setSettings(settings = {}) {
  const baseURL = await requireConfig();
  try {
    const { data } = await client(baseURL).post(
      `/settings/set/${encodeURIComponent(instanceName())}`,
      settings && typeof settings === 'object' ? settings : {},
      { timeout: 8000 }
    );
    return data;
  } catch (err) {
    logger.warn({ err: err.message }, 'No se pudieron aplicar los ajustes de la instancia en Evolution API');
    return null;
  }
}

// Borra un mensaje enviado por el bot para todos en WhatsApp (delete for
// everyone). Evolution API expone esto segun la version/edicion:
// se prueban todas las variantes conocidas y se informa si ninguna
// funciona (la version actual del servidor puede no traer la ruta).
async function revokeMessage({ externalId, chatJid, fromMe = true }) {
  const baseURL = await requireConfig();
  const inst = encodeURIComponent(instanceName());
  const key = { id: externalId, remoteJid: chatJid, fromMe: Boolean(fromMe) };
  const variantes = [
    ['delete', `/message/revoke/${inst}`, { key }],
    ['post', `/message/revoke/${inst}`, { key }],
    ['delete', `/chat/revokeMessage/${inst}`, { id: externalId, remoteJid: chatJid, fromMe: Boolean(fromMe) }],
    ['post', `/chat/revokeMessage/${inst}`, { id: externalId, remoteJid: chatJid, fromMe: Boolean(fromMe) }],
  ];
  let lastErr = null;
  for (const [method, path, body] of variantes) {
    try {
      await client(baseURL)[method](path, method === 'delete' ? { data: body } : body);
      return { revoked: true, endpoint: path };
    } catch (err) {
      lastErr = err;
      // 404 = la ruta no existe en esta version: probar la siguiente.
      // Otros errores (400/403/500) tambien: el cuerpo o el estado difieren.
    }
  }
  const detalle = serviceError('borrar en WhatsApp', lastErr, baseURL);
  return { revoked: false, error: detalle.message };
}

module.exports = {
  checkConnection,
  getConnectionState,
  createInstance,
  getQrCode,
  logoutInstance,
  deleteInstance,
  getAccountInfo,
  setWebhook,
  sendTextMessage,
  sendMediaMessage,
  sendAudioMessage,
  sendStickerMessage,
  sendContactMessage,
  sendPollMessage,
  sendEventMessage,
  findContactName,
  findChats,
  findContacts,
  findMessages,
  getBase64FromMediaMessage,
  fetchProfilePicture,
  fetchProfile,
  setSettings,
  revokeMessage,
  mapConnectionStatus,
  getBaseUrl,
  clearUrlCache,
  clearConnectionCache,
};
