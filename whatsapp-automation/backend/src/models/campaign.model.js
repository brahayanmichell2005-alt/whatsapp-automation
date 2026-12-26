// Modelo de campanas masivas. Una campana resuelve su audiencia entre los
// clientes reales y encola un mensaje por cliente en message_queue (con
// campaign_id). El progreso se calcula contando la cola, no se inventa nada.
const { pool } = require('../config/database');

const AUDIENCE_MODES = ['ALL', 'FILTER', 'LIST'];
const CUSTOMER_STATUSES = ['ACTIVE', 'BLOCKED', 'ARCHIVED'];
const INTEREST_TYPES = ['PRODUCTO', 'SERVICIO', 'INDECISO'];

// Normaliza la audiencia de una campana (funcion pura, sin base de datos):
//  - ALL: todos los clientes ACTIVE.
//  - FILTER: estados e intereses validos (si no hay estados, ACTIVE).
//  - LIST: ids enteros positivos, sin repetir y ordenados.
function normalizeAudience(audience = {}) {
  const raw = audience && typeof audience === 'object' ? audience : {};
  const mode = AUDIENCE_MODES.includes(raw.mode) ? raw.mode : 'ALL';

  if (mode === 'LIST') {
    const ids = Array.from(
      new Set(
        (Array.isArray(raw.customerIds) ? raw.customerIds : [])
          .map(Number)
          .filter((n) => Number.isInteger(n) && n > 0)
      )
    ).sort((a, b) => a - b);
    return { mode: 'LIST', customerIds: ids };
  }

  if (mode === 'ALL') {
    return { mode: 'ALL', statuses: ['ACTIVE'], interestTypes: [] };
  }

  const statuses = Array.from(
    new Set(
      (Array.isArray(raw.statuses) ? raw.statuses : [])
        .map((s) => String(s || '').trim().toUpperCase())
        .filter((s) => CUSTOMER_STATUSES.includes(s))
    )
  );
  const interestTypes = Array.from(
    new Set(
      (Array.isArray(raw.interestTypes) ? raw.interestTypes : [])
        .map((s) => String(s || '').trim().toUpperCase())
        .filter((s) => INTEREST_TYPES.includes(s))
    )
  );

  return {
    mode: 'FILTER',
    statuses: statuses.length ? statuses : ['ACTIVE'],
    interestTypes,
  };
}

// WHERE parametrizado de la audiencia. Siempre excluye a los clientes que
// pidieron no recibir mensajes (communication_preferences.opted_out = true).
function audienceFilter(normalized) {
  const params = [];
  const conditions = ['COALESCE(cp.opted_out, FALSE) = FALSE'];

  if (normalized.mode === 'LIST') {
    params.push(normalized.customerIds);
    conditions.push(`c.id = ANY($${params.length}::int[])`);
  } else {
    params.push(normalized.statuses);
    conditions.push(`c.status = ANY($${params.length}::text[])`);
    if (normalized.interestTypes.length) {
      params.push(normalized.interestTypes);
      conditions.push(`c.interest_type = ANY($${params.length}::text[])`);
    }
  }

  return { where: conditions.join(' AND '), params };
}

function normalize(row) {
  return {
    id: row.id,
    name: row.name,
    message: row.message,
    status: row.status,
    audience: row.audience || {},
    total: Number(row.total || 0),
    sent: Number(row.sent || 0),
    failed: Number(row.failed || 0),
    createdAt: row.created_at,
    completedAt: row.completed_at,
  };
}

async function list(limit = 50) {
  const { rows } = await pool.query(
    'SELECT * FROM campaigns ORDER BY created_at DESC, id DESC LIMIT $1',
    [limit]
  );
  return rows.map(normalize);
}

async function getById(id) {
  const { rows } = await pool.query('SELECT * FROM campaigns WHERE id = $1 LIMIT 1', [id]);
  return rows[0] ? normalize(rows[0]) : null;
}

// Progreso real de una campana leyendo la cola de salida.
async function progress(id) {
  const { rows } = await pool.query(
    `SELECT status, COUNT(*)::int AS n FROM message_queue WHERE campaign_id = $1 GROUP BY status`,
    [id]
  );
  const byStatus = { PENDING: 0, PROCESSING: 0, SENT: 0, FAILED: 0, PAUSED: 0 };
  let total = 0;
  rows.forEach((r) => {
    byStatus[r.status] = r.n;
    total += r.n;
  });
  return { total, ...byStatus };
}

async function create({ name, message, audience, total }) {
  const { rows } = await pool.query(
    `INSERT INTO campaigns (name, message, status, audience, total)
     VALUES ($1, $2, 'SENDING', $3, $4) RETURNING *`,
    [name, message, JSON.stringify(audience || {}), total || 0]
  );
  return normalize(rows[0]);
}

// Refresca contadores sent/failed desde la cola; marca COMPLETED si termino.
async function refreshProgress(id) {
  const p = await progress(id);
  const done = p.SENT + p.FAILED;
  const status = p.total > 0 && done >= p.total ? 'COMPLETED' : 'SENDING';
  const { rows } = await pool.query(
    `UPDATE campaigns
       SET sent = $2, failed = $3,
           status = CASE WHEN $4 = 'COMPLETED' AND completed_at IS NULL THEN 'COMPLETED' ELSE status END,
           completed_at = CASE WHEN $4 = 'COMPLETED' AND completed_at IS NULL THEN NOW() ELSE completed_at END
     WHERE id = $1
     RETURNING *`,
    [id, p.SENT, p.FAILED, status]
  );
  const campaign = rows[0] ? normalize(rows[0]) : null;
  return campaign ? { ...campaign, live: p } : null;
}

