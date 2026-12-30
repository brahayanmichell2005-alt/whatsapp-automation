// Modelo de acceso a datos para la tabla `conversations`.

const { pool } = require('../config/database');

async function findById(id) {
  const { rows } = await pool.query('SELECT * FROM conversations WHERE id = $1 LIMIT 1', [id]);
  return rows[0] || null;
}

// Devuelve la conversacion abierta mas reciente de un cliente dentro de la
// sesion de WhatsApp indicada (sessionId null = conversaciones historicas sin
// sesion). Nunca mezcla conversaciones de sesiones distintas.
async function findOpenByCustomer(customerId, sessionId = null) {
  const { rows } = await pool.query(
    `SELECT * FROM conversations
     WHERE customer_id = $1 AND session_id IS NOT DISTINCT FROM $2
       AND status IN ('OPEN', 'PENDING', 'HUMAN')
     ORDER BY started_at DESC LIMIT 1`,
    [customerId, sessionId]
  );
  return rows[0] || null;
}

async function create(customerId, sessionId = null) {
  const { rows } = await pool.query(
    `INSERT INTO conversations (customer_id, session_id, status) VALUES ($1, $2, 'OPEN') RETURNING *`,
    [customerId, sessionId]
  );
  return rows[0];
}

// Usado por el webhook/panel/worker: reutiliza la conversacion abierta del
// cliente EN LA MISMA SESION o crea una nueva. Cada vinculacion de WhatsApp
// abre su propia conversacion, asi las de sesiones cerradas no reaparecen.
async function findOrCreateOpenByCustomer(customerId, sessionId = null) {
  const existing = await findOpenByCustomer(customerId, sessionId);
  if (existing) return existing;
  return create(customerId, sessionId);
}

async function touchLastMessage(id) {
  await pool.query('UPDATE conversations SET last_message_at = NOW() WHERE id = $1', [id]);
}

// Fecha real del ultimo mensaje (sincronizacion de historial): solo avanza.
async function touchLastMessageAt(id, at) {
  await pool.query(
    `UPDATE conversations
        SET last_message_at = GREATEST(COALESCE(last_message_at, $2::timestamptz), $2::timestamptz)
      WHERE id = $1`,
    [id, at]
  );
}

async function updateStatus(id, status, { assignedTo = undefined, pinned = undefined } = {}) {
  const sets = [];
  const params = [];

  if (status !== undefined) {
    sets.push(`status = $${params.length + 1}`);
    params.push(status);
  }

  if (assignedTo !== undefined) {
    params.push(assignedTo);
    sets.push(`assigned_to = $${params.length}`);
  }
  if (pinned !== undefined) {
    params.push(pinned === true);
    sets.push(`pinned = $${params.length}`);
  }
  if (status === 'CLOSED') {
    sets.push('closed_at = NOW()');
  } else if (status === 'OPEN') {
    sets.push('closed_at = NULL');
  }
  if (!sets.length) return findById(id);

  params.push(id);
  const { rows } = await pool.query(
    `UPDATE conversations SET ${sets.join(', ')} WHERE id = $${params.length} RETURNING *`,
    params
  );
  return rows[0] || null;
}

function escapeLike(value) {
  return String(value).replace(/[\\%_]/g, '\\$&');
}

// Expresion SQL de la vista previa del ultimo mensaje de `conv`. Un sticker,
// una imagen o un audio pueden tener content vacio/NULL: sin este CASE la
// bandeja mostraba "Sin mensajes" aunque el chat si tuviera mensajes.
const PREVIEW_SQL = `(SELECT CASE
                 WHEN m.media_kind = 'VIEW_ONCE' THEN '🔒 Ver una vez (no guardado)'
                 WHEN NULLIF(btrim(COALESCE(m.content, '')), '') IS NOT NULL THEN m.content
                 WHEN m.media_kind = 'IMAGE' THEN '🖼️ Imagen'
                 WHEN m.media_kind = 'VIDEO' THEN '🎬 Video'
                 WHEN m.media_kind = 'AUDIO' THEN '🎙️ Audio'
                 WHEN m.media_kind = 'DOCUMENT' THEN '📄 Documento'
                 WHEN m.media_kind = 'STICKER' THEN '🔧 Sticker'
                 WHEN m.media_kind = 'LOCATION' OR m.message_type = 'LOCATION' THEN '📍 Ubicación'
                 WHEN m.media_kind = 'CONTACT' THEN '👤 Contacto'
                 WHEN m.media_kind = 'POLL' THEN '📊 Encuesta'
                 WHEN m.media_kind = 'EVENT' THEN '📅 Evento'
                 WHEN m.media_kind = 'CALL' THEN '📞 Llamada'
                 ELSE 'Mensaje'
               END
          FROM messages m WHERE m.conversation_id = conv.id
         ORDER BY m.created_at DESC, m.id DESC LIMIT 1) AS last_message_preview`;

