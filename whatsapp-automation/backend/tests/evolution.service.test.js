// El 404 "Application not found" de Railway significa que el servicio de
// Evolution API ya no existe, no que falte la instancia. Estos tests fijan ese
// comportamiento para que el panel no intente crear una instancia contra un
// host muerto y muestre un error accionable.

const fallbackError = {
  message: 'Request failed with status code 404',
  response: {
    status: 404,
    statusText: 'Not Found',
    headers: { 'x-railway-fallback': '1' },
    data: {
      status: 'error',
      code: 404,
      message: 'Application not found',
      request_id: 'test-request',
    },
  },
};

describe('evolution.service cuando el host de Evolution API no existe', () => {
  const originalEnv = process.env;
  let createMock;
  let getMock;
  let postMock;
  let deleteMock;
  let dbQueryMock;

  beforeEach(() => {
    jest.resetModules();
    process.env = {
      ...originalEnv,
      EVOLUTION_API_URL: 'https://evolution-api-production-15ed.up.railway.app',
      EVOLUTION_API_KEY: 'test-key',
      EVOLUTION_INSTANCE: 'whatsapp-bot',
    };
    getMock = jest.fn().mockRejectedValue(fallbackError);
    postMock = jest.fn();
    deleteMock = jest.fn();
    createMock = jest.fn(() => ({ get: getMock, post: postMock, delete: deleteMock }));
    dbQueryMock = jest.fn().mockResolvedValue({ rows: [] });
    jest.doMock('../src/config/database', () => ({
      pool: { query: dbQueryMock },
    }));
    jest.doMock('axios', () => ({
      create: createMock,
    }));
  });

  afterEach(() => {
    process.env = originalEnv;
    jest.dontMock('axios');
    jest.dontMock('../src/config/database');
  });

  test('checkConnection devuelve ERROR con un motivo claro y no "not_created"', async () => {
    const service = require('../src/services/evolution.service');
    const result = await service.checkConnection();

    expect(result.status).toBe('ERROR');
    expect(result.code).toBe('EVOLUTION_UPSTREAM_DOWN');
    expect(result.reason).toMatch(/no esta disponible/i);
    expect(result.reason).toMatch(/Application not found/i);
    expect(result.reason).not.toMatch(/instancia.*no existe/i);
  });

  test('getQrCode no intenta crear la instancia contra un host caido', async () => {
    const service = require('../src/services/evolution.service');

    await expect(service.getQrCode({})).rejects.toMatchObject({
      status: 503,
      code: 'EVOLUTION_UPSTREAM_DOWN',
    });
    expect(postMock).not.toHaveBeenCalled();
  });

  test('prioriza EVOLUTION_API_URL de Vercel sobre system_settings', async () => {
    dbQueryMock.mockResolvedValue({ rows: [{ value: 'https://nuevo-host.example.com' }] });
    getMock.mockResolvedValue({ data: { instance: { state: 'open' } } });

    const service = require('../src/services/evolution.service');
    const result = await service.checkConnection();

    expect(result.status).toBe('CONNECTED');
    expect(createMock).toHaveBeenCalled();
    expect(createMock.mock.calls[0][0].baseURL).toBe(
      'https://evolution-api-production-15ed.up.railway.app'
    );
    expect(dbQueryMock).not.toHaveBeenCalled();
  });

  test('si no hay EVOLUTION_API_URL usa evolution_api_url de system_settings', async () => {
    delete process.env.EVOLUTION_API_URL;
    dbQueryMock.mockResolvedValue({ rows: [{ value: 'https://nuevo-host.example.com/' }] });
    getMock.mockResolvedValue({ data: { instance: { state: 'open' } } });

    const service = require('../src/services/evolution.service');
    const result = await service.checkConnection();

    expect(result.status).toBe('CONNECTED');
    expect(createMock).toHaveBeenCalled();
    expect(createMock.mock.calls[0][0].baseURL).toBe('https://nuevo-host.example.com');
  });

  test('checkConnection reutiliza la cache corta y opts.fresh la omite', async () => {
    getMock.mockResolvedValue({ data: { instance: { state: 'open' } } });
    const service = require('../src/services/evolution.service');

    const first = await service.checkConnection();
    const second = await service.checkConnection();
    expect(first.status).toBe('CONNECTED');
    expect(second.status).toBe('CONNECTED');
    expect(getMock).toHaveBeenCalledTimes(1);

    await service.checkConnection({ fresh: true });
    expect(getMock).toHaveBeenCalledTimes(2);
  });

  test('checkConnection vuelve a consultar cuando expira la cache de 5 s', async () => {
    getMock.mockResolvedValue({ data: { instance: { state: 'open' } } });
    const nowSpy = jest.spyOn(Date, 'now');
    let now = 1000000;
    nowSpy.mockImplementation(() => now);
    try {
      const service = require('../src/services/evolution.service');
      await service.checkConnection();
      now += 4999;
      await service.checkConnection();
      expect(getMock).toHaveBeenCalledTimes(1);

      now += 2;
      await service.checkConnection();
      expect(getMock).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  test('clearConnectionCache invalida la cache (p. ej. tras reconectar)', async () => {
    getMock.mockResolvedValue({ data: { instance: { state: 'open' } } });
    const service = require('../src/services/evolution.service');

    await service.checkConnection();
    service.clearConnectionCache();
    await service.checkConnection();
    expect(getMock).toHaveBeenCalledTimes(2);

    service.clearUrlCache();
    await service.checkConnection();
    expect(getMock).toHaveBeenCalledTimes(3);
  });

  test('deleteInstance elimina la instancia (credenciales/cache) en Evolution', async () => {
    deleteMock.mockResolvedValue({ data: { status: 'SUCCESS' } });
    const service = require('../src/services/evolution.service');

    const result = await service.deleteInstance();

    expect(result).toEqual({ status: 'SUCCESS' });
    expect(deleteMock).toHaveBeenCalledWith('/instance/delete/whatsapp-bot');
  });

  test('deleteInstance tolera una instancia que ya no existe', async () => {
    deleteMock.mockRejectedValue({ message: 'not found', response: { status: 404, data: {} } });
    const service = require('../src/services/evolution.service');

    const result = await service.deleteInstance();

    expect(result.status).toBe('SUCCESS');
    expect(result.message).toMatch(/no existe/i);
  });

  test('checkConnection sigue consultando una sola vez la API (sin fetchInstances)', async () => {
    getMock.mockResolvedValue({ data: { instance: { state: 'open' } } });
    const service = require('../src/services/evolution.service');

    await service.checkConnection();

    expect(getMock).toHaveBeenCalledTimes(1);
    expect(getMock.mock.calls[0][0]).toBe('/instance/connectionState/whatsapp-bot');
  });

  test('getAccountInfo devuelve telefono/nombre de la instancia vinculada (mejor esfuerzo)', async () => {
    getMock.mockImplementation((url) => {
      if (url === '/instance/fetchInstances') {
        return Promise.resolve({
          data: [
            { name: 'otra', ownerJid: '51900000000@s.whatsapp.net' },
            { name: 'whatsapp-bot', ownerJid: '51999000111@s.whatsapp.net', profileName: 'Mi Negocio' },
          ],
        });
      }
      return Promise.resolve({ data: { instance: { state: 'open' } } });
    });
    const service = require('../src/services/evolution.service');

    const info = await service.getAccountInfo();

    expect(info).toMatchObject({
      ownerJid: '51999000111@s.whatsapp.net',
      phone: '51999000111',
      profileName: 'Mi Negocio',
    });
    expect(getMock).toHaveBeenCalledWith(
      '/instance/fetchInstances',
      expect.objectContaining({ params: { instanceName: 'whatsapp-bot' } })
    );
  });

  test('getAccountInfo nunca lanza: si Evolution falla devuelve objeto vacio', async () => {
    getMock.mockRejectedValue(new Error('sin conexion'));
    const service = require('../src/services/evolution.service');

    await expect(service.getAccountInfo()).resolves.toEqual({});
  });
});