// Encola un mensaje de la campana para un cliente (usado por el controller).
async function enqueueForCampaign({ customerId, phone, message, campaignId }) {
  const { rows } = await pool.query(
    `INSERT INTO message_queue (customer_id, phone, message, status, campaign_id)
     VALUES ($1, $2, $3, 'PENDING', $4)
     RETURNING *`,
    [customerId, phone, message, campaignId]
  );
  return rows[0];
}

// Conteo exacto de la audiencia (mismos filtros que resolveAudience) para
// avisar en el panel antes de lanzar la campana y para validar el tope.
async function countAudience(audience) {
  const normalized = normalizeAudience(audience);
  const { where, params } = audienceFilter(normalized);
  const { rows } = await pool.query(
    `SELECT COUNT(*)::int AS total
       FROM customers c
       LEFT JOIN communication_preferences cp ON cp.customer_id = c.id
      WHERE ${where}`,
    params
  );
  return rows[0] ? Number(rows[0].total) || 0 : 0;
}

// Resuelve hasta `limit` destinatarios reales. El tope se aplica en SQL para
// no traer filas de mas cuando la audiencia es grande.
async function resolveAudience(audience, limit = 500) {
  const normalized = normalizeAudience(audience);
  const { where, params } = audienceFilter(normalized);
  const safeLimit = Math.min(Math.max(parseInt(limit, 10) || 500, 1), 1000);
  const { rows } = await pool.query(
    `SELECT c.*
       FROM customers c
       LEFT JOIN communication_preferences cp ON cp.customer_id = c.id
      WHERE ${where}
      ORDER BY c.id ASC
      LIMIT $${params.length + 1}`,
    [...params, safeLimit]
  );
  return rows;
}

// Encola la campana completa en una sola sentencia (UNNEST). La clave de
// idempotencia `campaign:{id}:customer:{customerId}` + ON CONFLICT DO NOTHING
// evita duplicados si se reintenta la misma campana.
async function enqueueMany(campaignId, items) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return 0;

  const customerIds = list.map((i) => Number(i.customerId));
  const phones = list.map((i) => String(i.phone || ''));
  const messages = list.map((i) => String(i.message || ''));
  const keys = customerIds.map((id) => `campaign:${campaignId}:customer:${id}`);

  const { rowCount } = await pool.query(
    `INSERT INTO message_queue (customer_id, phone, message, status, campaign_id, idempotency_key)
     SELECT t.customer_id, t.phone, t.message, 'PENDING', $1, t.idempotency_key
       FROM UNNEST($2::int[], $3::text[], $4::text[], $5::text[])
         AS t(customer_id, phone, message, idempotency_key)
     ON CONFLICT DO NOTHING`,
    [campaignId, customerIds, phones, messages, keys]
  );
  return rowCount || 0;
}

// Progreso de varias campanas en una sola consulta (evita N+1 en el listado).
// Devuelve { [campaignId]: { total, PENDING, PROCESSING, SENT, FAILED, PAUSED, ... } }.
async function progressFor(ids) {
  const clean = Array.from(
    new Set((Array.isArray(ids) ? ids : []).map(Number).filter((n) => Number.isInteger(n) && n > 0))
  );
  const map = {};
  const empty = () => ({ PENDING: 0, PROCESSING: 0, SENT: 0, FAILED: 0, PAUSED: 0 });
  clean.forEach((id) => {
    map[id] = empty();
  });
  if (!clean.length) return map;

  const { rows } = await pool.query(
    `SELECT campaign_id, status, COUNT(*)::int AS n
       FROM message_queue
      WHERE campaign_id = ANY($1::int[])
      GROUP BY campaign_id, status`,
    [clean]
  );
  rows.forEach((r) => {
    const id = Number(r.campaign_id);
    if (!map[id]) map[id] = empty();
    map[id][r.status] = Number(r.n) || 0;
  });
  Object.keys(map).forEach((id) => {
    const p = map[id];
    p.total = Object.keys(p)
      .filter((k) => k !== 'total')
      .reduce((sum, k) => sum + (Number(p[k]) || 0), 0);
  });
  return map;
}

async function remove(id) {
  // Cancela pendientes de la campana para no enviar despues de borrarla.
  await pool.query(
    "DELETE FROM message_queue WHERE campaign_id = $1 AND status = 'PENDING'",
    [id]
  );
  const { rowCount } = await pool.query('DELETE FROM campaigns WHERE id = $1', [id]);
  return rowCount > 0;
}

async function countAll() {
  const { rows } = await pool.query('SELECT COUNT(*)::int AS n FROM campaigns');
  return rows[0].n;
}

module.exports = {
  list,
  getById,
  progress,
  progressFor,
  create,
  refreshProgress,
  enqueueForCampaign,
  enqueueMany,
  countAudience,
  resolveAudience,
  normalizeAudience,
  remove,
  countAll,
  normalize,
};
