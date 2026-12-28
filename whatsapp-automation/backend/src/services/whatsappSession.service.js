// Servicio de sesion de WhatsApp (whatsapp_sessions).
//
// Una "sesion" es cada vinculacion real de WhatsApp por QR:
//   - al conectar (status/QR/webhook) se crea o enriquece la sesion CONNECTED;
//   - las conversaciones nuevas (entrantes, panel, worker, asistente) se
//     asocian a la sesion activa (conversations.session_id);
//   - la bandeja "Chat en Vivo" solo muestra conversaciones de la sesion
//     activa mientras la conexion real con Evolution API este CONNECTED;
//   - al desconectar se cierra la sesion en Evolution (logout + delete de la
//     instancia, lo que borra credenciales/cache del proveedor) y se marca la
//     sesion como DISCONNECTED. Las conversaciones y mensajes NO se borran:
//     quedan como historial permanente (pestana Conversaciones / CRM).
//
// Cada nueva vinculacion crea una sesion nueva (aunque sea la misma cuenta),
// por lo que las conversaciones de sesiones anteriores nunca reaparecen.

const env = require('../config/env');
const evolutionService = require('./evolution.service');
const whatsappSessionModel = require('../models/whatsappSession.model');
const logger = require('../utils/logger');

function digitsOnly(value) {
  return String(value || '').replace(/\D/g, '');
}

function currentInstanceName() {
  return String(env.EVOLUTION_INSTANCE || '').trim();
}

function fallbackAccountKey() {
  return `instance:${currentInstanceName() || 'default'}`;
}

// Minusculas, sin sufijo de dispositivo (:12) y con dominio s.whatsapp.net si
// solo llegan digitos. Devuelve null si no hay nada util.
function normalizeOwnerJid(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  const lower = raw.toLowerCase();
  if (lower.includes('@')) {
    const [userPart, domainPart] = lower.split('@');
    const user = userPart.split(':')[0].trim();
    const domain = String(domainPart || '').trim();
    if (!user || !domain) return null;
    return `${user}@${domain}`;
  }
  const digits = digitsOnly(lower);
  if (!digits) return null;
  return `${digits}@s.whatsapp.net`;
}

// Telefono visible (solo digitos) a partir de un JID.
function phoneFromJid(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  const user = raw.split('@')[0].split(':')[0];
  const digits = digitsOnly(user);
  return digits || null;
}

function normalizePhone(value) {
  if (value === null || value === undefined) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  const digits = digitsOnly(raw.includes('@') ? raw.split('@')[0].split(':')[0] : raw);
  return digits || null;
}

// true para claves de cuenta reales (phone:<digits> o una clave explicita
// valida). Las claves "instance:<nombre>" son solo un relleno de respaldo.
function isRealAccountKey(value) {
  const key = String(value || '').trim();
  if (!key) return false;
  return !/^instance:/i.test(key);
}

function buildAccountKey({ accountKey, phone, ownerJid } = {}) {
  if (isRealAccountKey(accountKey)) return String(accountKey).trim();
  const p = normalizePhone(phone) || phoneFromJid(ownerJid);
  if (p) return `phone:${p}`;
  return '';
}

// Normaliza la informacion de cuenta que llega del proveedor, del panel o del
// webhook a una forma estable.
function normalizeInfo(info = {}) {
  const source = info && typeof info === 'object' ? info : {};
  const ownerJid = normalizeOwnerJid(source.ownerJid || source.owner || source.wuid || null);
  const phone = normalizePhone(source.phone || source.number) || phoneFromJid(ownerJid);
  const profileName = String(source.profileName || source.pushName || '').trim() || null;
  const accountKey = buildAccountKey({ accountKey: source.accountKey, phone, ownerJid });
  return { ownerJid, phone, profileName, accountKey };
}

function nonEmptyFields(obj) {
  const out = {};
  for (const key of Object.keys(obj || {})) {
    const val = obj[key];
    if (val !== null && val !== undefined && val !== '') out[key] = val;
  }
  return out;
}

function accountFromRow(row) {
  if (!row) return null;
  return {
    phone: row.phone || null,
    profile_name: row.profile_name || null,
    owner_jid: row.owner_jid || null,
  };
}

// Datos de la cuenta desde Evolution API (mejor esfuerzo; nunca lanza).
async function providerInfo() {
  try {
    if (!evolutionService || typeof evolutionService.getAccountInfo !== 'function') return {};
    const raw = await evolutionService.getAccountInfo();
    if (!raw || typeof raw !== 'object') return {};
    return normalizeInfo({
      ownerJid: raw.ownerJid,
      phone: raw.phone,
      profileName: raw.profileName,
      accountKey: raw.accountKey,
    });
  } catch (err) {
    return {};
  }
}

