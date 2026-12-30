// Controller del webhook de WhatsApp (Seccion 6).
// Flujo: recibir -> validar -> identificar tipo de evento -> delegar al
// servicio correspondiente -> responder siempre con un HTTP valido y rapido,
// incluso si el procesamiento interno falla, para que Evolution API no
// reintente indefinidamente el mismo evento.

const eventParser = require('../utils/evolutionEventParser');
const { validateWebhookPayload } = require('../validators/webhook.validator');
const messageIntakeService = require('../services/messageIntake.service');
const evolutionService = require('../services/evolution.service');
const whatsappSessionService = require('../services/whatsappSession.service');
const chatSyncService = require('../services/chatSync.service');
const logModel = require('../models/automationLog.model');
const logger = require('../utils/logger');

async function receiveWhatsappEvent(req, res) {
  const validation = validateWebhookPayload(req.body);
  if (!validation.valid) {
    logger.warn({ reason: validation.reason }, 'Webhook rechazado por estructura invalida');
    return res.status(400).json({ error: validation.reason });
  }

  const { event } = req.body;

  if (!eventParser.isKnownEvent(event)) {
    // Ignorar de forma segura eventos no utilizados (Seccion 6, ultima linea).
    logger.warn({ event }, 'Evento webhook no conocido, ignorado');
    return res.status(200).json({ received: true, processed: false, event });
  }

  try {
    if (event === 'messages.upsert') {
      const parsed = eventParser.parseMessageUpsert(req.body);
      if (!parsed) {
        logger.warn({ event }, 'messages.upsert sin data, ignorado');
        return res.status(200).json({ received: true, processed: false, event });
      }
      const result = await messageIntakeService.handleInboundMessage(parsed);
      if (result.skipped) {
        // Diagnostico: registrar porque se omitio (antes quedaba en silencio).
        logger.warn(
          {
            reason: result.reason,
            fromMe: parsed.fromMe,
            externalMessageId: parsed.externalMessageId,
            phone: parsed.phone,
            remoteJid: parsed.remoteJid,
            messageType: parsed.messageType,
          },
          'Mensaje omitido por el sistema'
        );
      }
      return res.status(200).json({ received: true, processed: !result.skipped, ...resultSummary(result) });
    }

    if (event === 'messages.update') {
      const updates = eventParser.parseMessagesUpdate(req.body);
      if (!updates.length) {
        return res.status(200).json({ received: true, processed: false, event });
      }
      const result = await messageIntakeService.applyStatusUpdates(updates);
      return res.status(200).json({ received: true, processed: true, event, updated: result.updated });
    }

    if (event === 'connection.update') {
      const parsed = eventParser.parseConnectionUpdate(req.body);
      // El estado cambio en el proveedor: la cache corta de conexion ya no
      // refleja la realidad. Luego se sincroniza la sesion persistida.
      if (typeof evolutionService.clearConnectionCache === 'function') {
        evolutionService.clearConnectionCache();
      }
      let sessionInfo = null;
      try {
        sessionInfo = await whatsappSessionService.syncConnection({
          status: evolutionService.mapConnectionStatus(parsed.state),
          state: parsed.state,
          ownerJid: parsed.ownerJid || parsed.wuid || parsed.owner || null,
          profileName: parsed.profileName || parsed.pushName || null,
        });
      } catch (err) {
        logger.warn({ err: err.message, state: parsed.state }, 'No se pudo sincronizar la sesion de WhatsApp');
      }
      await logModel.record({
        eventType: 'connection_update',
        level: 'INFO',
        message: `Estado de conexion de WhatsApp: ${parsed.state || 'desconocido'}`,
        metadata: {
          ...parsed,
          session_id: sessionInfo ? sessionInfo.session_id : null,
          session_status: sessionInfo ? sessionInfo.status : null,
        },
      });
      // Al quedar CONNECTED se dispara (en segundo plano, con presupuesto
      // corto) la importacion inicial de chats reales de WhatsApp. Un fallo
      // aqui nunca bloquea el webhook.
      if (sessionInfo && sessionInfo.status === 'CONNECTED' && sessionInfo.session_id) {
        try {
          await chatSyncService.maybeSync(
            { id: sessionInfo.session_id, status: 'CONNECTED' },
            { budgetMs: 6000, source: 'webhook' }
          );
        } catch (err) {
          logger.warn({ err: err.message }, 'No se pudo iniciar la sincronizacion de chats');
        }
      }
      return res.status(200).json({ received: true, processed: true, event });
    }

    if (event === 'qrcode.updated') {
      await logModel.record({
        eventType: 'qrcode_updated',
        level: 'INFO',
        message: 'Se genero un nuevo codigo QR para vincular WhatsApp',
      });
      return res.status(200).json({ received: true, processed: true, event });
    }

    // No deberia llegar aqui porque isKnownEvent ya filtro, pero por
    // seguridad respondemos igual con 200 para no generar reintentos.
    return res.status(200).json({ received: true, processed: false, event });
  } catch (err) {
    logger.error({ err, event }, 'Error procesando evento de webhook');
    await logModel.record({
      eventType: 'webhook_error',
      level: 'ERROR',
      message: `Error procesando evento "${event}": ${err.message}`,
    });
    // Se responde 200 igualmente: el error ya quedo registrado, y no
    // queremos que Evolution API reintente un evento que fallo por un
    // problema interno (evita bucles de reintento sobre el mismo mensaje).
    return res.status(200).json({ received: true, processed: false, error: 'internal_error' });
  }
}

// Pequeno helper para no filtrar objetos completos de modelo en la respuesta HTTP.
function resultSummary(result) {
  if (result.skipped) {
    return { reason: result.reason };
  }
  return {
    customerId: result.customer.id,
    conversationId: result.conversation.id,
    messageId: result.message.id,
  };
}

module.exports = { receiveWhatsappEvent };
