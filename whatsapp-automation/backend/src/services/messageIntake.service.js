// Orquesta lo que sucede cuando llega un mensaje entrante valido
// (Seccion 6, pasos 9-10): identificar o crear cliente, encontrar o abrir
// una conversacion, y registrar el mensaje evitando duplicados.
//
// El procesamiento de reglas/IA (paso 11-12) y la creacion del mensaje de
// respuesta en la cola (paso 13) se implementan en las Entregas 5 y 6;
// aqui queda un punto de extension claro para conectarlos despues.

const customerModel = require('../models/customer.model');
const conversationModel = require('../models/conversation.model');
const messageModel = require('../models/message.model');
const prefsModel = require('../models/communicationPreference.model');
const logModel = require('../models/automationLog.model');
const queueModel = require('../models/messageQueue.model');
const rulesService = require('./rules.service');
const aiService = require('./ai.service');
const botFlowService = require('./botFlow.service');
const funnelStageService = require('./funnelStage.service');
const stateModel = require('../models/botState.model');
const botRuleModel = require('../models/botRule.model');
const productModel = require('../models/product.model');
const assistantService = require('./assistant.service');
const mediaService = require('./media.service');
const evolutionService = require('./evolution.service');
const logger = require('../utils/logger');

// Cada cuantos mensajes de una conversacion la IA resume y guarda la
// memoria de largo plazo del cliente (columna customers.ai_profile).
const MEMORY_SUMMARY_EVERY = 8;

