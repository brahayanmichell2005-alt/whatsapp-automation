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

// NULLS LAST: en MySQL las conversaciones sin mensajes quedaban al final del
// orden descendente; en PostgreSQL quedarian primero si no se indica.
// Lista para la vista de chat en vivo: solo conversaciones de la sesion de
// WhatsApp activa (sessionId). Sin sesion no devuelve nada (el historial
// permanente sigue disponible en list()). Incluye nombre/telefono del cliente,
// etapa de embudo, notas, pausa de IA y vista previa del ultimo mensaje. Las
// ancladas (pinned) quedan SIEMPRE primeras.
async function listForChat({ limit = 50, offset = 0, sessionId = null } = {}) {
  if (sessionId === null || sessionId === undefined) return [];
  const { rows } = await pool.query(
    `SELECT conv.*, c.name AS customer_name, c.phone AS customer_phone,
            c.funnel_stage AS customer_funnel_stage, c.notes AS customer_notes,
            c.ai_paused AS customer_ai_paused,
            (SELECT CASE WHEN m.media_kind = 'VIEW_ONCE'
                         THEN '🔒 Ver una vez (no guardado)'
                         ELSE m.content END
               FROM messages m WHERE m.conversation_id = conv.id
              ORDER BY m.created_at DESC, m.id DESC LIMIT 1) AS last_message_preview
     FROM conversations conv
     LEFT JOIN customers c ON c.id = conv.customer_id
     WHERE conv.session_id = $3
     ORDER BY conv.pinned DESC, conv.last_message_at DESC NULLS LAST, conv.id DESC
     LIMIT $1 OFFSET $2`,
    [limit, offset, sessionId]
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
  updateStatus,
  list,
  listForChat,
};
