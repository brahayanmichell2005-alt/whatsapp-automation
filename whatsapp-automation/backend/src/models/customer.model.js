// Modelo de acceso a datos para la tabla `customers`.
// El CRUD completo via API REST se expone en customer.routes.js;
// aqui solo van las funciones de acceso a datos.

const { pool } = require('../config/database');

// Un nombre es util si tiene al menos 2 caracteres y alguna letra: descarta
// null, ".", "-", "..", solo digitos, etc. (pushName vacio o de relleno).
function isUsableName(name) {
  if (typeof name !== 'string') return false;
  const n = name.trim();
  return n.length >= 2 && /\p{L}/u.test(n);
}

async function setName(id, name) {
  const { rows } = await pool.query('UPDATE customers SET name = $1 WHERE id = $2 RETURNING *', [
    String(name).trim().slice(0, 150),
    id,
  ]);
  return rows[0] || null;
}

async function findByPhone(phone) {
  const { rows } = await pool.query('SELECT * FROM customers WHERE phone = $1 LIMIT 1', [phone]);
  return rows[0] || null;
}

async function findById(id) {
  const { rows } = await pool.query('SELECT * FROM customers WHERE id = $1 LIMIT 1', [id]);
  return rows[0] || null;
}

async function create({ phone, name = null, email = null, remoteJid = null }) {
  const { rows } = await pool.query(
    'INSERT INTO customers (phone, name, email, remote_jid) VALUES ($1, $2, $3, $4) RETURNING *',
    [phone, name, email, remoteJid]
  );
  return rows[0];
}

// Busca por telefono; si no existe, lo crea. Usado por el webhook para
// "identificar o crear cliente". Si dos webhooks llegan a la vez para el mismo
// telefono nuevo, ON CONFLICT evita el error de duplicado y se relee el cliente.
// `remoteJid` solo se usa para chats @lid sin telefono alternativo: es el unico
// identificador al que Evolution API puede enviar la respuesta.
async function findOrCreateByPhone(phone, name = null, remoteJid = null) {
  const existing = await findByPhone(phone);
  if (existing) {
    let current = existing;
    if (remoteJid && current.remote_jid !== remoteJid) {
      const { rows } = await pool.query(
        'UPDATE customers SET remote_jid = $1 WHERE id = $2 RETURNING *',
        [remoteJid, current.id]
      );
      current = rows[0] || current;
    }
    // Antes el nombre solo se guardaba al crear el cliente: si el primer
    // mensaje llegaba sin pushName (o con "."), quedaba asi para siempre.
    if (!isUsableName(current.name) && isUsableName(name)) {
      current = (await setName(current.id, name)) || current;
    }
    return current;
  }

  const { rows } = await pool.query(
    `INSERT INTO customers (phone, name, remote_jid) VALUES ($1, $2, $3)
     ON CONFLICT (phone) DO NOTHING
     RETURNING *`,
    [phone, isUsableName(name) ? String(name).trim() : null, remoteJid]
  );
  const created = rows[0] || (await findByPhone(phone));
  if (created && remoteJid && created.remote_jid !== remoteJid) {
    const { rows: updated } = await pool.query(
      'UPDATE customers SET remote_jid = $1 WHERE id = $2 RETURNING *',
      [remoteJid, created.id]
    );
    return updated[0] || created;
  }
  return created;
}

async function updateClassification(id, { interestType, interestLevel }) {
  const { rows } = await pool.query(
    'UPDATE customers SET interest_type = $1, interest_level = $2 WHERE id = $3 RETURNING *',
    [interestType, interestLevel, id]
  );
  return rows[0] || null;
}

async function touchLastMessage(id) {
  await pool.query('UPDATE customers SET last_message_at = NOW() WHERE id = $1', [id]);
}

// Fecha real del ultimo mensaje (sincronizacion de historial): solo avanza,
// nunca retrocede si llega un mensaje antiguo despues de uno nuevo.
async function touchLastMessageAt(id, at) {
  await pool.query(
    `UPDATE customers
        SET last_message_at = GREATEST(COALESCE(last_message_at, $2::timestamptz), $2::timestamptz)
      WHERE id = $1`,
    [id, at]
  );
}

