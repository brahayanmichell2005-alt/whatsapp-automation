// Controller de la instancia de WhatsApp (Seccion 22 - Conexion mediante QR).
// Expone lo necesario para que el panel muestre CONECTADO/DESCONECTADO/
// CONECTANDO/ERROR y permita generar el QR de vinculacion.

const evolutionService = require('../services/evolution.service');
const whatsappSessionService = require('../services/whatsappSession.service');
const logModel = require('../models/automationLog.model');
const logger = require('../utils/logger');

async function getStatus(req, res, next) {
  try {
    const status = await evolutionService.checkConnection();
    // Refleja el estado real en la sesion persistida y devuelve cuenta/sesion
    // activa para que el panel sepa que chats puede mostrar.
    const synced = await whatsappSessionService.syncConnection(status);
    res.json(synced);
  } catch (err) {
    next(err);
  }
}

async function createInstance(req, res, next) {
  try {
    const data = await evolutionService.createInstance();
    await logModel.record({
      eventType: 'instance_create',
      level: 'INFO',
      message: 'Instancia de WhatsApp creada/solicitada en Evolution API',
    });
    res.status(201).json(data);
  } catch (err) {
    logger.error({ err: err.message }, 'Error creando la instancia en Evolution API');
    await logModel.record({
      eventType: 'instance_create',
      level: 'ERROR',
      message: `Error creando instancia: ${err.message}`,
    });
    next(err);
  }
}

async function getQrCode(req, res, next) {
  try {
    // ?number=51910000000 -> codigo de vinculacion en vez de QR.
    let number;
    if (req.query.number !== undefined && String(req.query.number).trim() !== '') {
      number = String(req.query.number).replace(/\D/g, '');
      if (number.length < 8 || number.length > 15) {
        return res
          .status(400)
          .json({ error: 'Numero invalido: usa solo digitos con codigo de pais (8 a 15 digitos)' });
      }
    }
    let data = await evolutionService.getQrCode({ number });
    // Si Evolution ya reporta la sesion conectada, se registra/actualiza la
    // sesion activa y se devuelve la cuenta para que el panel cargue los chats.
    if (data && data.status === 'CONNECTED') {
      data = await whatsappSessionService.syncConnection({ ...data, status: 'CONNECTED' });
    } else if (data && data.status === 'DISCONNECTED') {
      data = await whatsappSessionService.syncConnection({ ...data, status: 'DISCONNECTED' });
    }
    res.json(data);
  } catch (err) {
    next(err);
  }
}

async function logout(req, res, next) {
  try {
    // Cierra la sesion real en Evolution (logout + delete de instancia) y
    // desactiva la sesion local. Las conversaciones historicas no se borran.
    const result = await whatsappSessionService.disconnect();
    await logModel.record({
      eventType: 'instance_logout',
      level: result.errors && result.errors.length ? 'WARN' : 'INFO',
      message: 'Sesion de WhatsApp cerrada manualmente desde el panel',
      metadata: {
        instance_deleted: result.instance_deleted || null,
        sessions_closed: result.sessions_closed || 0,
        errors: result.errors || [],
      },
    });
    res.json(result);
  } catch (err) {
    logger.error({ err: err.message }, 'Error cerrando la sesion de WhatsApp');
    await logModel
      .record({
        eventType: 'instance_logout_error',
        level: 'ERROR',
        message: `Error cerrando la sesion de WhatsApp: ${err.message}`,
        metadata: { code: err.code || null, errors: err.errors || [] },
      })
      .catch(() => {});
    next(err);
  }
}

async function setWebhook(req, res, next) {
  try {
    // Si no hay WEBHOOK_URL en el entorno, se deduce del host desde el que se usa el panel.
    const proto = (req.get('x-forwarded-proto') || req.protocol || 'https').split(',')[0];
    const url = `${proto}://${req.get('host')}/api/webhooks/whatsapp`;
    res.json(await evolutionService.setWebhook({ url }));
  } catch (err) {
    next(err);
  }
}

module.exports = { getStatus, createInstance, getQrCode, logout, setWebhook };
