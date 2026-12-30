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

  test('createInstance pide syncFullHistory y respeta settings explicitos', async () => {
    postMock.mockResolvedValue({ data: { instance: { instanceName: 'whatsapp-bot' } } });
    const service = require('../src/services/evolution.service');

    await service.createInstance();
    expect(postMock.mock.calls[0][0]).toBe('/instance/create');
    expect(postMock.mock.calls[0][1].settings).toEqual({ syncFullHistory: true });

    await service.createInstance({ settings: { syncFullHistory: false, rejectCall: true } });
    expect(postMock.mock.calls[1][1].settings).toEqual({ syncFullHistory: false, rejectCall: true });
  });

  test('findChats y findContacts normalizan las formas de respuesta y no mandan timeoutMs en el body', async () => {
    postMock.mockResolvedValueOnce({ data: { chats: [{ remoteJid: '51999000111@s.whatsapp.net' }] } });
    const service = require('../src/services/evolution.service');

    const chats = await service.findChats({ timeoutMs: 4500 });
    expect(chats).toHaveLength(1);
    expect(postMock).toHaveBeenCalledWith('/chat/findChats/whatsapp-bot', {}, { timeout: 4500 });

    postMock.mockResolvedValueOnce({ data: [{ remoteJid: '51944644742@s.whatsapp.net' }] });
    await expect(service.findChats()).resolves.toHaveLength(1);
    expect(postMock).toHaveBeenLastCalledWith('/chat/findChats/whatsapp-bot', {}, { timeout: 20000 });

    postMock.mockResolvedValueOnce({ data: { contacts: [{ remoteJid: '51944644742@s.whatsapp.net', pushName: 'Ana' }] } });
    const contacts = await service.findContacts({ where: { remoteJid: '51944644742@s.whatsapp.net' } });
    expect(contacts).toEqual([{ remoteJid: '51944644742@s.whatsapp.net', pushName: 'Ana' }]);
    expect(postMock).toHaveBeenLastCalledWith(
      '/chat/findContacts/whatsapp-bot',
      { where: { remoteJid: '51944644742@s.whatsapp.net' } },
      { timeout: 20000 }
    );

    postMock.mockResolvedValueOnce({ data: { records: [{ remoteJid: 'x@s.whatsapp.net' }] } });
    await expect(service.findContacts()).resolves.toHaveLength(1);
  });

  test('findMessages pagina por chat, normaliza { messages: { records, total, pages } } y acota el timeout', async () => {
    postMock.mockResolvedValue({
      data: {
        messages: {
          records: [{ key: { id: 'M1' } }, { key: { id: 'M2' } }],
          total: '7',
          pages: '3',
          currentPage: '2',
        },
      },
    });
    const service = require('../src/services/evolution.service');

    const res = await service.findMessages('51999000111@s.whatsapp.net', { page: 2, offset: 100, timeoutMs: 99999 });
    expect(res).toEqual({ records: [{ key: { id: 'M1' } }, { key: { id: 'M2' } }], total: 7, pages: 3, page: 2 });
    expect(postMock).toHaveBeenCalledWith(
      '/chat/findMessages/whatsapp-bot',
      { where: { key: { remoteJid: '51999000111@s.whatsapp.net' } }, page: 2, offset: 100 },
      { timeout: 30000 }
    );

    await service.findMessages('51999000111@s.whatsapp.net', { timeoutMs: 100 });
    expect(postMock.mock.calls[1][2]).toEqual({ timeout: 2000 });

    // offset fuera de rango se acota a 1..200
    await service.findMessages('51999000111@s.whatsapp.net', { offset: 9999 });
    expect(postMock.mock.calls[2][1].offset).toBe(200);
    await service.findMessages('51999000111@s.whatsapp.net', { offset: 0 });
    expect(postMock.mock.calls[3][1].offset).toBe(50);

    // Sin JID no hay llamada al proveedor.
    postMock.mockClear();
    await expect(service.findMessages('')).resolves.toEqual({ records: [], total: 0, pages: 0, page: 1 });
    expect(postMock).not.toHaveBeenCalled();
  });

  test('getBase64FromMediaMessage envia la key del mensaje y devuelve la respuesta cruda', async () => {
    postMock.mockResolvedValue({ data: { base64: 'aGVsbG8=', mimetype: 'image/jpeg' } });
    const service = require('../src/services/evolution.service');
    const key = { id: 'M1', remoteJid: '51999000111@s.whatsapp.net', fromMe: true };

    const data = await service.getBase64FromMediaMessage({ key, timeoutMs: 9000 });
    expect(data).toEqual({ base64: 'aGVsbG8=', mimetype: 'image/jpeg' });
    expect(postMock).toHaveBeenCalledWith(
      '/chat/getBase64FromMediaMessage/whatsapp-bot',
      { message: { key }, convertToMp4: false },
      { timeout: 9000 }
    );

    await service.getBase64FromMediaMessage({ key, message: { imageMessage: { mimetype: 'image/jpeg' } } });
    expect(postMock.mock.calls[1][1].message.message).toEqual({ imageMessage: { mimetype: 'image/jpeg' } });

    postMock.mockClear();
    await expect(service.getBase64FromMediaMessage({})).resolves.toBeNull();
    expect(postMock).not.toHaveBeenCalled();
  });

  test('fetchProfilePicture y fetchProfile son mejor esfuerzo: nunca lanzan', async () => {
    const service = require('../src/services/evolution.service');

    postMock.mockResolvedValueOnce({ data: { profilePictureUrl: 'https://pps.whatsapp.net/foto.jpg' } });
    await expect(service.fetchProfilePicture('51999000111@s.whatsapp.net')).resolves.toBe('https://pps.whatsapp.net/foto.jpg');
    expect(postMock).toHaveBeenCalledWith(
      '/chat/fetchProfilePictureUrl/whatsapp-bot',
      { number: '51999000111@s.whatsapp.net' },
      { timeout: 8000 }
    );

    postMock.mockResolvedValueOnce({ data: { profilePictureUrl: 'no-es-url' } });
    await expect(service.fetchProfilePicture('51999000111')).resolves.toBeNull();
    expect(postMock).toHaveBeenLastCalledWith(
      '/chat/fetchProfilePictureUrl/whatsapp-bot',
      { number: '51999000111' },
      { timeout: 8000 }
    );

    postMock.mockRejectedValueOnce(new Error('sin foto'));
    await expect(service.fetchProfilePicture('51999000111')).resolves.toBeNull();
    await expect(service.fetchProfilePicture('')).resolves.toBeNull();

    postMock.mockResolvedValueOnce({ data: { name: 'Ana', picture: 'https://pps.whatsapp.net/a.jpg' } });
    const profile = await service.fetchProfile('51944644742');
    expect(profile).toEqual({ name: 'Ana', picture: 'https://pps.whatsapp.net/a.jpg' });
    expect(postMock).toHaveBeenLastCalledWith(
      '/chat/fetchProfile/whatsapp-bot',
      { number: '51944644742' },
      { timeout: 8000 }
    );

    postMock.mockRejectedValueOnce(new Error('no existe'));
    await expect(service.fetchProfile('51944644742')).resolves.toBeNull();
  });

  test('setSettings aplica ajustes y devuelve null si la ruta no existe en esa version de Evolution', async () => {
    const service = require('../src/services/evolution.service');

    postMock.mockResolvedValueOnce({ data: { syncFullHistory: true } });
    const ok = await service.setSettings({ syncFullHistory: true });
    expect(ok).toEqual({ syncFullHistory: true });
    expect(postMock).toHaveBeenCalledWith(
      '/settings/set/whatsapp-bot',
      { syncFullHistory: true },
      { timeout: 8000 }
    );

    postMock.mockRejectedValueOnce({ response: { status: 404 } });
    await expect(service.setSettings({ syncFullHistory: true })).resolves.toBeNull();
  });
});
