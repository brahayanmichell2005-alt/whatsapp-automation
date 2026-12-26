// Controller de campanas masivas. Crea la campana, resuelve la audiencia
// entre los clientes REALES de la base y encola un mensaje por cliente en
// message_queue. El envio lo hace el worker de siempre (con limites y
// anti-ban). Progreso = conteo real de la cola.
const campaignModel = require('../models/campaign.model');
const logModel = require('../models/automationLog.model');
const logger = require('../utils/logger');

const MAX_RECIPIENTS = 500; // proteccion anti-ban: tope por campana

async function list(req, res, next) {
  try {
    const campaigns = await campaignModel.list();
    // Progreso en vivo de todas las campanas en una sola consulta (sin N+1).
    const progressMap = await campaignModel.progressFor(campaigns.map((c) => c.id));
    const withProgress = campaigns.map((c) => {
      const p = progressMap[c.id] || { total: 0, SENT: 0, FAILED: 0, PENDING: 0, PROCESSING: 0 };
      const sent = p.SENT || 0;
      const failed = p.FAILED || 0;
      const status = p.total > 0 && sent + failed >= p.total ? 'COMPLETED' : (p.total > 0 ? 'SENDING' : c.status);
      return { ...c, sent, failed, pending: (p.PENDING || 0) + (p.PROCESSING || 0), status };
    });
    res.json(withProgress);
  } catch (err) {
    next(err);
  }
}

// Sustituye {{nombre}} / {{telefono}} con una funcion de reemplazo para que un
// nombre que contenga "$" no se interprete como patron especial de String.replace.
function personalMessage(template, customer) {
  return String(template)
    .replace(/\{\{\s*nombre\s*\}\}/gi, () => customer.name || '')
    .replace(/\{\{\s*telefono\s*\}\}/gi, () => customer.phone || '');
}

// Conteo exacto de la audiencia (para mostrar en el panel y validar el tope
// antes de crear la campana). No encola nada.
async function audienceCount(req, res, next) {
  try {
    const data = req.body || {};
    const audience = data.audience !== undefined ? data.audience : data;
    const total = await campaignModel.countAudience(audience);
    res.json({ total, maxRecipients: MAX_RECIPIENTS, exceedsLimit: total > MAX_RECIPIENTS });
  } catch (err) {
    next(err);
  }
}

async function create(req, res, next) {
  try {
    const data = req.body || {};
    const name = String(data.name || '').trim().slice(0, 120);
    const message = String(data.message || '').trim();
    if (!name) return res.status(400).json({ error: 'El nombre de la campana es obligatorio' });
    if (!message) return res.status(400).json({ error: 'El mensaje de la campana es obligatorio' });
    if (message.length > 4096) return res.status(400).json({ error: 'El mensaje supera los 4096 caracteres' });

    // Audiencia: { mode: 'ALL' | 'FILTER' | 'LIST', statuses, interestTypes, customerIds }
    const audience = campaignModel.normalizeAudience(data.audience);
    const totalAudience = await campaignModel.countAudience(audience);
    if (!totalAudience) {
      return res.status(400).json({ error: 'La audiencia seleccionada no tiene clientes. Agrega contactos o cambia el filtro.' });
    }
    if (totalAudience > MAX_RECIPIENTS) {
      return res.status(400).json({ error: `Maximo ${MAX_RECIPIENTS} destinatarios por campana (seleccionaste ${totalAudience})` });
    }

    const recipients = await campaignModel.resolveAudience(audience, MAX_RECIPIENTS);
    if (!recipients.length) {
      return res.status(400).json({ error: 'La audiencia seleccionada no tiene clientes. Agrega contactos o cambia el filtro.' });
    }
    if (recipients.length > MAX_RECIPIENTS) {
      return res.status(400).json({ error: `Maximo ${MAX_RECIPIENTS} destinatarios por campana (seleccionaste ${recipients.length})` });
    }

    const campaign = await campaignModel.create({
      name,
      message,
      audience,
      total: recipients.length,
    });

    const items = recipients.map((c) => ({
      customerId: c.id,
      phone: c.phone,
      message: personalMessage(message, c),
    }));

    let enqueued = 0;
    try {
      enqueued = await campaignModel.enqueueMany(campaign.id, items);
    } catch (err) {
      // Si el encolado falla no se deja una campana vacia en el historial.
      try {
        await campaignModel.remove(campaign.id);
      } catch (cleanupErr) {
        logger.error(
          { err: cleanupErr && cleanupErr.message },
          'No se pudo limpiar la campana tras fallo de encolado'
        );
      }
      throw err;
    }

    await logModel.record({
      eventType: 'campaign_created',
      level: 'INFO',
      message: `Campana "${name}" encolada para ${enqueued} clientes`,
      metadata: { campaignId: campaign.id, total: enqueued },
    });

    res.status(201).json({ ...campaign, total: enqueued, note: 'Los mensajes estan en la cola de salida y se enviaran respetando los limites anti-ban.' });
  } catch (err) {
    next(err);
  }
}

async function getById(req, res, next) {
  try {
    const campaign = await campaignModel.getById(Number(req.params.id));
    if (!campaign) return res.status(404).json({ error: 'Campana no encontrada' });
    const fresh = await campaignModel.refreshProgress(campaign.id);
    res.json(fresh || campaign);
  } catch (err) {
    next(err);
  }
}

async function remove(req, res, next) {
  try {
    const ok = await campaignModel.remove(Number(req.params.id));
    if (!ok) return res.status(404).json({ error: 'Campana no encontrada' });
    await logModel.record({
      eventType: 'campaign_deleted',
      level: 'WARN',
      message: `Campana #${req.params.id} eliminada (pendientes cancelados)`,
      metadata: { campaignId: Number(req.params.id) },
    });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
}

module.exports = { list, create, getById, remove, audienceCount };
