// Pruebas del servicio de intake (Seccion 6, pasos 9-13) con los modelos
// mockeados: no requieren base de datos real, se enfocan en la logica de
// orquestacion (identificar/crear cliente, conversacion, deduplicar,
// clasificar y encolar respuesta).

jest.mock('../src/models/customer.model');
jest.mock('../src/models/conversation.model');
jest.mock('../src/models/message.model');
jest.mock('../src/models/communicationPreference.model');
jest.mock('../src/models/automationLog.model');
jest.mock('../src/models/messageQueue.model');
jest.mock('../src/services/ai.service');
jest.mock('../src/services/assistant.service', () => ({
  effectiveMode: jest.fn(),
}));
jest.mock('../src/models/botState.model');
jest.mock('../src/models/botRule.model');
jest.mock('../src/models/product.model');
jest.mock('../src/services/media.service');
jest.mock('../src/services/funnelStage.service');
jest.mock('../src/services/evolution.service', () => ({
  findContactName: jest.fn(),
}));
jest.mock('../src/services/whatsappSession.service');

const customerModel = require('../src/models/customer.model');
const conversationModel = require('../src/models/conversation.model');
const messageModel = require('../src/models/message.model');
const prefsModel = require('../src/models/communicationPreference.model');
const logModel = require('../src/models/automationLog.model');
const queueModel = require('../src/models/messageQueue.model');
const aiService = require('../src/services/ai.service');
const assistantService = require('../src/services/assistant.service');
const stateModel = require('../src/models/botState.model');
const botRuleModel = require('../src/models/botRule.model');
const productModel = require('../src/models/product.model');
const mediaService = require('../src/services/media.service');
const funnelStageService = require('../src/services/funnelStage.service');
const evolutionService = require('../src/services/evolution.service');
const whatsappSessionService = require('../src/services/whatsappSession.service');
const rulesService = require('../src/services/rules.service');
const { handleInboundMessage } = require('../src/services/messageIntake.service');

const CUSTOMER = { id: 1, phone: '51999000111', name: 'Cliente Prueba' };
const SESSION = { id: 55, status: 'CONNECTED' };
const CONVERSATION = { id: 10, customer_id: 1, session_id: SESSION.id, status: 'OPEN' };
const MESSAGE = { id: 100, conversation_id: 10, customer_id: 1 };

// isUsableName es una funcion pura del modelo (no toca la base): se usa la
// real para que el flujo de captura de nombre se comporte como en produccion.
customerModel.isUsableName.mockImplementation(jest.requireActual('../src/models/customer.model').isUsableName);

beforeEach(() => {
  jest.clearAllMocks();
  customerModel.findOrCreateByPhone.mockResolvedValue(CUSTOMER);
  customerModel.touchLastMessage.mockResolvedValue();
  customerModel.updateClassification.mockResolvedValue();
  conversationModel.findOrCreateOpenByCustomer.mockResolvedValue(CONVERSATION);
  conversationModel.touchLastMessage.mockResolvedValue();
  messageModel.findByExternalId.mockResolvedValue(null);
  messageModel.create.mockResolvedValue(MESSAGE);
  prefsModel.ensureForCustomer.mockResolvedValue({ opted_out: false, opted_in: true });
  prefsModel.optIn.mockResolvedValue();
  prefsModel.optOut.mockResolvedValue();
  logModel.record.mockResolvedValue();
  queueModel.enqueue.mockResolvedValue({ id: 200 });
  queueModel.cancelPendingByCustomer.mockResolvedValue();
  aiService.classifyIntent.mockResolvedValue(null); // fuerza fallback a reglas
  aiService.isEnabled.mockReturnValue(false);
  assistantService.effectiveMode.mockResolvedValue({ mode: 'AVAILABLE' });
  stateModel.get.mockResolvedValue(null);
  stateModel.clear.mockResolvedValue();
  stateModel.set.mockResolvedValue();
  stateModel.isNameDeclined.mockResolvedValue(false);
  stateModel.markNameDeclined.mockResolvedValue();
  stateModel.ensureNameNotDeclined.mockResolvedValue();
  botRuleModel.match.mockResolvedValue(null);
  botRuleModel.incrementTrigger.mockResolvedValue();
  productModel.search.mockResolvedValue([]);
  mediaService.decryptMedia.mockResolvedValue(null);
  funnelStageService.advanceFromMessage.mockResolvedValue();
  evolutionService.findContactName.mockResolvedValue(null);
  whatsappSessionService.resolveSessionForIntake.mockResolvedValue(SESSION);
});