async function handleInboundMessage(parsedEvent) {
  const { phone, pushName, externalMessageId, messageType, isGroup, fromMe, remoteJid } =
    parsedEvent;
  let { content } = parsedEvent;
  // "Ver una vez": el parser ya lo detecto y no trae media. Aqui solo se
  // registra el aviso; no se descarga, no se descifra y no se guarda nada.
  const viewOnce = parsedEvent.viewOnce || null;
  // fromMe = mensaje escrito por el dueno desde su propio WhatsApp. Se
  // registra como OUTBOUND para que el panel lo muestre, pero nunca dispara
  // reglas, IA ni respuestas automaticas.
  const isOutboundEcho = Boolean(fromMe);

  if (isGroup) {
    // El sistema esta orientado a atencion 1:1 con clientes; los mensajes
    // de grupos se ignoran de forma segura (Seccion 6, ultima linea).
    return { skipped: true, reason: 'group_message' };
  }

  if (!phone) {
    return { skipped: true, reason: 'missing_phone' };
  }

  // Ecos vacios (protocolos, sincronizaciones internas de WhatsApp): no
  // aportan nada al historial y no deben crear chats fantasma.
  if (isOutboundEcho && !content && !parsedEvent.media && !viewOnce && messageType === 'OTHER') {
    return { skipped: true, reason: 'empty_outbound_echo' };
  }

  // Evita registrar dos veces el mismo mensaje si Evolution API reenvia el evento.
  if (externalMessageId) {
    const existing = await messageModel.findByExternalId(externalMessageId);
    if (existing) {
      return { skipped: true, reason: 'duplicate_message', messageId: existing.id };
    }
  }

  let customer = await customerModel.findOrCreateByPhone(phone, pushName, remoteJid || null);
  // Sin nombre util (pushName vacio o "."): se pide a Evolution el nombre con
  // el que el contacto esta guardado en WhatsApp. Mejor esfuerzo, nunca frena.
  if (!customerModel.isUsableName(customer.name)) {
    const saved = await evolutionService.findContactName(remoteJid || phone);
    if (saved) customer = (await customerModel.setName(customer.id, saved)) || customer;
  }
  const prefs = isOutboundEcho ? null : await prefsModel.ensureForCustomer(customer.id);

  const conversation = await conversationModel.findOrCreateOpenByCustomer(customer.id);

  // ---- Audios, imagenes y stickers: descifrar y entender antes de responder.
  // El descifrado ocurre UNA vez al llegar: el mismo buffer sirve para la
  // transcripcion de la IA (sin cambios) y para guardar el archivo en la BD
  // (media_data), asi el panel puede volver a verlo cuando la URL del CDN de
  // WhatsApp ya vencio. VIDEO/DOCUMENT se descifran solo para guardarlos.
  let storedMedia = null;
  if (!viewOnce && parsedEvent.media) {
    storedMedia = await mediaService.decryptMedia(parsedEvent.media);
    // La IA solo "entiende" archivos entrantes. Lo que el dueno manda desde
    // su telefono se guarda tal cual para mostrarlo en el panel.
    if (!isOutboundEcho && ['AUDIO', 'IMAGE', 'STICKER'].includes(parsedEvent.media.kind)) {
      const understood = await understandIncomingMedia(parsedEvent.media, customer, storedMedia ? storedMedia.buffer : null);
      if (understood) {
        content = [content, understood].filter(Boolean).join('\n');
      }
    }
  }

  // Para "ver una vez" solo se guarda el tipo y una marca; nunca la URL, la
  // llave ni los bytes. media_kind = VIEW_ONCE permite que la UI muestre el
  // aviso correcto sin migrar el CHECK de message_type.
  let mediaMeta = null;
  if (viewOnce) {
    mediaMeta = {
      viewOnce: true,
      subtype: viewOnce.subtype || 'OTHER',
      wrapper: viewOnce.wrapper || null,
    };
  } else if (
    parsedEvent.media &&
    (parsedEvent.media.seconds || parsedEvent.media.fileName || parsedEvent.media.fileLength)
  ) {
    mediaMeta = {
      seconds: parsedEvent.media.seconds || null,
      fileName: parsedEvent.media.fileName || null,
      fileLength: parsedEvent.media.fileLength || null,
    };
  }

  const message = await messageModel.create({
    conversationId: conversation.id,
    customerId: customer.id,
    direction: isOutboundEcho ? 'OUTBOUND' : 'INBOUND',
    messageType: viewOnce ? 'OTHER' : messageType,
    content: viewOnce ? null : content,
    externalMessageId,
    // El eco fromMe ya salio del telefono: nace como SENT y los ACK de
    // messages.update lo pasan a DELIVERED/READ.
    status: isOutboundEcho ? 'SENT' : 'DELIVERED',
    // URL/llave del archivo cifrado (fallback si el CDN sigue vigente) +
    // bytes descifrados guardados en llegada + datos para la UI.
    media: viewOnce ? null : parsedEvent.media || null,
    mediaKind: viewOnce ? 'VIEW_ONCE' : null,
    mediaData: storedMedia ? storedMedia.buffer : null,
    mediaMeta,
  });

  await conversationModel.touchLastMessage(conversation.id);
  await customerModel.touchLastMessage(customer.id);

  logger.info(
    {
      customerId: customer.id,
      conversationId: conversation.id,
      messageId: message.id,
      direction: isOutboundEcho ? 'OUTBOUND' : 'INBOUND',
    },
    isOutboundEcho ? 'Mensaje enviado desde el telefono registrado' : 'Mensaje entrante registrado'
  );

  await logModel.record({
    eventType: isOutboundEcho ? 'message_sent_from_phone' : 'message_received',
    level: 'INFO',
    message: isOutboundEcho
      ? `Mensaje enviado desde el telefono a ${phone}`
      : `Mensaje recibido de ${phone}`,
    metadata: { customerId: customer.id, conversationId: conversation.id, messageId: message.id },
  });

  if (viewOnce && !isOutboundEcho) {
    await logModel.record({
      eventType: 'view_once_received',
      level: 'INFO',
      message: `Mensaje "ver una vez" (${mediaMeta.subtype}) de ${phone}: no se descarga ni se guarda por privacidad`,
      metadata: {
        customerId: customer.id,
        conversationId: conversation.id,
        messageId: message.id,
        subtype: mediaMeta.subtype,
      },
    });
  }

  // Un mensaje escrito por el dueno desde su telefono ya es la respuesta:
  // se registra y se termina. No se ejecutan reglas, IA ni envios.
  if (isOutboundEcho) {
    return { skipped: false, direction: 'OUTBOUND', customer, conversation, message };
  }

  // ---- Seccion 6, pasos 11-13: reglas / IA y creacion de la respuesta ----
  await processAutomatedReply({ customer, conversation, content, prefs, viewOnce });

  return { skipped: false, customer, conversation, message };
}

