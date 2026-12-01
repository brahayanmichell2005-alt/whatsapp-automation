// Prueba el catalogo a nivel HTTP con supertest: paginacion real, exportacion
// completa y borrado masivo restringido al administrador. El modelo se mockea
// para no necesitar base de datos.

jest.mock('../src/models/product.model');
jest.mock('../src/middleware/requireAuth', () => ({
  // Simula el token: el rol se pasa por cabecera solo en las pruebas.
  requireAuth: (req, res, next) => {
    req.user = { role: req.headers['x-test-role'] || 'ADMIN' };
    next();
  },
}));

const request = require('supertest');
const express = require('express');
const productModel = require('../src/models/product.model');
const productRoutes = require('../src/routes/product.routes');
const { errorHandler, notFoundHandler } = require('../src/middleware/errorHandler');

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/products', productRoutes);
  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}

const app = buildApp();

beforeEach(() => {
  jest.clearAllMocks();
});

describe('GET /api/products (paginado)', () => {
  test('devuelve solo la pagina pedida y el total', async () => {
    productModel.listPaginated.mockResolvedValue({
      items: [{ id: 1, name: 'Producto 1' }],
      total: 250,
      limit: 10,
      offset: 0,
    });

    const res = await request(app).get('/api/products?limit=10&offset=0');

    expect(res.status).toBe(200);
    expect(productModel.listPaginated).toHaveBeenCalledWith({ limit: 10, offset: 0, search: '' });
    expect(res.body.items).toHaveLength(1);
    expect(res.body.total).toBe(250);
    expect(res.body.page).toBe(1);
    expect(res.body.totalPages).toBe(25);
  });

  test('la busqueda se envia al modelo y tambien pagina', async () => {
    productModel.listPaginated.mockResolvedValue({
      items: [],
      total: 0,
      limit: 20,
      offset: 20,
    });

    const res = await request(app).get('/api/products?limit=20&offset=20&search=cable');

    expect(res.status).toBe(200);
    expect(productModel.listPaginated).toHaveBeenCalledWith({ limit: 20, offset: 20, search: 'cable' });
    expect(res.body.page).toBe(2);
    expect(res.body.totalPages).toBe(1);
  });
});

describe('GET /api/products/all', () => {
  test('devuelve el catalogo completo para exportar', async () => {
    productModel.list.mockResolvedValue([{ id: 1 }, { id: 2 }]);
    const res = await request(app).get('/api/products/all');
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(2);
  });
});

describe('GET /api/products/count', () => {
  test('devuelve el total real del catalogo', async () => {
    productModel.countAll.mockResolvedValue(250);
    const res = await request(app).get('/api/products/count');
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(250);
  });
});

describe('DELETE /api/products (borrado masivo)', () => {
  test('el administrador puede vaciar el catalogo', async () => {
    productModel.removeAll.mockResolvedValue(250);
    const res = await request(app).delete('/api/products').set('x-test-role', 'ADMIN');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, deleted: 250 });
    expect(productModel.removeAll).toHaveBeenCalledTimes(1);
  });

  test('un agente no puede vaciar el catalogo', async () => {
    const res = await request(app).delete('/api/products').set('x-test-role', 'AGENT');
    expect(res.status).toBe(403);
    expect(productModel.removeAll).not.toHaveBeenCalled();
  });
});