function updatesFor(active, candidate) {
  const updates = { accountKey: null, ownerJid: null, phone: null, profileName: null };
  // Una cuenta real nunca se pisa por otra sin abrir una sesion nueva; aqui
  // solo se completa la clave cuando la sesion era un respaldo o estaba vacia.
  if (!isRealAccountKey(active.account_key)) {
    if (candidate.accountKey && isRealAccountKey(candidate.accountKey)) {
      updates.accountKey = candidate.accountKey;
    } else if (candidate.accountKey && !active.account_key) {
      updates.accountKey = candidate.accountKey;
    }
  }
  if (candidate.ownerJid && candidate.ownerJid !== active.owner_jid) updates.ownerJid = candidate.ownerJid;
  if (candidate.phone && candidate.phone !== active.phone) updates.phone = candidate.phone;
  if (candidate.profileName && candidate.profileName !== active.profile_name) {
    updates.profileName = candidate.profileName;
  }
  return updates;
}

// Devuelve la sesion activa (CONNECTED), creandola o enriqueciendola segun
// la identidad recibida. Si llega una cuenta real distinta a la activa, cierra
// la anterior y abre una sesion nueva (cambio de cuenta vinculada).
// Devuelve null si la base de datos no responde (no rompe el flujo llamador).
async function ensureActiveSession(rawInfo = {}) {
  const incoming = normalizeInfo(rawInfo || {});
  let active;
  try {
    active = await whatsappSessionModel.findActive();
  } catch (err) {
    logger.warn({ err: err.message }, 'No se pudo leer la sesion activa de WhatsApp');
    return null;
  }

  if (
    active
    && isRealAccountKey(active.account_key)
    && incoming.accountKey
    && isRealAccountKey(incoming.accountKey)
    && String(active.account_key) !== String(incoming.accountKey)
  ) {
    try {
      await whatsappSessionModel.deactivateActive();
      active = null;
    } catch (err) {
      logger.warn({ err: err.message }, 'No se pudo cerrar la sesion anterior al cambiar de cuenta');
    }
  }

  if (!active) {
    let finalInfo = incoming;
    const lacksIdentity = !finalInfo.accountKey && !finalInfo.phone && !finalInfo.ownerJid;
    if (!finalInfo.accountKey || lacksIdentity) {
      const provider = await providerInfo();
      if (provider.accountKey || provider.phone || provider.ownerJid) {
        finalInfo = { ...provider, ...nonEmptyFields(incoming) };
      }
    }
    const accountKey = finalInfo.accountKey || fallbackAccountKey();
    try {
      return await whatsappSessionModel.createActive({
        instanceName: currentInstanceName(),
        accountKey,
        ownerJid: finalInfo.ownerJid,
        phone: finalInfo.phone,
        profileName: finalInfo.profileName,
      });
    } catch (err) {
      logger.warn({ err: err.message }, 'No se pudo crear la sesion activa de WhatsApp');
      return null;
    }
  }

  let candidate = incoming;
  const hasIncomingIdentity = Boolean(incoming.accountKey || incoming.phone || incoming.ownerJid);
  const activeIsFallback = !isRealAccountKey(active.account_key);
  const missingIdentity = !active.phone && !active.owner_jid;
  if ((activeIsFallback || missingIdentity) && !hasIncomingIdentity) {
    const provider = await providerInfo();
    if (provider.accountKey || provider.phone || provider.ownerJid) {
      candidate = { ...provider, ...nonEmptyFields(incoming) };
    }
  }

  // El proveedor pudo revelar una cuenta distinta a la que estaba activa:
  // se abre una sesion nueva para no mezclar conversaciones entre cuentas.
  if (
    candidate.accountKey
    && isRealAccountKey(candidate.accountKey)
    && isRealAccountKey(active.account_key)
    && String(candidate.accountKey) !== String(active.account_key)
  ) {
    try {
      await whatsappSessionModel.deactivateActive();
      return await whatsappSessionModel.createActive({
        instanceName: currentInstanceName(),
        accountKey: candidate.accountKey,
        ownerJid: candidate.ownerJid,
        phone: candidate.phone,
        profileName: candidate.profileName,
      });
    } catch (err) {
      logger.warn({ err: err.message }, 'No se pudo cambiar la sesion activa de WhatsApp');
      return active;
    }
  }

  const updates = updatesFor(active, candidate);
  if (!Object.values(updates).some((val) => val !== null)) return active;
  try {
    const updated = await whatsappSessionModel.updateMetadata(active.id, updates);
    return updated || active;
  } catch (err) {
    logger.warn({ err: err.message }, 'No se pudo actualizar la sesion de WhatsApp');
    return active;
  }
}

// Sincroniza el estado de conexion real con la sesion en base de datos.
// CONNECTED -> asegura sesion activa y adjunta session_id/account.
// DISCONNECTED -> cierra la sesion activa (no la borra) y limpia la cuenta.
// CONNECTING/ERROR -> no toca la sesion; informa si habia una activa.
async function syncConnection(connection = {}) {
  const base = connection && typeof connection === 'object' ? connection : {};
  const status = String(base.status || 'DISCONNECTED').toUpperCase();

  if (status === 'CONNECTED') {
    const session = await ensureActiveSession({
      ownerJid: base.ownerJid,
      phone: base.phone,
      profileName: base.profileName,
      accountKey: base.accountKey,
    });
    return {
      ...base,
      status: 'CONNECTED',
      connected: true,
      session_id: session ? session.id : null,
      account: accountFromRow(session),
    };
  }

  if (status === 'DISCONNECTED') {
    try {
      await whatsappSessionModel.deactivateActive();
    } catch (err) {
      logger.warn({ err: err.message }, 'No se pudo marcar la sesion de WhatsApp como desconectada');
    }
    return { ...base, status: 'DISCONNECTED', connected: false, session_id: null, account: null };
  }

  let session = null;
  try {
    session = await whatsappSessionModel.findActive();
  } catch (err) {
    session = null;
  }
  return {
    ...base,
    connected: false,
    session_id: session ? session.id : null,
    account: accountFromRow(session),
  };
}