// Busca un cliente por su JID completo de WhatsApp (chats @lid guardados en
// remote_jid). Evita duplicar el contacto cuando el proveedor identifica el
// chat solo con el LID.
async function findByRemoteJid(remoteJid) {
  if (!remoteJid) return null;
  const { rows } = await pool.query('SELECT * FROM customers WHERE remote_jid = $1 LIMIT 1', [remoteJid]);
  return rows[0] || null;
}

// Actualiza el perfil publico del contacto (nombre, foto, JID) sin pisar
// datos utiles ya guardados. `fillName` solo reemplaza nombres vacios o de
// relleno (misma regla que findOrCreateByPhone).
async function updateContactProfile(id, {
  name = null,
  avatarUrl = null,
  remoteJid = null,
  fillName = false,
} = {}) {
  const { rows } = await pool.query(
    `UPDATE customers
        SET name = CASE WHEN $2::boolean THEN COALESCE($3, name) ELSE name END,
            avatar_url = COALESCE($4, avatar_url),
            remote_jid = COALESCE($5, remote_jid)
      WHERE id = $1
      RETURNING *`,
    [id, fillName === true, name || null, avatarUrl || null, remoteJid || null]
  );
  return rows[0] || null;
}

// Avance automatico del embudo: solo aplica si la etapa destino es mayor que
// la actual. Asi una etapa puesta a mano (o CERRADO) nunca retrocede.
async function advanceFunnelStage(id, stage) {
  const order = { NUEVO: 1, NEGOCIANDO: 2, CERRADO: 3 };
  if (!order[stage]) return null;
  const { rows } = await pool.query(
    `UPDATE customers
        SET funnel_stage = $2
      WHERE id = $1
        AND CASE funnel_stage WHEN 'NUEVO' THEN 1 WHEN 'NEGOCIANDO' THEN 2 WHEN 'CERRADO' THEN 3 ELSE 0 END < $3
      RETURNING *`,
    [id, stage, order[stage]]
  );
  return rows[0] || null;
}

// ---------------------------------------------------------------------
// Memoria de largo plazo por cliente (columna ai_profile). La IA resume
// la conversacion cada N mensajes y guarda aqui lo importante (que busca,
// presupuesto, preferencias); el resumen se inyecta en el prompt de la
// IA en los mensajes siguientes, asi el bot "recuerda" aunque cambien los
// dias o se limpie el historial reciente.
// ---------------------------------------------------------------------
let aiProfileReady = false;
async function ensureAiProfile() {
  if (aiProfileReady) return;
  await pool.query('ALTER TABLE customers ADD COLUMN IF NOT EXISTS ai_profile TEXT');
  aiProfileReady = true;
}

async function updateAiProfile(id, profileText) {
  await ensureAiProfile();
  const { rows } = await pool.query(
    'UPDATE customers SET ai_profile = $1 WHERE id = $2 RETURNING ai_profile',
    [profileText, id]
  );
  return rows[0] || null;
}

// El SELECT * de findByPhone/findOrCreate ya trae ai_profile si existe;
// si la columna se acaba de crear en este proceso, se recarga el cliente.
async function getAiProfile(id) {
  await ensureAiProfile();
  const { rows } = await pool.query(
    'SELECT ai_profile FROM customers WHERE id = $1 LIMIT 1',
    [id]
  );
  return (rows[0] && rows[0].ai_profile) || null;
}

function escapeLike(value) {
  return String(value).replace(/[\\%_]/g, '\\$&');
}

// WHERE parametrizado compartido por list() y count(): busqueda por nombre,
// telefono o correo (ILIKE sin comodines accidentales) y filtros exactos de
// estado e interes. Si la busqueda tiene digitos, tambien busca en el telefono
// aunque el usuario escriba separadores (+, espacios, guiones).
function buildCustomerFilter({ search = '', status = '', interestType = '' } = {}) {
  const conditions = [];
  const params = [];

  if (status) {
    params.push(status);
    conditions.push(`status = $${params.length}`);
  }
  if (interestType) {
    params.push(interestType);
    conditions.push(`interest_type = $${params.length}`);
  }

  const term = String(search || '').trim().slice(0, 120);
  if (term) {
    params.push(`%${escapeLike(term)}%`);
    const idx = params.length;
    conditions.push(
      `(name ILIKE $${idx} ESCAPE '\\' OR phone ILIKE $${idx} ESCAPE '\\' OR COALESCE(email, '') ILIKE $${idx} ESCAPE '\\')`
    );
    const digits = term.replace(/\D/g, '');
    if (digits.length >= 3 && digits !== term) {
      params.push(`%${digits}%`);
      conditions.push(`phone ILIKE $${params.length} ESCAPE '\\'`);
    }
  }

  return {
    where: conditions.length ? `WHERE ${conditions.join(' AND ')}` : '',
    params,
  };
}