// Descarga, descifra y entiende un archivo multimedia entrante.
// Acepta un buffer ya descifrado (decryptBuffer) para no bajar el archivo
// dos veces: el intake descifra una vez y lo reusa para guardar y para la IA.
// Devuelve el texto (transcripcion/descripcion) para tratarlo como un
// mensaje normal, o null si no se logro (el bot responde con elegancia).
async function understandIncomingMedia(media, customer, decryptBuffer = null) {
  const startedAt = Date.now();
  try {
    const decrypted = decryptBuffer ? { buffer: decryptBuffer } : await mediaService.decryptMedia(media);
    if (!decrypted) {
      await logModel.record({
        eventType: 'media_failed',
        level: 'WARN',
        message: `No se pudo descifrar el ${media.kind.toLowerCase()} de ${customer.phone}`,
        metadata: { customerId: customer.id },
      });
      return null;
    }
    const text = await aiService.understandMedia({
      kind: media.kind,
      buffer: decrypted.buffer,
      mimetype: media.mimetype,
    });
    if (!text) {
      await logModel.record({
        eventType: 'media_failed',
        level: 'WARN',
        message: `La IA no pudo entender el ${media.kind.toLowerCase()} de ${customer.phone}`,
        metadata: { customerId: customer.id },
      });
      return null;
    }
    await logModel.record({
      eventType: 'media_understood',
      level: 'INFO',
      message: `${media.kind === 'AUDIO' ? 'Audio transcrito' : 'Imagen leida'} de ${customer.phone} (${Date.now() - startedAt}ms)`,
      metadata: { customerId: customer.id, kind: media.kind },
    });
    const etiqueta =
      media.kind === 'AUDIO'
        ? '[La persona envio una nota de voz que dice]: '
        : '[La persona envio una imagen que muestra]: ';
    return etiqueta + text;
  } catch (err) {
    logger.error({ err: err.message, kind: media.kind }, 'Error procesando archivo multimedia');
    await logModel.record({
      eventType: 'media_failed',
      level: 'ERROR',
      message: `Error procesando el ${media.kind.toLowerCase()} de ${customer.phone}: ${err.message}`,
      metadata: { customerId: customer.id },
    });
    return null;
  }
}

// Texto que se envia al cliente cuando manda un "ver una vez". Se le pide
// reenviarlo como mensaje normal: es la unica via legitima de conservarlo.
const VIEW_ONCE_NOUNS = {
  AUDIO: 'nota de voz',
  IMAGE: 'imagen',
  VIDEO: 'video',
  DOCUMENT: 'archivo',
  OTHER: 'archivo',
};

function buildViewOnceReply(customerName, subtype) {
  const noun = VIEW_ONCE_NOUNS[subtype] || VIEW_ONCE_NOUNS.OTHER;
  const saludo = customerName ? `Hola ${customerName}` : 'Hola';
  return `${saludo}, me llegó tu ${noun} como «ver una vez». Por privacidad no se guarda en el sistema, así que no puedo revisar ese contenido. ¿Me lo puedes reenviar como mensaje normal? Así queda en tu historial y lo atiendo sin problema. 🙏`;
}

// Encola una respuesta y dispara el envio inmediato (mismo mecanismo que la
// IA). Se usa para avisos que no dependen del clasificador.
async function sendImmediateReply({ customer, conversation, reply, eventType, logMessage, metadata = null }) {
  await queueModel.cancelPendingByCustomer(customer.id);
  await queueModel.enqueue({ customerId: customer.id, phone: customer.phone, message: reply });
  await logModel.record({
    eventType,
    level: 'INFO',
    message: logMessage,
    metadata: { customerId: customer.id, conversationId: conversation.id, ...(metadata || {}) },
  });
  try {
    const worker = require('../workers/message.worker');
    await worker.tick({ budgetMs: 20000 });
  } catch (err) {
    logger.error({ err: err.message }, 'No se pudo ejecutar el worker tras un aviso automatico');
  }
}

