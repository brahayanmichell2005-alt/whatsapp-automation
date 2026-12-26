// Pruebas HTTP de campanas masivas con el modelo mockeado: audiencia SQL,
// conteo previo, encolado en bloque, rollback y progreso agregado.

jest.mock('../src/models/campaign.model');
jest.mock('../src/models/automationLog.model');
jest.mock('../src/middleware/requireAuth', () => ({
  requireAuth: (req, res, next) => {
    req.user = { id: 1, role: 'ADMIN' };
    next();
  },
}));

const request = require('supertest');
const express = require('express');
const campaignModel = require('../src/models/campaign.model');
const logModel = require('../src/models/automationLog.model');
const campaignRoutes = require('../src/routes/campaign.routes');
const { errorHandler, notFoundHandler } = require('../src/middleware/errorHandler');

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/campaigns', campaignRoutes);
  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}

const app = buildApp();

beforeEach(() => {
  jest.clearAllMocks();
  logModel.record.mockResolvedValue();
});

describe('POST /api/campaigns/audience-count', () => {
  test('devuelve el total real y si supera el tope de 500', async () => {
    campaignModel.countAudience.mockResolvedValue(12);
    const res = await request(app)
      .post('/api/campaigns/audience-count')
      .send({ audience: { mode: 'FILTER', statuses: ['ACTIVE'], interestTypes: ['PRODUCTO'] } });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ total: 12, maxRecipients: 500, exceedsLimit: false });
    expect(campaignModel.countAudience).toHaveBeenCalledWith({
      mode: 'FILTER',
      statuses: ['ACTIVE'],
      interestTypes: ['PRODUCTO'],
    });
  });

  test('marca exceedsLimit cuando hay mas de 500 destinatarios', async () => {
    campaignModel.countAudience.mockResolvedValue(501);
    const res = await request(app).post('/api/campaigns/audience-count').send({ mode: 'ALL' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ total: 501, maxRecipients: 500, exceedsLimit: true });
  });
});

describe('POST /api/campaigns', () => {
  test('valida la audiencia con conteo SQL y encola en bloque con mensaje personalizado', async () => {
    campaignModel.normalizeAudience.mockReturnValue({ mode: 'ALL', statuses: ['ACTIVE'], interestTypes: [] });
    campaignModel.countAudience.mockResolvedValue(2);
    campaignModel.resolveAudience.mockResolvedValue([
      { id: 1, phone: '51900000001', name: 'Ana $& Pérez' },
      { id: 2, phone: '51900000002', name: null },
    ]);
    campaignModel.create.mockResolvedValue({ id: 9, name: 'Promo', status: 'SENDING', total: 2 });
    campaignModel.enqueueMany.mockResolvedValue(2);

    const res = await request(app)
      .post('/api/campaigns')
      .send({ name: 'Promo', message: 'Hola {{nombre}} al {{telefono}}', audience: { mode: 'ALL' } });

    expect(res.status).toBe(201);
    expect(res.body.total).toBe(2);
    expect(campaignModel.resolveAudience).toHaveBeenCalledWith(
      { mode: 'ALL', statuses: ['ACTIVE'], interestTypes: [] },
      500
    );
    expect(campaignModel.enqueueMany).toHaveBeenCalledWith(9, [
      { customerId: 1, phone: '51900000001', message: 'Hola Ana $& Pérez al 51900000001' },
      { customerId: 2, phone: '51900000002', message: 'Hola  al 51900000002' },
    ]);
    expect(logModel.record).toHaveBeenCalledTimes(1);
  });

  test('rechaza audiencia vacia o mayor al tope sin crear la campana', async () => {
    campaignModel.normalizeAudience.mockImplementation((a) => a || { mode: 'ALL' });
    campaignModel.countAudience.mockResolvedValueOnce(0);
    let res = await request(app)
      .post('/api/campaigns')
      .send({ name: 'Promo', message: 'Hola', audience: { mode: 'ALL' } });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/no tiene clientes/);

    campaignModel.countAudience.mockResolvedValueOnce(501);
    res = await request(app)
      .post('/api/campaigns')
      .send({ name: 'Promo', message: 'Hola', audience: { mode: 'ALL' } });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Maximo 500 destinatarios/);
    expect(campaignModel.create).not.toHaveBeenCalled();
    expect(campaignModel.enqueueMany).not.toHaveBeenCalled();
  });

  test('si enqueueMany falla elimina la campana recien creada y propaga el error', async () => {
    campaignModel.normalizeAudience.mockReturnValue({ mode: 'ALL', statuses: ['ACTIVE'], interestTypes: [] });
    campaignModel.countAudience.mockResolvedValue(1);
    campaignModel.resolveAudience.mockResolvedValue([{ id: 1, phone: '519', name: 'Ana' }]);
    campaignModel.create.mockResolvedValue({ id: 15, name: 'Promo', status: 'SENDING', total: 1 });
    campaignModel.enqueueMany.mockRejectedValue(new Error('db caida'));
    campaignModel.remove.mockResolvedValue(true);

    const res = await request(app)
      .post('/api/campaigns')
      .send({ name: 'Promo', message: 'Hola', audience: { mode: 'ALL' } });

    expect(res.status).toBe(500);
    expect(campaignModel.remove).toHaveBeenCalledWith(15);
    expect(logModel.record).not.toHaveBeenCalled();
  });
});

describe('GET /api/campaigns', () => {
  test('calcula el progreso de todas las campanas con una sola consulta agregada', async () => {
    campaignModel.list.mockResolvedValue([
      { id: 1, name: 'A', status: 'SENDING', total: 3 },
      { id: 2, name: 'B', status: 'DRAFT', total: 0 },
    ]);
    campaignModel.progressFor.mockResolvedValue({
      1: { total: 3, PENDING: 1, PROCESSING: 0, SENT: 2, FAILED: 0, PAUSED: 0 },
      2: { total: 0, PENDING: 0, PROCESSING: 0, SENT: 0, FAILED: 0, PAUSED: 0 },
    });

    const res = await request(app).get('/api/campaigns');

    expect(res.status).toBe(200);
    expect(campaignModel.progressFor).toHaveBeenCalledTimes(1);
    expect(campaignModel.progressFor).toHaveBeenCalledWith([1, 2]);
    expect(campaignModel.progress).not.toHaveBeenCalled();
    expect(res.body[0]).toMatchObject({ id: 1, sent: 2, failed: 0, pending: 1, status: 'SENDING' });
    expect(res.body[1]).toMatchObject({ id: 2, sent: 0, failed: 0, pending: 0, status: 'DRAFT' });
  });

  test('marca COMPLETED cuando todos los mensajes terminaron', async () => {
    campaignModel.list.mockResolvedValue([{ id: 3, name: 'C', status: 'SENDING', total: 2 }]);
    campaignModel.progressFor.mockResolvedValue({
      3: { total: 2, PENDING: 0, PROCESSING: 0, SENT: 1, FAILED: 1, PAUSED: 0 },
    });

    const res = await request(app).get('/api/campaigns');
    expect(res.status).toBe(200);
    expect(res.body[0]).toMatchObject({ id: 3, sent: 1, failed: 1, pending: 0, status: 'COMPLETED' });
  });
});