async function list({ limit = 50, offset = 0, search = '', status = '', interestType = '' } = {}) {
  const { where, params } = buildCustomerFilter({ search, status, interestType });
  const safeLimit = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 200);
  const safeOffset = Math.max(parseInt(offset, 10) || 0, 0);
  const { rows } = await pool.query(
    `SELECT * FROM customers ${where}
      ORDER BY updated_at DESC, id DESC
      LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, safeLimit, safeOffset]
  );
  return rows;
}

async function count({ search = '', status = '', interestType = '' } = {}) {
  const { where, params } = buildCustomerFilter({ search, status, interestType });
  const { rows } = await pool.query(
    `SELECT COUNT(*)::int AS total FROM customers ${where}`,
    params
  );
  return rows[0] ? Number(rows[0].total) || 0 : 0;
}

// Busqueda liviana para el asistente (chat del panel): nombre o telefono.
// Devuelve solo lo necesario para responder, sin exponer toda la ficha.
async function search(text, limit = 5) {
  const clean = String(text || '').trim().slice(0, 80);
  if (clean.length < 2) return [];
  const palabras = clean
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3)
    .slice(0, 4);
  const digits = clean.replace(/\D/g, '');
  const conditions = [];
  const params = [];
  palabras.forEach((w) => {
    params.push(`%${w}%`);
    conditions.push(`name ILIKE $${params.length}`);
  });
  if (digits.length >= 3) {
    params.push(`%${digits}%`);
    conditions.push(`phone ILIKE $${params.length}`);
  }
  if (!conditions.length) return [];
  const top = Math.min(Math.max(Number(limit) || 5, 1), 10);
  try {
    const { rows } = await pool.query(
      `SELECT id, name, phone, status, interest_type, interest_level, funnel_stage, last_message_at
         FROM customers
        WHERE ${conditions.join(' OR ')}
        ORDER BY last_message_at DESC NULLS LAST, id DESC
        LIMIT ${top}`,
      params
    );
    return rows;
  } catch {
    return [];
  }
}

// Varios clientes por id (para audiencias de campana por lista manual).
async function listByIds(ids) {
  const clean = (ids || []).map(Number).filter(Number.isFinite);
  if (!clean.length) return [];
  const { rows } = await pool.query(
    `SELECT * FROM customers WHERE id = ANY($1::int[])`,
    [clean]
  );
  return rows;
}

async function update(id, fields) {
  // funnel_stage/notes/ai_paused: suite de ventas (embudo, notas, IA en pausa
  // para clientes VIP). El controller valida los valores antes de llegar aqui.
  const allowed = ['name', 'email', 'status', 'interest_type', 'interest_level', 'notes', 'funnel_stage', 'ai_paused'];
  const keys = Object.keys(fields).filter((k) => allowed.includes(k));
  if (keys.length === 0) return findById(id);

  // Los nombres de columna salen de la lista blanca `allowed`, nunca del usuario.
  const setClause = keys.map((k, i) => `${k} = $${i + 1}`).join(', ');
  const values = keys.map((k) => fields[k]);
  const { rows } = await pool.query(
    `UPDATE customers SET ${setClause} WHERE id = $${keys.length + 1} RETURNING *`,
    [...values, id]
  );
  return rows[0] || null;
}

async function remove(id) {
  await pool.query('DELETE FROM customers WHERE id = $1', [id]);
}

module.exports = {
  findByPhone,
  findById,
  create,
  findOrCreateByPhone,
  isUsableName,
  setName,
  updateClassification,
  touchLastMessage,
  touchLastMessageAt,
  findByRemoteJid,
  updateContactProfile,
  advanceFunnelStage,
  list,
  count,
  search,
  listByIds,
  update,
  remove,
  ensureAiProfile,
  updateAiProfile,
  getAiProfile,
};