describe('messageIntake.service - handleInboundMessage', () => {
  test('ignora mensajes de grupo', async () => {
    const result = await handleInboundMessage({ isGroup: true, phone: '123', fromMe: false });
    expect(result).toEqual({ skipped: true, reason: 'group_message' });
    expect(customerModel.findOrCreateByPhone).not.toHaveBeenCalled();
  });

  test('registra los mensajes fromMe como OUTBOUND y no responde', async () => {
    const result = await handleInboundMessage({
      isGroup: false,
      fromMe: true,
      phone: '51999000111',
      externalMessageId: 'OWN-1',
      messageType: 'TEXT',
      content: 'Te confirmo la cita de manana',
    });

    expect(result.skipped).toBe(false);
    expect(result.direction).toBe('OUTBOUND');
    expect(messageModel.create).toHaveBeenCalledWith(
      expect.objectContaining({
        direction: 'OUTBOUND',
        status: 'SENT',
        content: 'Te confirmo la cita de manana',
      })
    );
    // Lo que escribe el dueno desde su telefono no dispara respuestas
    expect(aiService.classifyIntent).not.toHaveBeenCalled();
    expect(queueModel.enqueue).not.toHaveBeenCalled();
    expect(customerModel.updateClassification).not.toHaveBeenCalled();
    expect(prefsModel.ensureForCustomer).not.toHaveBeenCalled();
  });

  test('ignora ecos fromMe vacios de protocolo', async () => {
    const result = await handleInboundMessage({
      isGroup: false,
      fromMe: true,
      phone: '51999000111',
      externalMessageId: 'EMPTY-1',
      messageType: 'OTHER',
      content: null,
      media: null,
      viewOnce: null,
    });
    expect(result).toEqual({ skipped: true, reason: 'empty_outbound_echo' });
    expect(messageModel.create).not.toHaveBeenCalled();
  });

  test('ignora eventos sin telefono', async () => {
    const result = await handleInboundMessage({ isGroup: false, phone: null, fromMe: false });
    expect(result.skipped).toBe(true);
    expect(result.reason).toBe('missing_phone');
  });

  test('sin sesion de WhatsApp activa descarta el mensaje sin crear cliente ni conversacion', async () => {
    whatsappSessionService.resolveSessionForIntake.mockResolvedValueOnce(null);
    const result = await handleInboundMessage({
      isGroup: false,
      fromMe: false,
      phone: '51999000111',
      externalMessageId: 'NOSESSION-1',
      messageType: 'TEXT',
      content: 'Hola',
    });
    expect(result).toEqual({ skipped: true, reason: 'no_active_session' });
    expect(customerModel.findOrCreateByPhone).not.toHaveBeenCalled();
    expect(conversationModel.findOrCreateOpenByCustomer).not.toHaveBeenCalled();
    expect(messageModel.create).not.toHaveBeenCalled();
    expect(queueModel.enqueue).not.toHaveBeenCalled();
  });

  test('evita procesar dos veces el mismo external_message_id', async () => {
    messageModel.findByExternalId.mockResolvedValueOnce({ id: 999 });
    const result = await handleInboundMessage({
      isGroup: false,
      fromMe: false,
      phone: '51999000111',
      externalMessageId: 'DUPLICATE-1',
      content: 'hola',
    });
    expect(result.skipped).toBe(true);
    expect(result.reason).toBe('duplicate_message');
    expect(customerModel.findOrCreateByPhone).not.toHaveBeenCalled();
  });

  test('registra cliente, conversacion y mensaje para un evento valido', async () => {
    const result = await handleInboundMessage({
      isGroup: false,
      fromMe: false,
      phone: '51999000111',
      pushName: 'Cliente Prueba',
      externalMessageId: 'MSG-1',
      messageType: 'TEXT',
      content: 'Quiero comprar una laptop',
    });

    expect(result.skipped).toBe(false);
    expect(customerModel.findOrCreateByPhone).toHaveBeenCalledWith(
      '51999000111',
      'Cliente Prueba',
      null
    );
    expect(conversationModel.findOrCreateOpenByCustomer).toHaveBeenCalledWith(CUSTOMER.id, SESSION.id);
    expect(messageModel.create).toHaveBeenCalledWith(
      expect.objectContaining({ direction: 'INBOUND', customerId: CUSTOMER.id })
    );
    // Debe clasificar y encolar una respuesta automatica (Entrega 5)
    expect(customerModel.updateClassification).toHaveBeenCalledWith(
      CUSTOMER.id,
      expect.objectContaining({ interestType: 'PRODUCTO' })
    );
    expect(queueModel.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ customerId: CUSTOMER.id, phone: CUSTOMER.phone })
    );
  });

  test('pasa el JID @lid al cliente para poder responder por ese chat', async () => {
    await handleInboundMessage({
      isGroup: false,
      fromMe: false,
      phone: '50625601605844',
      remoteJid: '50625601605844@lid',
      pushName: 'Dominik',
      externalMessageId: 'LID-MSG-1',
      messageType: 'TEXT',
      content: 'Hola',
    });

    expect(customerModel.findOrCreateByPhone).toHaveBeenCalledWith(
      '50625601605844',
      'Dominik',
      '50625601605844@lid'
    );
  });

  test('procesa el comando de opt-out sin encolar respuesta', async () => {
    await handleInboundMessage({
      isGroup: false,
      fromMe: false,
      phone: '51999000111',
      externalMessageId: 'MSG-2',
      content: 'DEJAR DE RECIBIR MENSAJES',
    });

    expect(prefsModel.optOut).toHaveBeenCalledWith(CUSTOMER.id);
    expect(queueModel.cancelPendingByCustomer).toHaveBeenCalledWith(CUSTOMER.id);
    expect(queueModel.enqueue).not.toHaveBeenCalled();
  });

  test('no encola respuesta si el cliente esta en opt-out', async () => {
    prefsModel.ensureForCustomer.mockResolvedValueOnce({ opted_out: true, opted_in: false });

    await handleInboundMessage({
      isGroup: false,
      fromMe: false,
      phone: '51999000111',
      externalMessageId: 'MSG-3',
      content: 'Hola de nuevo',
    });

    expect(queueModel.enqueue).not.toHaveBeenCalled();
  });

  test('sin IA sigue respondiendo con reglas en mensajes posteriores', async () => {
    messageModel.listRecentByConversation.mockResolvedValue([
      { direction: 'INBOUND', content: 'Hola' },
      { direction: 'OUTBOUND', content: 'Hola, gracias por escribirnos.' },
      { direction: 'INBOUND', content: 'Cuanto cuesta la laptop?' },
    ]);

    await handleInboundMessage({
      isGroup: false,
      fromMe: false,
      phone: '51999000111',
      externalMessageId: 'MSG-4',
      content: 'Cuanto cuesta la laptop?',
    });

    expect(aiService.generateReply).not.toHaveBeenCalled();
    expect(queueModel.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ customerId: CUSTOMER.id, phone: CUSTOMER.phone })
    );
  });

  test('si la IA falla, no repite la misma plantilla ya enviada', async () => {
    aiService.isEnabled.mockReturnValue(true);
    aiService.generateReply.mockResolvedValue(null);
    const template = rulesService.generateReply(rulesService.classify('Otra consulta'), CUSTOMER.name);
    messageModel.listRecentByConversation.mockResolvedValue([
      { direction: 'INBOUND', content: 'Hola' },
      { direction: 'OUTBOUND', content: template },
      { direction: 'INBOUND', content: 'Otra consulta' },
    ]);

    await handleInboundMessage({
      isGroup: false,
      fromMe: false,
      phone: '51999000111',
      externalMessageId: 'MSG-5',
      content: 'Otra consulta',
    });

    expect(queueModel.enqueue).not.toHaveBeenCalled();
  });

  test('si la IA falla y la plantilla es distinta, responde con reglas', async () => {
    aiService.isEnabled.mockReturnValue(true);
    aiService.generateReply.mockResolvedValue(null);
    messageModel.listRecentByConversation.mockResolvedValue([
      { direction: 'INBOUND', content: 'Hola' },
      { direction: 'OUTBOUND', content: 'Respuesta anterior' },
      { direction: 'INBOUND', content: 'Cuanto cuesta la laptop?' },
    ]);

    await handleInboundMessage({
      isGroup: false,
      fromMe: false,
      phone: '51999000111',
      externalMessageId: 'MSG-6',
      content: 'Cuanto cuesta la laptop?',
    });

    expect(queueModel.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ customerId: CUSTOMER.id, phone: CUSTOMER.phone })
    );
  });

  // ---- Modo de atencion por contacto (customers.ai_paused) ----
  test('modo HUMANO (customer.ai_paused=true) no responde ni encola y registra auto_reply_skipped', async () => {
    customerModel.findOrCreateByPhone.mockResolvedValueOnce({ ...CUSTOMER, ai_paused: true });

    const result = await handleInboundMessage({
      isGroup: false,
      fromMe: false,
      phone: '51999000111',
      externalMessageId: 'MSG-PAUSED-1',
      messageType: 'TEXT',
      content: 'Hola, quiero una laptop',
    });

    expect(result.skipped).toBe(false);
    expect(queueModel.enqueue).not.toHaveBeenCalled();
    expect(aiService.generateReply).not.toHaveBeenCalled();
    expect(customerModel.updateClassification).not.toHaveBeenCalled();
    expect(logModel.record).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'auto_reply_skipped',
        metadata: expect.objectContaining({
          customerId: CUSTOMER.id,
          conversationId: CONVERSATION.id,
        }),
      })
    );
  });

  test('conversacion legado status HUMAN no bloquea la IA si el cliente no tiene ai_paused', async () => {
    conversationModel.findOrCreateOpenByCustomer.mockResolvedValueOnce({
      ...CONVERSATION,
      status: 'HUMAN',
    });

    await handleInboundMessage({
      isGroup: false,
      fromMe: false,
      phone: '51999000111',
      externalMessageId: 'MSG-LEGACY-HUMAN-1',
      messageType: 'TEXT',
      content: 'Quiero comprar una laptop',
    });

    expect(customerModel.updateClassification).toHaveBeenCalledWith(
      CUSTOMER.id,
      expect.objectContaining({ interestType: 'PRODUCTO' })
    );
    expect(queueModel.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ customerId: CUSTOMER.id, phone: CUSTOMER.phone })
    );
    expect(conversationModel.updateStatus).not.toHaveBeenCalled();
  });

  test('marcador [ASESOR] se limpia y solo registra sugerencia: no cambia el modo', async () => {
    aiService.isEnabled.mockReturnValue(true);
    aiService.generateReply.mockResolvedValue('Te paso con un asesor del equipo [ASESOR]');
    aiService.splitTransfer.mockReturnValueOnce({
      text: 'Te paso con un asesor del equipo',
      transfer: true,
    });

    await handleInboundMessage({
      isGroup: false,
      fromMe: false,
      phone: '51999000111',
      externalMessageId: 'MSG-ASESOR-1',
      messageType: 'TEXT',
      content: 'Quiero hablar con una persona',
    });

    expect(aiService.splitTransfer).toHaveBeenCalledWith('Te paso con un asesor del equipo [ASESOR]');
    expect(queueModel.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        customerId: CUSTOMER.id,
        message: 'Te paso con un asesor del equipo',
      })
    );
    expect(conversationModel.updateStatus).not.toHaveBeenCalled();
    expect(customerModel.update).not.toHaveBeenCalled();
    expect(logModel.record).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: 'advisor_suggested' })
    );
    const queuedLog = logModel.record.mock.calls
      .map(([entry]) => entry)
      .find((entry) => entry.eventType === 'auto_reply_queued');
    expect(queuedLog).toBeTruthy();
    expect(queuedLog.message).toMatch(/SUGERENCIA de asesor humano/);
  });
});
