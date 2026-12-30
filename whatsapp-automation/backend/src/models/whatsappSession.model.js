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

// ---------------------------------------------------------------------
// Sincronizacion del historial (Chat en Vivo)
// ---------------------------------------------------------------------
// Toma el lock de sincronizacion de la sesion de forma atomica. Devuelve la
// fila si la tomo (o null si ya hay otra invocacion sincronizando o la
// sesion ya no esta CONNECTED). Si el lock quedo colgado (p. ej. la funcion
// serverless murio a mitad), se considera vencido a los `staleSeconds`.
async function claimSync(id, staleSeconds = 90) {
  const stale = Math.max(parseInt(staleSeconds, 10) || 90, 10);
  const { rows } = await pool.query(
    `UPDATE whatsapp_sessions
        SET sync_status = 'RUNNING',
            sync_started_at = NOW(),
            sync_error = NULL
      WHERE id = $1
        AND status = 'CONNECTED'
        AND (
          COALESCE(sync_status, 'IDLE') <> 'RUNNING'
          OR sync_started_at IS NULL
          OR sync_started_at < NOW() - make_interval(secs => $2::int)
        )
      RETURNING *`,
    [id, stale]
  );
  return rows[0] || null;
}

// Avance intermedio de la sincronizacion (el cursor se guarda como JSONB
// para reanudar en la siguiente invocacion si se agota el presupuesto).
async function saveSyncProgress(id, {
  status = null,
  error = null,
  cursor = undefined,
  totalChats = undefined,
  doneChats = undefined,
} = {}) {
  const cursorJson = cursor === undefined ? null : JSON.stringify(cursor);
  const total = Number.isFinite(Number(totalChats)) ? Number(totalChats) : null;
  const done = Number.isFinite(Number(doneChats)) ? Number(doneChats) : null;
  const { rows } = await pool.query(
    `UPDATE whatsapp_sessions
        SET sync_status = COALESCE($2, sync_status),
            sync_error = COALESCE($3, sync_error),
            sync_cursor = COALESCE($4::jsonb, sync_cursor),
            sync_total_chats = COALESCE($5::int, sync_total_chats),
            sync_done_chats = COALESCE($6::int, sync_done_chats)
      WHERE id = $1
      RETURNING *`,
    [id, status, error, cursorJson, total, done]
  );
  return rows[0] || null;
}

// Cierra la sincronizacion: publica el estado final, guarda last_sync_at y
// marca initial_sync_at solo si esta invocacion completo el pase inicial.
async function releaseSync(id, {
  status = 'DONE',
  error = null,
  cursor = undefined,
  totalChats = undefined,
  doneChats = undefined,
  initial = false,
} = {}) {
  const cursorJson = cursor === undefined ? null : JSON.stringify(cursor);
  const total = Number.isFinite(Number(totalChats)) ? Number(totalChats) : null;
  const done = Number.isFinite(Number(doneChats)) ? Number(doneChats) : null;
  const { rows } = await pool.query(
    `UPDATE whatsapp_sessions
        SET sync_status = $2,
            sync_error = $3,
            sync_cursor = COALESCE($4::jsonb, sync_cursor),
            sync_total_chats = COALESCE($5::int, sync_total_chats),
            sync_done_chats = COALESCE($6::int, sync_done_chats),
            last_sync_at = NOW(),
            sync_finished_at = NOW(),
            initial_sync_at = CASE
              WHEN $7::boolean THEN COALESCE(initial_sync_at, NOW())
              ELSE initial_sync_at
            END
      WHERE id = $1
      RETURNING *`,
    [id, status, error, cursorJson, total, done, initial === true]
  );
  return rows[0] || null;
}

module.exports = {
  findActive,
  findById,
  createActive,
  updateMetadata,
  deactivateActive,
  claimSync,
  saveSyncProgress,
  releaseSync,
};