async function getActiveSession() {
  try {
    return await whatsappSessionModel.findActive();
  } catch (err) {
    return null;
  }
}

// Sesion realmente utilizable por el panel/envios: debe existir en BD Y la
// conexion con Evolution debe estar CONNECTED. Si no hay sesion activa NO se
// crea una automaticamente (evita "resucitar" una sesion tras desconectar);
// si Evolution dice DISCONNECTED se cierra la sesion activa.
async function getLiveSession() {
  try {
    const active = await whatsappSessionModel.findActive();
    if (!active) return null;
    const connection = await evolutionService.checkConnection();
    if (connection && connection.status === 'CONNECTED') return active;
    if (connection && connection.status === 'DISCONNECTED') {
      try {
        await whatsappSessionModel.deactivateActive();
      } catch (err) {
        logger.warn({ err: err.message }, 'No se pudo cerrar la sesion inactiva de WhatsApp');
      }
    }
    return null;
  } catch (err) {
    return null;
  }
}

// Resolucion de sesion para mensajes entrantes (webhook). Si ya hay sesion
// activa se usa; si no existe pero Evolution confirma que la instancia esta
// CONNECTED (p. ej. primera vez tras el deploy) se crea la sesion. Si no hay
// conexion real, el mensaje se descarta (no se resucitan datos de una sesion
// cerrada). Nunca lanza.
async function resolveSessionForIntake() {
  try {
    const active = await whatsappSessionModel.findActive();
    if (active) return active;
    const connection = await evolutionService.checkConnection({ fresh: true });
    if (connection && connection.status === 'CONNECTED') {
      return await ensureActiveSession({});
    }
    return null;
  } catch (err) {
    return null;
  }
}

// Desvincula WhatsApp por completo:
//   1) logout en Evolution (cierra Baileys y borra credenciales de la sesion),
//   2) delete de la instancia (descarta cache/chats/contactos y config),
//   3) marca DISCONNECTED la sesion activa en BD.
// Los pasos del proveedor son independientes: si uno falla se intenta el otro
// y la sesion local se cierra igual. Solo si falla la BD se lanza error 503.
async function disconnect() {
  const errors = [];
  let logout = null;
  let instanceDeleted = null;
  let sessionsClosed = 0;

  try {
    logout = await evolutionService.logoutInstance();
  } catch (err) {
    errors.push({ step: 'logout', message: err.message, status: err.status || null });
  }

  try {
    if (typeof evolutionService.deleteInstance === 'function') {
      instanceDeleted = await evolutionService.deleteInstance();
    } else {
      errors.push({ step: 'delete', message: 'Evolution API cliente no soporta eliminar instancia', status: null });
    }
  } catch (err) {
    errors.push({ step: 'delete', message: err.message, status: err.status || null });
  }

  let dbError = null;
  try {
    const closed = await whatsappSessionModel.deactivateActive();
    sessionsClosed = typeof closed === 'number' ? closed : Number(closed) || 0;
  } catch (err) {
    dbError = err;
  } finally {
    try {
      if (typeof evolutionService.clearConnectionCache === 'function') evolutionService.clearConnectionCache();
    } catch (err) {
      /* la cache se limpia sola en 5 s */
    }
  }

  if (dbError) {
    const err = new Error(`No se pudo cerrar la sesion de WhatsApp en la base de datos: ${dbError.message}`);
    err.status = 503;
    err.code = 'SESSION_CLOSE_FAILED';
    err.errors = errors;
    throw err;
  }

  if (errors.length >= 2) {
    const err = new Error(
      `No se pudo desconectar WhatsApp en Evolution API: ${errors.map((e) => `${e.step}: ${e.message}`).join('; ')}`
    );
    err.status = errors.some((e) => e.status === 503) ? 503 : 502;
    err.code = 'PROVIDER_DISCONNECT_FAILED';
    err.errors = errors;
    throw err;
  }

  return {
    status: 'DISCONNECTED',
    connected: false,
    session_id: null,
    account: null,
    logout,
    instance_deleted: instanceDeleted,
    sessions_closed: sessionsClosed,
    errors,
  };
}

module.exports = {
  normalizeOwnerJid,
  phoneFromJid,
  normalizePhone,
  isRealAccountKey,
  buildAccountKey,
  normalizeInfo,
  ensureActiveSession,
  syncConnection,
  getActiveSession,
  getLiveSession,
  resolveSessionForIntake,
  disconnect,
  accountFromRow,
};
