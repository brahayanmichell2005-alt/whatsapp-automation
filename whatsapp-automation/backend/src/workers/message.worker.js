// Worker de envio (Seccion 11). Busca mensajes pendientes en `message_queue` y
// los envia via Evolution API respetando automatizacion, horario,
// consentimiento, limites, conexion e intervalos, con reintentos controlados.
//
// Se puede ejecutar de dos formas:
//  1) En la nube (Vercel): NO hay procesos permanentes. Una llamada a
//     POST /api/cron/tick (la dispara Supabase pg_cron cada minuto) ejecuta
//     tick({ budgetMs }): procesa lo que quepa en ese tiempo y termina.
//  2) En local: `npm run worker` mantiene un bucle infinito (loop()).
//
// Flujo (Seccion 11):
//   Buscar mensaje pendiente -> automatizacion -> horario -> consentimiento
//   -> esperar intervalo -> conexion -> limites -> concurrencia -> reclamar
//   -> enviar -> registrar resultado

const env = require('../config/env');
const logger = require('../utils/logger');
const queueModel = require('../models/messageQueue.model');
const customerModel = require('../models/customer.model');
const messageModel = require('../models/message.model');
const conversationModel = require('../models/conversation.model');
const scheduledModel = require('../models/scheduledMessage.model');
const prefsModel = require('../models/communicationPreference.model');
const logModel = require('../models/automationLog.model');
const settingsModel = require('../models/systemSetting.model');
const rateCounterModel = require('../models/rateCounter.model');
const workerLock = require('../models/workerLock.model');
const evolutionService = require('../services/evolution.service');
const whatsappSessionService = require('../services/whatsappSession.service');
const rateLimiter = require('../services/rateLimiter.service');
const anomalyDetection = require('../services/anomalyDetection.service');
const businessHours = require('../utils/businessHours');

const POLL_INTERVAL_MS = 5000;
const LOCK_NAME = 'message_worker_tick';
// La llamada HTTP a Evolution API tiene un timeout de 15 s (evolution.service).
// Antes de iniciar otro envio en la misma ejecucion se exige que queden al
// menos 15 s + 5 s para registrar el resultado antes del deadline.
const EVOLUTION_HTTP_TIMEOUT_MS = 15000;
const SEND_SAFETY_MS = EVOLUTION_HTTP_TIMEOUT_MS + 5000;
// Un mensaje PROCESSING mas de 5 minutos pertenece a un proceso que murio:
// el timeout de envio es 15 s, asi que 5 min no puede ser un envio en curso.
const STALE_PROCESSING_MINUTES = 5;
// El candado dura todo el presupuesto + este margen. Mientras el proceso siga
// vivo lo libera en finally; el margen cubre un cierre abrupto o latencia de DB
// para que otro tick no tome la cola antes de tiempo.
const LOCK_MARGIN_SECONDS = 30;
let stopping = false;

// TTL (segundos) del candado del worker para un presupuesto dado.
function lockTtlSecondsFor(budgetMs) {
  return Math.ceil((budgetMs || 30000) / 1000) + LOCK_MARGIN_SECONDS;
}

