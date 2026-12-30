// Controller de conversaciones (Seccion 8 y Seccion 34 - API REST).

const conversationModel = require('../models/conversation.model');
const attentionModeService = require('../services/attentionMode.service');
const whatsappSessionService = require('../services/whatsappSession.service');

// OPEN/PENDING/CLOSED son estados de ciclo de vida de la conversacion.
// HUMAN/OPEN se aceptan como alias historico del modo de atencion del cliente
// (customers.ai_paused): HUMAN = pausar IA, OPEN = reactivar IA.
const VALID_STATUSES = ['OPEN', 'PENDING', 'HUMAN', 'CLOSED'];

async function list(req, res, next) {
  try {
    const limit = Math.min(parseInt(req.query.limit, 10) || 50, 200);
    const offset = parseInt(req.query.offset, 10) || 0;
    const status = req.query.status || null;
    // Vista "chat": bandeja en vivo del panel. Solo muestra conversaciones de
    // la sesion de WhatsApp activa (vinculada y conectada en este momento);
    // sin sesion no devuelve nada. El registro historico (sin view=chat)
    // sigue intacto y conserva todas las conversaciones anteriores.
    let conversations;
    if (req.query.view === 'chat') {
      const session = await whatsappSessionService.getLiveSession();
      const search = String(req.query.search || '').trim().slice(0, 120);
      conversations = session
        ? await conversationModel.listForChat({ limit, offset, sessionId: session.id, search })
        : [];
    } else {
      conversations = await conversationModel.list({ status, limit, offset });
    }
    res.json(conversations);
  } catch (err) {
    next(err);
  }
}

async function getById(req, res, next) {
  try {
    const conversation = await conversationModel.findById(req.params.id);
    if (!conversation) return res.status(404).json({ error: 'Conversacion no encontrada' });
    res.json(conversation);
  } catch (err) {
    next(err);
  }
}

// Permite cambiar el estado de ciclo de vida (PENDING/CLOSED), anclar o
// asignar agente. Por compatibilidad, status OPEN/HUMAN actua como alias del
// modo de atencion del cliente: actualiza customers.ai_paused (fuente unica)
// y normaliza la conversacion a OPEN. Asi el selector antiguo y la casilla del
// CRM quedan sincronizados sin duplicar estado.
async function update(req, res, next) {
  try {
    const existing = await conversationModel.findById(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Conversacion no encontrada' });

    const rawStatus = req.body.status;
    if (rawStatus !== undefined && !VALID_STATUSES.includes(rawStatus)) {
      return res.status(400).json({ error: `status debe ser uno de: ${VALID_STATUSES.join(', ')}` });
    }

    if (
      req.body.assigned_to !== undefined
      && req.body.assigned_to !== null
      && !/^\d+$/.test(String(req.body.assigned_to))
    ) {
      return res.status(400).json({ error: 'assigned_to debe ser el id numerico de un usuario' });
    }

    const actorId = req.user ? (req.user.id ?? req.user.sub ?? null) : null;
    let lifecycleStatus = rawStatus !== undefined ? rawStatus : existing.status;
    let attention = null;
    if (rawStatus === 'OPEN' || rawStatus === 'HUMAN') {
      const wantPaused = rawStatus === 'HUMAN';
      attention = await attentionModeService.setCustomerAttentionMode(existing.customer_id, wantPaused, {
        source: 'conversation_update',
        actorId,
      });
      lifecycleStatus = 'OPEN';
    }

    const updated = await conversationModel.updateStatus(req.params.id, lifecycleStatus, {
      assignedTo: req.body.assigned_to,
      // Anclar/desanclar en la bandeja (queda primera siempre).
      pinned:
        req.body.pinned === true || req.body.pinned === 'true'
          ? true
          : req.body.pinned === false || req.body.pinned === 'false'
            ? false
            : undefined,
    });
    // Se conserva la forma de la respuesta (fila de conversations) y se agrega
    // el modo efectivo del cliente para el alias OPEN/HUMAN.
    res.json(attention ? { ...updated, customer_ai_paused: attention.ai_paused === true } : updated);
  } catch (err) {
    next(err);
  }
}

module.exports = { list, getById, update };
