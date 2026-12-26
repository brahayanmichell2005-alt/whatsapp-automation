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

describe('POST /api/products/import (importacion por lotes)', () => {
  test('crea y actualiza productos en un mismo lote con los campos saneados', async () => {
    productModel.update.mockResolvedValue({ id: 5, name: 'Editado' });
    productModel.create.mockResolvedValue({ id: 10, name: 'Nuevo' });

    const res = await request(app)
      .post('/api/products/import')
      .send({
        items: [
          { id: 5, name: ' Editado ', price: '10', line: 2 },
          { name: ' Nuevo ', code: 'C1', line: 3, active: true },
        ],
      });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ created: 1, updated: 1, skipped: 0, errors: [] });
    expect(productModel.update).toHaveBeenCalledWith(
      5,
      expect.objectContaining({ name: 'Editado', price: '10' })
    );
    expect(productModel.create).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Nuevo', code: 'C1', active: true })
    );
  });

  test('reporta errores por fila sin abortar el resto del lote', async () => {
    productModel.update.mockResolvedValue(null);
    productModel.create.mockResolvedValue({ id: 11, name: 'Valido' });

    const res = await request(app)
      .post('/api/products/import')
      .send({
        items: [
          { id: 999, name: 'No existe', line: 2 },
          { name: 'Sin codigo', image_url: 'javascript:alert(1)', line: 3 },
          { name: '', line: 4 },
          'no-es-objeto',
          { id: 'abc', name: 'Mal id', line: 5 },
          { name: 'Valido', line: 6 },
        ],
      });

    expect(res.status).toBe(200);
    expect(res.body.created).toBe(1);
    expect(res.body.updated).toBe(0);
    expect(res.body.errors).toEqual([
      { index: 0, line: 2, id: 999, error: 'Producto no encontrado' },
      {
        index: 1,
        line: 3,
        error: 'La imagen debe ser un archivo de imagen o un enlace valido',
      },
      { index: 2, line: 4, error: 'El nombre del producto es obligatorio' },
      { index: 3, line: null, error: 'Producto invalido' },
      { index: 4, line: 5, id: 'abc', error: 'Id de producto invalido' },
    ]);
    expect(productModel.update).toHaveBeenCalledTimes(1);
    expect(productModel.create).toHaveBeenCalledTimes(1);
  });

  test('rechaza lotes vacios, no-array o de mas de 100 productos', async () => {
    let res = await request(app).post('/api/products/import').send({});
    expect(res.status).toBe(400);
    res = await request(app).post('/api/products/import').send({ items: [] });
    expect(res.status).toBe(400);
    res = await request(app).post('/api/products/import').send({ items: 'x' });
    expect(res.status).toBe(400);

    const items = Array.from({ length: 101 }, (_, i) => ({ name: `P${i}` }));
    res = await request(app).post('/api/products/import').send({ items });
    expect(res.status).toBe(400);
    expect(productModel.create).not.toHaveBeenCalled();
  });

  test('omite actualizaciones sin campos y oculta el detalle de errores de la base', async () => {
    productModel.update.mockResolvedValueOnce({ id: 7 });
    productModel.create.mockRejectedValueOnce(
      new Error('duplicate key value violates unique constraint')
    );

    const res = await request(app)
      .post('/api/products/import')
      .send({
        items: [
          { id: 3, line: 1 },
          { id: 7, name: 'Con cambios', line: 2 },
          { name: 'Falla DB', line: 3 },
        ],
      });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      created: 0,
      updated: 1,
      skipped: 1,
      errors: [{ index: 2, line: 3, error: 'No se pudo guardar el producto' }],
    });
    expect(JSON.stringify(res.body)).not.toContain('duplicate key');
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