// NULLS LAST: en MySQL las conversaciones sin mensajes quedaban al final del
// orden descendente; en PostgreSQL quedarian primero si no se indica.
// Lista para la vista de chat en vivo: solo conversaciones de la sesion de
// WhatsApp activa (sessionId). Sin sesion no devuelve nada (el historial
// permanente sigue disponible en list()). Incluye nombre/telefono/JID/avatar
// del cliente, etapa de embudo, notas, pausa de IA, vista previa y direccion
// del ultimo mensaje (para notificar solo mensajes entrantes). Las ancladas
// (pinned) quedan SIEMPRE primeras. `search` filtra por nombre, telefono, JID
// o contenido de algun mensaje del hilo.
async function listForChat({ limit = 50, offset = 0, sessionId = null, search = '' } = {}) {
  if (sessionId === null || sessionId === undefined) return [];
  const baseSelect = `SELECT conv.*, c.name AS customer_name, c.phone AS customer_phone,
            c.funnel_stage AS customer_funnel_stage, c.notes AS customer_notes,
            c.ai_paused AS customer_ai_paused,
            c.remote_jid AS customer_remote_jid, c.avatar_url AS customer_avatar_url,
            ${PREVIEW_SQL},
            (SELECT m.direction
               FROM messages m WHERE m.conversation_id = conv.id
              ORDER BY m.created_at DESC, m.id DESC LIMIT 1) AS last_message_direction
     FROM conversations conv
     LEFT JOIN customers c ON c.id = conv.customer_id`;

  const term = String(search || '').trim().slice(0, 120);
  if (!term) {
    const { rows } = await pool.query(
      `${baseSelect}
     WHERE conv.session_id = $3
     ORDER BY conv.pinned DESC, conv.last_message_at DESC NULLS LAST, conv.id DESC
     LIMIT $1 OFFSET $2`,
      [limit, offset, sessionId]
    );
    return rows;
  }

  const params = [limit, offset, sessionId, `%${escapeLike(term)}%`];
  const conditions = [
    `c.name ILIKE $4 ESCAPE '\\'`,
    `c.phone ILIKE $4 ESCAPE '\\'`,
    `COALESCE(c.remote_jid, '') ILIKE $4 ESCAPE '\\'`,
    `EXISTS (SELECT 1 FROM messages sm WHERE sm.conversation_id = conv.id AND sm.content ILIKE $4 ESCAPE '\\')`,
  ];
  const digits = term.replace(/\D/g, '');
  if (digits.length >= 3 && digits !== term) {
    params.push(`%${digits}%`);
    conditions.push(`c.phone ILIKE $${params.length} ESCAPE '\\'`);
  }
  const { rows } = await pool.query(
    `${baseSelect}
     WHERE conv.session_id = $3 AND (${conditions.join(' OR ')})
     ORDER BY conv.pinned DESC, conv.last_message_at DESC NULLS LAST, conv.id DESC
     LIMIT $1 OFFSET $2`,
    params
  );
  return rows;
}

async function list({ status = null, limit = 50, offset = 0 } = {}) {
  if (status) {
    const { rows } = await pool.query(
      `SELECT * FROM conversations WHERE status = $1
       ORDER BY last_message_at DESC NULLS LAST, id DESC
       LIMIT $2 OFFSET $3`,
      [status, limit, offset]
    );
    return rows;
  }
  const { rows } = await pool.query(
    `SELECT * FROM conversations
     ORDER BY last_message_at DESC NULLS LAST, id DESC
     LIMIT $1 OFFSET $2`,
    [limit, offset]
  );
  return rows;
}

module.exports = {
  findById,
  findOpenByCustomer,
  create,
  findOrCreateOpenByCustomer,
  touchLastMessage,
  touchLastMessageAt,
  updateStatus,
  list,
  listForChat,
};