function randomDelayMs() {
  const min = env.MIN_DELAY_SECONDS * 1000;
  const max = env.MAX_DELAY_SECONDS * 1000;
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function isAutomationActive() {
  const status = await settingsModel.get('automation_status');
  const pauseFlag = await settingsModel.get('pause_queue');
  return status !== 'PAUSED' && status !== 'STOPPED' && pauseFlag !== 'true';
}

// Cancela una respuesta automatica porque el cliente paso a modo HUMANO
// (customers.ai_paused = true). No aplica a campanas ni programados manuales.
async function cancelPausedAiItem(item) {
  await queueModel.markCancelled(item.id, 'IA en pausa para este cliente (modo HUMANO)');
  try {
    await logModel.record({
      eventType: 'queue_cancelled_ai_paused',
      level: 'INFO',
      message: `Mensaje ${item.id} cancelado: la IA esta en pausa para el cliente ${item.phone}`,
      metadata: { customerId: item.customer_id, queueItemId: item.id },
    });
  } catch (err) {
    logger.error({ err: err.message, id: item.id }, 'No se pudo registrar la cancelacion por IA en pausa');
  }
}

// Procesa un mensaje de la cola. Devuelve que paso, para que tick() decida si
// seguir con el siguiente:
//   'sent'      -> enviado                          (hubo avance)
//   'failed'    -> descartado definitivamente       (hubo avance)
//   'cancelled' -> cancelado por modo HUMANO         (hubo avance)
//   'retry'     -> fallo, quedo PENDING para reintentar
//   'skipped'   -> no toca enviar ahora (pausa, horario, limite, WhatsApp desconectado)
//   'deferred'  -> no alcanza el tiempo de esta ejecucion; se envia en la siguiente
async function processOne(item, { deadline = null } = {}) {
  // 1. Automatizacion activa
  if (!(await isAutomationActive())) {
    logger.info('Automatizacion pausada/detenida: se deja el mensaje pendiente');
    return 'skipped';
  }

  // 2. Horario de atencion
  if (!businessHours.isWithinBusinessHours()) {
    logger.info({ id: item.id }, 'Fuera de horario de atencion: mensaje queda pendiente');
    return 'skipped';
  }

  // 3. Consentimiento
  const prefs = await prefsModel.findByCustomer(item.customer_id);
  if (prefs?.opted_out) {
    await queueModel.markFailed(item.id, 'Cliente en opt-out, cancelado');
    await logModel.record({
      eventType: 'queue_send',
      level: 'WARN',
      message: `Mensaje ${item.id} cancelado: cliente ${item.phone} esta en opt-out`,
    });
    return 'failed';
  }

  // 3.b Modo de atencion por cliente (customers.ai_paused). Solo afecta a
  //     respuestas automaticas (sin campana ni programado manual): si el
  //     cliente esta en modo HUMANO se cancelan en lugar de enviarse. Se
  //     comprueba antes de consumir limites o cupos de concurrencia.
  const isAiReply = !item.campaign_id && !item.scheduled_message_id;
  if (isAiReply) {
    const customer = await customerModel.findById(item.customer_id);
    if (customer && customer.ai_paused === true) {
      await cancelPausedAiItem(item);
      return 'cancelled';
    }
  }

  // 4. Intervalo permitido (control de carga, nunca evasion - Seccion 12).
  //    Se calcula ANTES de consumir cupos: si no cabe en el tiempo restante de
  //    esta ejecucion, el mensaje espera a la siguiente sin gastar limites.
  const waitMs = await rateLimiter.getRemainingDelayMs(randomDelayMs());
  if (deadline && Date.now() + waitMs + SEND_SAFETY_MS > deadline) {
    logger.info({ id: item.id, waitMs }, 'No alcanza el tiempo de esta ejecucion: se envia en la siguiente');
    return 'deferred';
  }

  // 5. Conexion de WhatsApp. Se comprueba ANTES de consumir limites o cupos:
  //    si WhatsApp esta desconectado, cada tick no debe quemar la cuota
  //    minuto/hora/dia ni tomar el semaforo de concurrencia para nada.
  const connection = await evolutionService.checkConnection();
  if (connection.status !== 'CONNECTED') {
    logger.warn({ id: item.id, connection }, 'WhatsApp no esta conectado, mensaje queda pendiente');
    return 'skipped';
  }

  // 5.b Sesion de WhatsApp activa: el envio y la conversacion donde se
  //     registra pertenecen a la sesion vinculada vigente. Sin sesion (p. ej.
  //     se desconecto justo despues) el mensaje queda pendiente para no
  //     escribir en conversaciones de una sesion cerrada.
  const session = await whatsappSessionService.ensureActiveSession({});
  if (!session || !session.id) {
    logger.warn({ id: item.id }, 'Sin sesion de WhatsApp activa, mensaje queda pendiente');
    return 'skipped';
  }

  // 6. Limites (minuto/hora/dia)
  const limitCheck = await rateLimiter.checkSendLimits();
  if (!limitCheck.allowed) {
    logger.warn({ id: item.id, reason: limitCheck.reason }, 'Limite de envio alcanzado, se reintentara mas tarde');
    await logModel.record({
      eventType: 'rate_limit_hit',
      level: 'WARN',
      message: `Limite alcanzado (${limitCheck.reason}) al intentar enviar el mensaje ${item.id}`,
    });
    return 'skipped';
  }

  // 7. Concurrencia
  const gotSlot = await rateLimiter.acquireConcurrencySlot();
  if (!gotSlot) {
    logger.info({ id: item.id }, 'Sin cupo de concurrencia disponible, se reintentara');
    return 'skipped';
  }

  let sent = false;
  const scheduledId = item.scheduled_message_id || null;

  try {
    // 8. Reclamo atomico: solo se envia si este proceso paso el mensaje de
    //    PENDING a PROCESSING. Si otro proceso lo tomo (o fue cancelado o
    //    pausado entre la consulta y la actualizacion), no se envia.
    const claimed = await queueModel.markProcessing(item.id);
    if (claimed === false) {
      logger.info({ id: item.id }, 'El mensaje ya fue tomado por otro proceso; se omite');
      return 'skipped';
    }

    if (waitMs > 0) await sleep(waitMs);

    // 9. Envio. Los chats @lid no tienen un telefono real: se usa el JID
    // completo guardado en el cliente; el resto sigue enviando por telefono.
    const customer = await customerModel.findById(item.customer_id);
    // Reconfirmacion justo antes de enviar: si el operador pauso la IA
    // mientras el mensaje esperaba turno, la respuesta automatica no sale.
    if (isAiReply && customer && customer.ai_paused === true) {
      await cancelPausedAiItem(item);
      return 'cancelled';
    }
    const recipient = (customer && customer.remote_jid) || item.phone;
    const result = await evolutionService.sendTextMessage(recipient, item.message);
    sent = true;

    // 10. Registrar resultado. Si falla el registro NO se devuelve el mensaje a
    // PENDING: ya salio a WhatsApp y reintentarlo duplicaria el envio.
    try {
      await queueModel.markSent(item.id);
      await rateLimiter.recordSend();

      const conversation = await conversationModel.findOrCreateOpenByCustomer(item.customer_id, session.id);
      await messageModel.create({
        conversationId: conversation.id,
        customerId: item.customer_id,
        direction: 'OUTBOUND',
        messageType: 'TEXT',
        content: item.message,
        externalMessageId: result.externalMessageId,
        status: 'SENT',
      });
      await conversationModel.touchLastMessage(conversation.id);
      if (scheduledId) await scheduledModel.markSent(scheduledId);

      await logModel.record({
        eventType: 'queue_send',
        level: 'INFO',
        message: `Mensaje ${item.id} enviado a ${item.phone}`,
      });
    } catch (bookErr) {
      logger.error(
        { err: bookErr.message, id: item.id },
        'Mensaje enviado, pero fallo el registro en la base de datos (no se reenviara)'
      );
      // Reintento best-effort de markSent: si el fallo fue transitorio evita
      // que el mensaje quede PROCESSING y se reenvie tras el requeue.
      try {
        await queueModel.markSent(item.id);
      } catch (markErr) {
        logger.error({ err: markErr.message, id: item.id }, 'No se pudo marcar como SENT tras el envio');
      }
      try {
        await logModel.record({
          eventType: 'queue_send_bookkeeping_error',
          level: 'ERROR',
          message: `Mensaje ${item.id} enviado, pero no se pudo registrar: ${bookErr.message}`,
        });
      } catch (logErr) {
        logger.error({ err: logErr.message }, 'Tampoco se pudo registrar el error de bookkeeping');
      }
    }
    return 'sent';
  } catch (err) {
    logger.error({ err: err.message, id: item.id }, 'Error enviando mensaje de la cola');

    // El mensaje alcanzo a salir antes de fallar: nunca se reintenta.
    if (sent) {
      try {
        await queueModel.markSent(item.id);
      } catch (markErr) {
        logger.error({ err: markErr.message, id: item.id }, 'No se pudo marcar como SENT');
      }
      if (scheduledId) {
        try {
          await scheduledModel.markSent(scheduledId);
        } catch (markErr) {
          logger.error({ err: markErr.message }, 'No se pudo marcar el programado como SENT');
        }
      }
      return 'sent';
    }

    let outcome = 'retry';
    if (item.attempts + 1 >= env.MAX_RETRIES) {
      await queueModel.markFailed(item.id, err.message);
      if (scheduledId) {
        try {
          await scheduledModel.markFailed(scheduledId, err.message);
        } catch (markErr) {
          logger.error({ err: markErr.message }, 'No se pudo marcar el programado como FAILED');
        }
      }
      outcome = 'failed';
    } else {
      await queueModel.incrementAttempt(item.id, err.message);
    }

    await logModel.record({
      eventType: 'queue_send_error',
      level: 'ERROR',
      message: `Error enviando mensaje ${item.id}: ${err.message}`,
      metadata: { attempts: item.attempts + 1 },
    });

    await anomalyDetection.checkAfterFailure('queue_send_error');
    return outcome;
  } finally {
    // Un fallo liberando el cupo no debe convertir un envio exitoso en error.
    try {
      await rateLimiter.releaseConcurrencySlot();
    } catch (releaseErr) {
      logger.error({ err: releaseErr.message, id: item.id }, 'No se pudo liberar el cupo de concurrencia');
    }
  }
}

// Una ejecucion del worker.
//  - Con `budgetMs` (modo nube): procesa mensajes mientras quede tiempo y termina.
//  - Sin `budgetMs` (modo local): una sola pasada por el lote actual.
// El candado en la base garantiza que dos ejecuciones no se pisen.
async function tick({ budgetMs = null } = {}) {
  const deadline = budgetMs ? Date.now() + budgetMs : null;
  const lockTtlSeconds = lockTtlSecondsFor(budgetMs);

  let locked = false;
  const summary = { locked: false, processed: 0, sent: 0, failed: 0, cancelled: 0, requeued: 0 };

  try {
    locked = await workerLock.acquire(LOCK_NAME, lockTtlSeconds);
    if (!locked) {
      summary.locked = true; // otra ejecucion sigue trabajando
      return summary;
    }

    summary.requeued = await queueModel.requeueStale(STALE_PROCESSING_MINUTES);
    await rateCounterModel.purgeExpired();

    let keepGoing = true;
    while (keepGoing && !stopping) {
      // eslint-disable-next-line no-await-in-loop
      const batch = await queueModel.findNextBatch(env.MAX_CONCURRENT_SENDS || 5);
      if (batch.length === 0) break;

      let progressed = false;
      for (const item of batch) {
        if (stopping) break;
        // eslint-disable-next-line no-await-in-loop
        const outcome = await processOne(item, { deadline });
        summary.processed += 1;
        if (outcome === 'sent') {
          summary.sent += 1;
          progressed = true;
        }
        if (outcome === 'failed') {
          summary.failed += 1;
          progressed = true;
        }
        if (outcome === 'cancelled') {
          summary.cancelled += 1;
          progressed = true;
        }

        // 'retry' es un fallo de ESE mensaje: se sigue con el resto del lote
        // para que un numero invalido no bloquee a los mensajes siguientes.
        // 'skipped' / 'deferred' son condiciones globales: no insistir ahora
        // (aunque ya se haya enviado algo antes en este mismo lote).
        if (outcome === 'skipped' || outcome === 'deferred') {
          progressed = false;
          break;
        }
      }

      // Solo se vuelve a consultar la cola si hubo avance real.
      keepGoing = progressed;
      if (!deadline) keepGoing = false; // modo local: una pasada por ciclo
    }
  } catch (err) {
    logger.error({ err: err.message }, 'Error en el ciclo del worker');
    summary.error = err.message;
  } finally {
    if (locked) {
      try {
        await workerLock.release(LOCK_NAME);
      } catch (err) {
        logger.error({ err: err.message }, 'No se pudo liberar el candado del worker');
      }
    }
  }
  return summary;
}

// Solo modo local (npm run worker).
async function loop() {
  logger.info('Worker de envio iniciado');
  while (!stopping) {
    // eslint-disable-next-line no-await-in-loop
    await tick();
    // eslint-disable-next-line no-await-in-loop
    await sleep(POLL_INTERVAL_MS);
  }
  logger.info('Worker de envio detenido');
}

function shutdown() {
  stopping = true;
}

if (require.main === module) {
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  loop();
}

module.exports = {
  processOne,
  tick,
  loop,
  shutdown,
  lockTtlSecondsFor,
  SEND_SAFETY_MS,
  STALE_PROCESSING_MINUTES,
  LOCK_MARGIN_SECONDS,
  EVOLUTION_HTTP_TIMEOUT_MS,
};