// Procesa comandos de opt-in/opt-out, clasifica el mensaje (IA si esta
// activada, con fallback al motor de reglas) y encola una respuesta
// automatica, respetando el opt-out del cliente (Seccion 15-16, 23-24).
// El envio real de lo encolado ocurre en el worker de la Entrega 6.
async function processAutomatedReply({ customer, conversation, content, prefs = null, preface = null, viewOnce = null }) {
  // La etapa del embudo avanza con lo que escribe el cliente. Se hace antes
  // de los filtros de atencion humana / IA en pausa / modo manual para que la
  // etapa refleje el avance comercial aunque el bot no llegue a responder.
  if (!viewOnce && content) {
    await funnelStageService.advanceFromMessage(customer, content);
  }

  // Atencion humana (Seccion 8 modos): si el operador tomo el control de esta
  // conversacion, la IA no responde automaticamente (evita que el bot y el
  // operador manden respuestas contradictorias).
  if (conversation && conversation.status === 'HUMAN') {
    await logModel.record({
      eventType: 'auto_reply_skipped',
      level: 'INFO',
      message: `Sin respuesta automatica para ${customer.phone}: conversacion en atencion humana`,
      metadata: { customerId: customer.id, conversationId: conversation.id },
    });
    return;
  }

  const optCommand = rulesService.detectOptCommand(content);
  if (optCommand === 'OPT_OUT') {
    await prefsModel.optOut(customer.id);
    await queueModel.cancelPendingByCustomer(customer.id);
    // Cualquier flujo abierto (nombre) se cierra con la baja.
    await stateModel.clear(customer.id).catch(() => {});
    await logModel.record({
      eventType: 'opt_out',
      level: 'INFO',
      message: `Cliente ${customer.phone} solicito dejar de recibir mensajes`,
      metadata: { customerId: customer.id },
    });
    return;
  }
  if (optCommand === 'OPT_IN') {
    await prefsModel.optIn(customer.id);
    await logModel.record({
      eventType: 'opt_in',
      level: 'INFO',
      message: `Cliente ${customer.phone} solicito volver a recibir mensajes`,
      metadata: { customerId: customer.id },
    });
    return;
  }

  // ---- Pausa de IA por cliente (suite de ventas) ----
  // Clientes VIP o con atencion 100% humana: el dueño los marca desde el
  // panel (ai_paused) y la IA nunca les responde automaticamente.
  if (customer && customer.ai_paused === true) {
    await logModel.record({
      eventType: 'auto_reply_skipped',
      level: 'INFO',
      message: `Sin respuesta automatica para ${customer.phone}: IA en pausa para este cliente`,
      metadata: { customerId: customer.id, conversationId: conversation.id },
    });
    return;
  }

  // ---- Modos del asistente: disponible / ocupado / manual (OFF) ----
  // (Los comandos del dueno por su chat personal se eliminaron: el dueno
  // ahora controla el asistente desde el panel, en el chat del asistente.)
  const effective = await assistantService.effectiveMode();
  if (effective.mode === 'OFF') {
    // Modo manual: el bot no responde nada automaticamente.
    await logModel.record({
      eventType: 'auto_reply_skipped',
      level: 'INFO',
      message: `Sin respuesta automatica para ${customer.phone}: modo manual activo`,
      metadata: { customerId: customer.id },
    });
    return;
  }
  if (effective.mode === 'BUSY') {
    if (customer.phone === effective.ownerPhone) {
      // Al dueno no se le contesta con el aviso de ocupado (se esta hablando
      // a si mismo en pruebas).
      return;
    }
    await queueModel.cancelPendingByCustomer(customer.id);
    await queueModel.enqueue({ customerId: customer.id, phone: customer.phone, message: effective.busyReply });
    await logModel.record({
      eventType: 'auto_reply_queued',
      level: 'INFO',
      message: `Respuesta de OCUPADO encolada para ${customer.phone}${effective.reason ? ' (' + effective.reason + ')' : ''}`,
      metadata: { customerId: customer.id, conversationId: conversation.id },
    });
    try {
      const worker = require('../workers/message.worker');
      await worker.tick({ budgetMs: 20000 });
    } catch (err) {
      logger.error({ err: err.message }, 'No se pudo ejecutar el worker tras el modo ocupado');
    }
    return;
  }

  const currentPrefs = prefs || (await prefsModel.ensureForCustomer(customer.id));
  if (currentPrefs.opted_out) {
    // No generamos ni encolamos respuestas comerciales a quien opto por salir.
    return;
  }

  if (customer.status === 'BLOCKED' || customer.status === 'ARCHIVED') {
    await logModel.record({
      eventType: 'auto_reply_skipped',
      level: 'INFO',
      message: `Sin respuesta automatica para ${customer.phone}: cliente en estado ${customer.status}`,
      metadata: { customerId: customer.id, conversationId: conversation.id },
    });
    return;
  }

  // "Ver una vez": no se guardo el archivo (por privacidad), asi que se le
  // pide al cliente que lo reenvie como mensaje normal. Nunca se usa el
  // mensaje generico de "no pude abrir": aqui si sabemos que paso.
  if (viewOnce) {
    const reply = buildViewOnceReply(customer.name, viewOnce.subtype);
    await sendImmediateReply({
      customer,
      conversation,
      reply,
      eventType: 'view_once_reply_queued',
      logMessage: `Aviso de "ver una vez" encolado para ${customer.phone} (tipo: ${viewOnce.subtype || 'OTHER'})`,
      metadata: { subtype: viewOnce.subtype || 'OTHER' },
    });
    return { skipped: false, customer, conversation };
  }

  // La clasificacion por IA agregaba otra llamada (y mas latencia) antes de
  // redactar la respuesta. El motor de reglas ya distingue PRODUCTO /
  // SERVICIO / INDECISO, asi que se usa directamente y la IA se reserva para
  // la respuesta conversacional.
  // Mensajes sin texto y sin poder entender el archivo (video, documento,
  // o medio que fallo): se pide el mensaje por escrito con elegancia.
  const text = String(content || '').trim();
  if (!text) {
    const noTextReply = `${customer.name ? `Hola ${customer.name}` : 'Hola'}, no pude abrir bien lo que me mandaste; ¿me lo puedes escribir por aquí, por favor? 🙏`;
    await sendImmediateReply({
      customer,
      conversation,
      reply: noTextReply,
      eventType: 'auto_reply_queued',
      logMessage: `Respuesta automatica encolada para ${customer.phone} (mensaje sin texto, origen: NON_TEXT)`,
    });
    return { skipped: false, customer, conversation };
  }

  // ---- Flujos solicitados (PLANTILLAS-CRM-BOT.md) ----
  // 1) Nombre y apellidos: si el cliente esta respondiendo el pedido de
  //    nombre, se procesa aqui. Al terminar se continua con la consulta
  //    original (preface solo saluda; content = texto pendiente).
  const flowTurn = await botFlowService.handleAwaiting({ customer, conversation, text });
  if (flowTurn) {
    if (flowTurn.intercepted) return;
    return await processAutomatedReply({
      customer: flowTurn.customer || customer,
      conversation,
      content: flowTurn.content,
      prefs: currentPrefs,
      preface: flowTurn.preface || null,
    });
  }

  // Si el nombre todavia no es util y el cliente no pidio no darlo, se
  // pide su nombre y apellidos ANTES de continuar (el mensaje original
  // queda guardado y se atiende despues de responder).
  const nameDeclined = await stateModel.isNameDeclined(customer.id);
  if (!customerModel.isUsableName(customer.name) && !nameDeclined) {
    await botFlowService.startNameCapture({ customer, conversation, pendingText: text });
    return;
  }

  const classification = { ...rulesService.classify(content), source: 'RULES' };

  await customerModel.updateClassification(customer.id, classification);

  // Respuesta conversacional con IA a partir del historial. Si la IA esta
  // desactivada (o falla), el motor de reglas responde igualmente: el bot no
  // debe quedarse mudo. Solo se omite si la plantilla es identica a la ultima
  // respuesta enviada, para no repetir el mismo texto en cada mensaje.
  // Contexto para la IA: historial reciente (los ultimos 30 mensajes de la
  // conversacion, ~15 turnos) + memoria de largo plazo + catalogo. Menos
  // contexto que antes (50) para respuestas mas rapidas y baratas: la
  // memoria de largo plazo cubre lo anterior.
  const history = (await messageModel.listRecentByConversation(conversation.id, 30)) || [];
  const memory = await customerModel.getAiProfile(customer.id);
  const catalog = await productModel.search(content, 3);
  // Investigacion web: si la persona pide buscar en internet, la IA usa su
  // herramienta de busqueda (Google Search grounding) para esa respuesta.
  // EXCEPCION: precios y stock se responden SOLO del CRM, nunca con busqueda
  // web (datos del negocio no salen de Google).
  const asksPriceOrStock = /(precio|cuanto cuesta|costo|cu[aá]nto vale|stock|disponib|hay en existencia|cotiza)/i.test(text);
  const wantsSearch =
    !asksPriceOrStock &&
    /(busca(n)? en (internet|google|la web)|investiga|googlea|informaci[oó]n actualizada|noticias (sobre|de)|qu[eé] est[aá] pasando)/i.test(
      text
    );
  // ---- Decision de respuesta (en orden de prioridad) ----
  // 1) Reglas del usuario (bot_rules, configuradas en el panel): si una
  //    regla activa coincide con el mensaje, responde ELLA y la IA no
  //    se llama. Soporta la variable {{nombre}}.
  // 2) IA (Gemini) si esta habilitada.
  // 3) Plantilla del clasificador interno como ultimo recurso: el bot no
  //    se queda mudo. Solo se omite si la plantilla es identica a la
  //    ultima respuesta enviada, para no repetir el mismo texto.
  const matchedRule = await botRuleModel.match(text);
  let replyText = null;
  let replySource = null;
  if (matchedRule) {
    replyText = String(matchedRule.reply || '').replace(/\{\{\s*nombre\s*\}\}/gi, customer.name || '');
    replySource = `BOT_RULE#${matchedRule.id}`;
    await botRuleModel.incrementTrigger(matchedRule.id);
  } else if (aiService.isEnabled()) {
    replyText = await aiService.generateReply({ customerName: customer.name, history, memory, catalog, useSearch: wantsSearch });
    replySource = 'AI';
  }
  if (!replyText) {
    const template = rulesService.generateReply(classification, customer.name);
    const lastOutbound = [...history].reverse().find((m) => m.direction === 'OUTBOUND');
    if (lastOutbound && String(lastOutbound.content || '').trim() === template.trim()) {
      await logModel.record({
        eventType: 'auto_reply_skipped',
        level: 'WARN',
        message: `Sin respuesta automatica para ${customer.phone}: la IA no genero texto y la plantilla ya se habia enviado`,
        metadata: { customerId: customer.id, conversationId: conversation.id },
      });
      return;
    }
    replyText = template;
    replySource = 'RULES';
  }

  // ---- Transferencia a asesor humano (sistema existente, modo HUMAN) ----
  // La IA marca [ASESOR] cuando el cliente lo pide, esta molesto por segunda
  // vez, reclama garantia, pide cotizacion grande o no hay dato en el CRM.
  // Se limpia el marcador de CUALQUIER posicion/mayusculas, se envia el
  // mensaje natural al cliente y la conversacion pasa a modo HUMAN: el bot
  // deja de responder y el operador la ve en el panel (Bandeja en Vivo).
  let transfer = false;
  if (replySource === 'AI') {
    const split = aiService.splitTransfer(replyText);
    replyText = split.text;
    transfer = split.transfer;
    if (transfer && conversation && conversation.status !== 'HUMAN') {
      try {
        await conversationModel.updateStatus(conversation.id, 'HUMAN');
        conversation.status = 'HUMAN';
        await logModel.record({
          eventType: 'transfer_to_human',
          level: 'WARN',
          message: `Transferencia a asesor humano: ${customer.phone} (el bot aviso al cliente y dejo el chat en modo HUMAN)`,
          metadata: { customerId: customer.id, conversationId: conversation.id },
        });
      } catch (err) {
        logger.error({ err: err.message }, 'No se pudo pasar la conversacion a modo HUMAN');
      }
    }
  }

  // Varios mensajes seguidos = una sola respuesta: se descarta la respuesta aun
  // pendiente (generada con menos contexto) y se encola la nueva con todo el historial.
  await queueModel.cancelPendingByCustomer(customer.id);

  await queueModel.enqueue({
    customerId: customer.id,
    phone: customer.phone,
    // Si venimos de terminar un flujo (nombre guardado o de "no dar su
    // nombre"), el agradecimiento/aclaracion va pegado a la respuesta.
    message: preface ? `${preface} ${replyText.trim()}` : replyText,
  });

  await logModel.record({
    eventType: 'auto_reply_queued',
    level: 'INFO',
    message: `Respuesta automatica encolada para ${customer.phone} (clasificacion: ${classification.interestType}, origen: ${replySource}${transfer ? ', TRANSFERENCIA a asesor humano' : ''})`,
    metadata: { customerId: customer.id, conversationId: conversation.id, classification },
  });

  // Memoria de largo plazo: cada N mensajes la IA resume la conversacion
  // (mezclando el resumen anterior) y lo guarda en customers.ai_profile.
  // Se hace despues de encolar la respuesta: si falla, no afecta al bot.
  try {
    const total = await messageModel.countByConversation(conversation.id);
    if (total > 0 && total % MEMORY_SUMMARY_EVERY === 0) {
      const transcript = history
        .map((m) => `${m.direction === 'INBOUND' ? 'Cliente' : 'Bot'}: ${String(m.content || '').trim()}`)
        .filter((t) => t.length > 6)
        .join('\n');
      const summary = await aiService.summarizeCustomer({
        customerName: customer.name,
        previous: memory,
        transcript,
      });
      if (summary) {
        await customerModel.updateAiProfile(customer.id, summary);
        await logModel.record({
          eventType: 'ai_memory_updated',
          level: 'INFO',
          message: `Memoria de largo plazo actualizada para ${customer.phone}`,
          metadata: { customerId: customer.id, conversationId: conversation.id },
        });
      }
    }
  } catch (err) {
    logger.error({ err: err.message }, 'Fallo actualizando la memoria de largo plazo (no afecta la respuesta)');
  }

  // En la nube (Vercel) no hay proceso permanente: sin este disparo la
  // respuesta quedaria en la cola hasta que un cron externo la procese.
  // Se ejecuta el worker en el mismo request para que la respuesta salga
  // al instante. Si falla, el cron de Supabase (database/cron.sql) la
  // enviaria mas tarde; el bot no se queda mudo por esto.
  try {
    const worker = require('../workers/message.worker');
    const summary = await worker.tick({ budgetMs: 20000 });
    logger.info({ summary }, 'Worker ejecutado tras encolar respuesta automatica');
  } catch (err) {
    logger.error({ err: err.message }, 'No se pudo ejecutar el worker tras encolar (la respuesta queda en cola)');
  }
}

async function applyStatusUpdates(updates) {
  const list = Array.isArray(updates) ? updates : [];
  let updated = 0;
  for (const item of list) {
    try {
      const row = await messageModel.updateStatusByExternalId(item.externalMessageId, item.status);
      if (row) updated += 1;
    } catch (err) {
      logger.warn({ err: err.message, id: item.externalMessageId }, 'No se pudo actualizar el estado del mensaje');
    }
  }
  return { updated };
}

module.exports = { handleInboundMessage, buildViewOnceReply, applyStatusUpdates };
