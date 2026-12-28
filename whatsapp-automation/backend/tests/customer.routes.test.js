// Prueba el CRUD de clientes a nivel HTTP con supertest, mockeando el
// modelo (no requiere base de datos) y la autenticacion (no requiere JWT real,
// se prueba por separado en auth.service.test.js).

jest.mock('../src/models/customer.model');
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
const customerModel = require('../src/models/customer.model');
const attentionModeService = require('../src/services/attentionMode.service');
const customerRoutes = require('../src/routes/customer.routes');
const { errorHandler, notFoundHandler } = require('../src/middleware/errorHandler');

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/customers', customerRoutes);
  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}

const app = buildApp();

beforeEach(() => {
  jest.clearAllMocks();
});

describe('GET /api/customers', () => {
  test('devuelve la lista de clientes', async () => {
    customerModel.list.mockResolvedValue([{ id: 1, phone: '51999000111' }]);
    const res = await request(app).get('/api/customers');
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
  });
});

describe('GET /api/customers/:id', () => {
  test('devuelve 404 si el cliente no existe', async () => {
    customerModel.findById.mockResolvedValue(null);
    const res = await request(app).get('/api/customers/999');
    expect(res.status).toBe(404);
  });

  test('devuelve el cliente si existe', async () => {
    customerModel.findById.mockResolvedValue({ id: 1, phone: '51999000111' });
    const res = await request(app).get('/api/customers/1');
    expect(res.status).toBe(200);
    expect(res.body.phone).toBe('51999000111');
  });
});

describe('POST /api/customers', () => {
  test('rechaza un telefono invalido', async () => {
    const res = await request(app).post('/api/customers').send({ phone: 'abc' });
    expect(res.status).toBe(400);
    expect(res.body.errors.length).toBeGreaterThan(0);
  });

  test('rechaza un telefono duplicado', async () => {
    customerModel.findByPhone.mockResolvedValue({ id: 1, phone: '51999000111' });
    const res = await request(app).post('/api/customers').send({ phone: '51999000111' });
    expect(res.status).toBe(409);
  });

  test('crea el cliente cuando los datos son validos', async () => {
    customerModel.findByPhone.mockResolvedValue(null);
    customerModel.create.mockResolvedValue({ id: 2, phone: '51988000222' });

    const res = await request(app).post('/api/customers').send({ phone: '51988000222' });

    expect(res.status).toBe(201);
    expect(res.body.id).toBe(2);
  });
});

describe('PUT /api/customers/:id', () => {
  const EXISTING = { id: '1', phone: '51999000111', ai_paused: false };

  beforeEach(() => {
    customerModel.findById.mockResolvedValue(EXISTING);
    customerModel.update.mockResolvedValue({ ...EXISTING });
  });

  test('ai_paused=true pausa la IA via attentionMode.service y no pasa ai_paused al modelo', async () => {
    attentionModeService.setCustomerAttentionMode.mockResolvedValue({ ...EXISTING, ai_paused: true });

    const res = await request(app)
      .put('/api/customers/1')
      .set('x-test-user', '7')
      .send({ ai_paused: true });

    expect(res.status).toBe(200);
    expect(res.body.ai_paused).toBe(true);
    expect(attentionModeService.setCustomerAttentionMode).toHaveBeenCalledWith(
      '1',
      true,
      expect.objectContaining({ source: 'customer_update', actorId: 7 })
    );
    expect(customerModel.update).toHaveBeenCalledWith('1', {});
  });

  test('ai_paused=false reactiva la IA', async () => {
    attentionModeService.setCustomerAttentionMode.mockResolvedValue({ ...EXISTING, ai_paused: false });

    const res = await request(app).put('/api/customers/1').send({ ai_paused: false });

    expect(res.status).toBe(200);
    expect(res.body.ai_paused).toBe(false);
    expect(attentionModeService.setCustomerAttentionMode).toHaveBeenCalledWith(
      '1',
      false,
      expect.objectContaining({ source: 'customer_update', actorId: null })
    );
  });

  test('acepta "true"/"false" en texto y los normaliza a booleano', async () => {
    attentionModeService.setCustomerAttentionMode.mockResolvedValue({ ...EXISTING, ai_paused: true });

    const res = await request(app).put('/api/customers/1').send({ ai_paused: 'true' });

    expect(res.status).toBe(200);
    expect(attentionModeService.setCustomerAttentionMode).toHaveBeenCalledWith(
      '1',
      true,
      expect.objectContaining({ source: 'customer_update' })
    );
  });

  test('rechaza ai_paused invalido con 400 sin tocar el modo', async () => {
    for (const bad of ['yes', 1, null, '1', {}]) {
      jest.clearAllMocks();
      customerModel.findById.mockResolvedValue(EXISTING);
      customerModel.update.mockResolvedValue({ ...EXISTING });

      const res = await request(app).put('/api/customers/1').send({ ai_paused: bad });

      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/ai_paused/);
      expect(attentionModeService.setCustomerAttentionMode).not.toHaveBeenCalled();
      expect(customerModel.update).not.toHaveBeenCalled();
    }
  });

  test('notas + ai_paused combinan: notas van al modelo y el modo al servicio', async () => {
    attentionModeService.setCustomerAttentionMode.mockResolvedValue({
      ...EXISTING,
      notes: 'VIP',
      ai_paused: true,
    });

    const res = await request(app)
      .put('/api/customers/1')
      .send({ notes: 'VIP', ai_paused: true });

    expect(res.status).toBe(200);
    expect(customerModel.update).toHaveBeenCalledWith('1', { notes: 'VIP' });
    expect(attentionModeService.setCustomerAttentionMode).toHaveBeenCalledWith(
      '1',
      true,
      expect.objectContaining({ source: 'customer_update' })
    );
    expect(res.body.notes).toBe('VIP');
    expect(res.body.ai_paused).toBe(true);
  });

  test('devuelve 404 si el cliente no existe', async () => {
    customerModel.findById.mockResolvedValue(null);

    const res = await request(app).put('/api/customers/999').send({ ai_paused: true });

    expect(res.status).toBe(404);
    expect(attentionModeService.setCustomerAttentionMode).not.toHaveBeenCalled();
  });
});

describe('DELETE /api/customers/:id', () => {
  test('devuelve 404 si el cliente no existe', async () => {
    customerModel.findById.mockResolvedValue(null);
    const res = await request(app).delete('/api/customers/999');
    expect(res.status).toBe(404);
  });

  test('elimina el cliente si existe', async () => {
    customerModel.findById.mockResolvedValue({ id: 1 });
    customerModel.remove.mockResolvedValue();
    const res = await request(app).delete('/api/customers/1');
    expect(res.status).toBe(204);
  });
});
