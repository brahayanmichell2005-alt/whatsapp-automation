// Controller CRUD de clientes (Seccion 7 y Seccion 34 - API REST).

const customerModel = require('../models/customer.model');
const attentionModeService = require('../services/attentionMode.service');
const { validateCreateCustomer, validateUpdateCustomer } = require('../validators/customer.validator');

const VALID_STATUSES = ['ACTIVE', 'BLOCKED', 'ARCHIVED'];
const VALID_INTEREST_TYPES = ['PRODUCTO', 'SERVICIO', 'INDECISO'];

// Normaliza los filtros de la lista: valores fuera de catalogo se ignoran en
// vez de romper la consulta.
function normalizeFilters(query = {}) {
  const search = String(query.search || '').trim().slice(0, 120);
  const statusRaw = String(query.status || '').trim().toUpperCase();
  const status = VALID_STATUSES.includes(statusRaw) ? statusRaw : '';
  const interestRaw = String(query.interestType || query.interest_type || '').trim().toUpperCase();
  const interestType = VALID_INTEREST_TYPES.includes(interestRaw) ? interestRaw : '';
  return { search, status, interestType };
}

async function list(req, res, next) {
  try {
    const rawLimit = parseInt(req.query.limit, 10);
    const limit = Math.min(Math.max(Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 50, 1), 200);
    const rawOffset = parseInt(req.query.offset, 10);
    const offset = Math.max(Number.isFinite(rawOffset) ? rawOffset : 0, 0);
    const filters = normalizeFilters(req.query);
    const customers = await customerModel.list({ limit, offset, ...filters });
    res.json(customers);
  } catch (err) {
    next(err);
  }
}

// Total de clientes con los mismos filtros de la lista (para paginar).
async function count(req, res, next) {
  try {
    const filters = normalizeFilters(req.query);
    const total = await customerModel.count(filters);
    res.json({ total });
  } catch (err) {
    next(err);
  }
}

async function getById(req, res, next) {
  try {
    const customer = await customerModel.findById(req.params.id);
    if (!customer) return res.status(404).json({ error: 'Cliente no encontrado' });
    res.json(customer);
  } catch (err) {
    next(err);
  }
}

async function create(req, res, next) {
  try {
    const { valid, errors } = validateCreateCustomer(req.body);
    if (!valid) return res.status(400).json({ errors });

    const existing = await customerModel.findByPhone(req.body.phone);
    if (existing) {
      return res.status(409).json({ error: 'Ya existe un cliente con ese telefono', customer: existing });
    }

    const customer = await customerModel.create({
      phone: req.body.phone,
      name: req.body.name || null,
      email: req.body.email || null,
    });
    res.status(201).json(customer);
  } catch (err) {
    next(err);
  }
}

async function update(req, res, next) {
  try {
    const { valid, errors } = validateUpdateCustomer(req.body);
    if (!valid) return res.status(400).json({ errors });

    const existing = await customerModel.findById(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Cliente no encontrado' });

    // Suite de ventas: etapa de embudo, notas y pausa de IA por cliente.
    const FUNNEL_STAGES = ['NUEVO', 'NEGOCIANDO', 'CERRADO'];
    const body = { ...req.body };
    if (body.funnel_stage !== undefined) {
      if (!FUNNEL_STAGES.includes(body.funnel_stage)) {
        return res.status(400).json({ error: `funnel_stage debe ser uno de: ${FUNNEL_STAGES.join(', ')}` });
      }
    }
    if (body.notes !== undefined) {
      if (body.notes !== null && typeof body.notes !== 'string') {
        return res.status(400).json({ error: 'notes debe ser texto' });
      }
      body.notes = body.notes === null ? null : String(body.notes).slice(0, 4000);
    }
    // Modo de atencion: ai_paused es la fuente unica (false = AUTOMATICO,
    // true = HUMANO). Solo se aceptan booleanos o sus equivalentes en texto.
    if (body.ai_paused !== undefined) {
      if (
        body.ai_paused !== true &&
        body.ai_paused !== false &&
        body.ai_paused !== 'true' &&
        body.ai_paused !== 'false'
      ) {
        return res.status(400).json({ error: 'ai_paused debe ser booleano (true/false)' });
      }
      body.ai_paused = body.ai_paused === true || body.ai_paused === 'true';
    }
    // Solo se pasan las claves de la suite que vinieron en el body; el resto
    // lo valida el validator de siempre. ai_paused lo gestiona
    // attentionMode.service (persistencia + cancelar respuestas IA + log).
    const suiteKeys = ['funnel_stage', 'notes'].filter((k) => body[k] !== undefined);
    const payload = {};
    for (const k of suiteKeys) payload[k] = body[k];
    if (req.body.name !== undefined) payload.name = req.body.name;
    if (req.body.email !== undefined) payload.email = req.body.email;
    if (req.body.status !== undefined) payload.status = req.body.status;
    if (req.body.interest_type !== undefined) payload.interest_type = req.body.interest_type;
    if (req.body.interest_level !== undefined) payload.interest_level = req.body.interest_level;

    let updated = await customerModel.update(req.params.id, payload);
    if (body.ai_paused !== undefined) {
      const actorId = req.user ? (req.user.id ?? req.user.sub ?? null) : null;
      const modeResult = await attentionModeService.setCustomerAttentionMode(req.params.id, body.ai_paused, {
        source: 'customer_update',
        actorId,
      });
      if (modeResult) updated = modeResult;
    }
    res.json(updated);
  } catch (err) {
    next(err);
  }
}

async function remove(req, res, next) {
  try {
    const existing = await customerModel.findById(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Cliente no encontrado' });

    await customerModel.remove(req.params.id);
    res.status(204).send();
  } catch (err) {
    next(err);
  }
}

module.exports = { list, count, getById, create, update, remove };
