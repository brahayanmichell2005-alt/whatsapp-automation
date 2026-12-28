// Modelo de acceso a datos para `whatsapp_sessions` (sesiones vinculadas de
// WhatsApp). Solo puede existir una fila CONNECTED a la vez: lo garantiza el
// indice unico parcial uq_whatsapp_sessions_active.
//
// Cada vinculacion (QR) crea una sesion nueva. Al desconectar se marca
// DISCONNECTED y las conversaciones de esa sesion quedan como historial
// permanente (conversations.session_id), fuera de la bandeja en vivo.

const { pool } = require('../config/database');

async function findActive() {
  const { rows } = await pool.query(
    `SELECT * FROM whatsapp_sessions
     WHERE status = 'CONNECTED'
     ORDER BY connected_at DESC, id DESC
     LIMIT 1`
  );
  return rows[0] || null;
}

async function findById(id) {
  const { rows } = await pool.query(
    'SELECT * FROM whatsapp_sessions WHERE id = $1 LIMIT 1',
    [id]
  );
  return rows[0] || null;
}

// Inserta la sesion activa. Si otra ya esta CONNECTED (carrera), ON CONFLICT
// DO NOTHING no falla y se devuelve la activa existente.
async function createActive({
  instanceName = '',
  accountKey = null,
  ownerJid = null,
  phone = null,
  profileName = null,
} = {}) {
  const { rows } = await pool.query(
    `INSERT INTO whatsapp_sessions
       (instance_name, account_key, owner_jid, phone, profile_name, status, connected_at)
     VALUES ($1, $2, $3, $4, $5, 'CONNECTED', NOW())
     ON CONFLICT DO NOTHING
     RETURNING *`,
    [instanceName || '', accountKey || null, ownerJid || null, phone || null, profileName || null]
  );
  if (rows[0]) return rows[0];
  return findActive();
}

// Actualiza solo los metadatos presentes (COALESCE conserva lo ya guardado).
// Devuelve null si la sesion ya no esta CONNECTED (p. ej. se desconecto).
async function updateMetadata(id, {
  accountKey = null,
  ownerJid = null,
  phone = null,
  profileName = null,
} = {}) {
  const { rows } = await pool.query(
    `UPDATE whatsapp_sessions
        SET account_key = COALESCE($1, account_key),
            owner_jid = COALESCE($2, owner_jid),
            phone = COALESCE($3, phone),
            profile_name = COALESCE($4, profile_name)
      WHERE id = $5 AND status = 'CONNECTED'
      RETURNING *`,
    [accountKey || null, ownerJid || null, phone || null, profileName || null, id]
  );
  return rows[0] || null;
}

// Cierra la sesion CONNECTED vigente (si existe). Devuelve cuantas cerro.
async function deactivateActive() {
  const { rows, rowCount } = await pool.query(
    `UPDATE whatsapp_sessions
        SET status = 'DISCONNECTED', disconnected_at = NOW()
      WHERE status = 'CONNECTED'
      RETURNING id`
  );
  if (typeof rowCount === 'number') return rowCount;
  return Array.isArray(rows) ? rows.length : 0;
}

module.exports = {
  findActive,
  findById,
  createActive,
  updateMetadata,
  deactivateActive,
};
