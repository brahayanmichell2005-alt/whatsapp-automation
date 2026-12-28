// Modo de atencion por contacto (AUTOMATICO / HUMANO).
//
// Fuente unica de verdad: customers.ai_paused.
//   ai_paused = false -> AUTOMATICO (la IA responde)
//   ai_paused = true  -> HUMANO (la IA no responde; atiende el operador)
//
// Cualquier cambio de modo (selector del chat, casilla del CRM o el alias
// PUT /api/conversations/:id con status OPEN/HUMAN) pasa por aqui para:
//   1) actualizar customers.ai_paused (persistente, por cliente),
//   2) cancelar respuestas automaticas pendientes del cliente al pausar la IA
//      (sin tocar campanas ni mensajes programados manuales),
//   3) registrar attention_mode_changed en automation_logs.
// Ningun temporizador ni evento automatico llama a este servicio: solo el
// operador (o una llamada explicita a la API) puede cambiar el modo.

const customerModel = require('../models/customer.model');
const queueModel = require('../models/messageQueue.model');
const logModel = require('../models/automationLog.model');
const logger = require('../utils/logger');

function normalizePaused(value) {
  return value === true || value === 'true';
}

async function setCustomerAttentionMode(customerId, paused, { source = 'panel', actorId = null } = {}) {
  const wantPaused = normalizePaused(paused);
  const existing = await customerModel.findById(customerId);
  if (!existing) return null;

  const wasPaused = existing.ai_paused === true;
  const changed = wasPaused !== wantPaused;

  let updated = existing;
  if (changed) {
    updated = (await customerModel.update(customerId, { ai_paused: wantPaused })) || existing;
  }

  // Al pasar a HUMANO se descartan las respuestas de la IA que aun esperaban
  // turno en la cola. Campanas y mensajes programados manuales no se tocan.
  let cancelled = 0;
  if (wantPaused) {
    try {
      cancelled = await queueModel.cancelPendingAiRepliesByCustomer(customerId);
    } catch (err) {
      logger.error(
        { err: err.message, customerId },
        'No se pudieron cancelar respuestas IA pendientes al pausar la IA'
      );
    }
  }

  if (changed) {
    const modo = wantPaused ? 'HUMANO (IA en pausa)' : 'AUTOMATICO (IA activa)';
    try {
      await logModel.record({
        eventType: 'attention_mode_changed',
        level: 'INFO',
        message: `Modo de atencion de ${existing.phone || `cliente ${customerId}`} cambiado a ${modo}`,
        metadata: {
          customerId: Number(customerId),
          previousAiPaused: wasPaused,
          aiPaused: wantPaused,
          source,
          actorId: actorId == null ? null : actorId,
          cancelledPendingReplies: cancelled,
        },
      });
    } catch (err) {
      // El modo ya quedo persistido en la BD: no se revierte por un fallo de bitacora.
      logger.error({ err: err.message, customerId }, 'No se pudo registrar el cambio de modo de atencion');
    }
  }

  return updated;
}

module.exports = { setCustomerAttentionMode, normalizePaused };
