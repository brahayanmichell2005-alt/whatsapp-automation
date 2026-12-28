// Pruebas del controller de conversaciones a nivel HTTP con supertest:
// alias del modo de atencion (OPEN/HUMAN -> customers.ai_paused), ciclo de
// vida (CLOSED/PENDING), anclaje y validaciones.

jest.mock('../src/models/conversation.model');
jest.mock('../src/services/attentionMode.service', () => ({
  setCustomerAttentionMode: jest.fn(),
  normalizePaused: jest.fn((v) => v === true || v === 'true'),
}));
jest.mock('../src/middleware/requireAuth', () => ({
  requireAuth: (req, res, next) => {
    if (req.headers['x-test-user']) {
      req.user = {
        sub: Number(req.headers['x-test-user']),
        email: 'test@example.com',
        role: 'admin',
      };
    }
    next();
  },
}));

const request = require('supertest');
const express = require('express');
const conversationModel = require('../src/models/conversation.model');
const attentionModeService = require('../src/services/attentionMode.service');
const conversationRoutes = require('../src/routes/conversation.routes');
const { errorHandler, notFoundHandler } = require('../src/middleware/errorHandler');

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/conversations', conversationRoutes);
  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}

const app = buildApp();
const EXISTING = { id: 8, customer_id: 12, status: 'OPEN', pinned: false };

beforeEach(() => {
  jest.clearAllMocks();
  conversationModel.findById.mockResolvedValue(EXISTING);
  conversationModel.updateStatus.mockResolvedValue({ ...EXISTING });
  attentionModeService.setCustomerAttentionMode.mockResolvedValue({ id: 12, ai_paused: false });
});

describe('PUT /api/conversations/:id - modo de atencion (alias)', () => {
  test('HUMAN pausa la IA del cliente y normaliza la conversacion a OPEN', async () => {
    attentionModeService.setCustomerAttentionMode.mockResolvedValue({ id: 12, ai_paused: true });

    const res = await request(app)
      .put('/api/conversations/8')
      .set('x-test-user', '7')
      .send({ status: 'HUMAN' });

    expect(res.status).toBe(200);
    expect(attentionModeService.setCustomerAttentionMode).toHaveBeenCalledWith(
      12,
      true,
      expect.objectContaining({ source: 'conversation_update', actorId: 7 })
    );
    expect(conversationModel.updateStatus).toHaveBeenCalledWith('8', 'OPEN', {
      assignedTo: undefined,
      pinned: undefined,
    });
    expect(res.body.status).toBe('OPEN');
    expect(res.body.customer_ai_paused).toBe(true);
  });

  test('OPEN reactiva la IA del cliente y deja la conversacion en OPEN', async () => {
    const res = await request(app).put('/api/conversations/8').send({ status: 'OPEN' });

    expect(res.status).toBe(200);
    expect(attentionModeService.setCustomerAttentionMode).toHaveBeenCalledWith(
      12,
      false,
      expect.objectContaining({ source: 'conversation_update', actorId: null })
    );
    expect(conversationModel.updateStatus).toHaveBeenCalledWith('8', 'OPEN', {
      assignedTo: undefined,
      pinned: undefined,
    });
    expect(res.body.customer_ai_paused).toBe(false);
  });

  test('CLOSED es ciclo de vida: no toca el modo del cliente', async () => {
    conversationModel.updateStatus.mockResolvedValue({ ...EXISTING, status: 'CLOSED' });

    const res = await request(app).put('/api/conversations/8').send({ status: 'CLOSED' });

    expect(res.status).toBe(200);
    expect(attentionModeService.setCustomerAttentionMode).not.toHaveBeenCalled();
    expect(conversationModel.updateStatus).toHaveBeenCalledWith('8', 'CLOSED', {
      assignedTo: undefined,
      pinned: undefined,
    });
    expect(res.body.customer_ai_paused).toBeUndefined();
  });

  test('PENDING es ciclo de vida: no toca el modo del cliente', async () => {
    conversationModel.updateStatus.mockResolvedValue({ ...EXISTING, status: 'PENDING' });

    const res = await request(app).put('/api/conversations/8').send({ status: 'PENDING' });

    expect(res.status).toBe(200);
    expect(attentionModeService.setCustomerAttentionMode).not.toHaveBeenCalled();
    expect(conversationModel.updateStatus).toHaveBeenCalledWith('8', 'PENDING', {
      assignedTo: undefined,
      pinned: undefined,
    });
  });

  test('anclar (pinned) no cambia el modo ni el estado', async () => {
    const res = await request(app).put('/api/conversations/8').send({ pinned: true });

    expect(res.status).toBe(200);
    expect(attentionModeService.setCustomerAttentionMode).not.toHaveBeenCalled();
    expect(conversationModel.updateStatus).toHaveBeenCalledWith('8', 'OPEN', {
      assignedTo: undefined,
      pinned: true,
    });
    expect(res.body.customer_ai_paused).toBeUndefined();
  });

  test('rechaza status invalido con 400 sin tocar nada', async () => {
    const res = await request(app).put('/api/conversations/8').send({ status: 'BOT' });

    expect(res.status).toBe(400);
    expect(attentionModeService.setCustomerAttentionMode).not.toHaveBeenCalled();
    expect(conversationModel.updateStatus).not.toHaveBeenCalled();
  });

  test('rechaza assigned_to no numerico con 400', async () => {
    const res = await request(app).put('/api/conversations/8').send({ assigned_to: 'abc' });

    expect(res.status).toBe(400);
    expect(conversationModel.updateStatus).not.toHaveBeenCalled();
  });

  test('404 si la conversacion no existe', async () => {
    conversationModel.findById.mockResolvedValue(null);

    const res = await request(app).put('/api/conversations/999').send({ status: 'HUMAN' });

    expect(res.status).toBe(404);
    expect(attentionModeService.setCustomerAttentionMode).not.toHaveBeenCalled();
  });

  test('si el cliente no existe el alias no rompe: responde la conversacion', async () => {
    attentionModeService.setCustomerAttentionMode.mockResolvedValue(null);

    const res = await request(app).put('/api/conversations/8').send({ status: 'HUMAN' });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('OPEN');
    expect(res.body.customer_ai_paused).toBeUndefined();
  });
});
