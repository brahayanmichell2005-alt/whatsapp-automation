// Verifica el ciclo de vida de la sesion de WhatsApp ("Chat en Vivo" como
// WhatsApp Web): al vincular por QR se crea una sesion y se cargan los chats
// de esa cuenta; al desconectar se cierra la sesion real en Evolution
// (logout + delete de instancia), se vacia la bandeja en vivo y se vuelve al
// QR; recargar o reiniciar no resucita datos; vincular otra cuenta no mezcla
// conversaciones ni mensajes. El historial permanente y el CRM no se borran.
//
// Ejecutar:  npm run check

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setEnv, load, inject, fakePg, SRC } = require('./_harness');

const REPO = path.resolve(SRC, '..', '..');
const readSource = (rel) => fs.readFileSync(path.join(REPO, rel), 'utf8');

const ENV = {
  DATABASE_URL: 'postgresql://check:check@127.0.0.1:5432/check',
  NODE_ENV: 'test',
  EVOLUTION_INSTANCE: 'whatsapp-bot',
};

// ---------------------------------------------------------------- utilidades
// Devuelve el cuerpo { ... } de una funcion de nivel superior (o metodo) por
// nombre, equilibrando llaves. Sirve para inspeccionar el codigo real.
function functionBody(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `no se encontro la funcion ${name}`);
  const open = source.indexOf('{', start);
  assert.notEqual(open, -1, `no se encontro el cuerpo de ${name}`);
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(open + 1, i);
    }
  }
  throw new Error(`funcion sin cerrar: ${name}`);
}

function mockRes() {
  const res = {
    statusCode: 200,
    body: undefined,
    headers: {},
  };
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = (body) => {
    res.body = body;
    return res;
  };
  res.setHeader = (key, value) => {
    res.headers[key] = value;
  };
  res.send = (body) => {
    res.body = body;
    return res;
  };
  return res;
}

// ------------------------------------------- dobles en memoria de la sesion
function makeSessionStore() {
  const state = {
    rows: [],
    nextId: 1,
    calls: [],
  };
  const active = () =>
    state.rows
      .filter((r) => r.status === 'CONNECTED')
      .sort((a, b) => String(b.connected_at).localeCompare(String(a.connected_at)) || b.id - a.id)[0] || null;

  const model = {
    findActive: async () => {
      state.calls.push('findActive');
      return active();
    },
    findById: async (id) => state.rows.find((r) => r.id === Number(id)) || null,
    createActive: async (data = {}) => {
      state.calls.push('createActive');
      // Imita el indice unico parcial uq_whatsapp_sessions_active.
      const existing = active();
      if (existing) return { ...existing };
      const row = {
        id: state.nextId++,
        instance_name: data.instanceName || '',
        account_key: data.accountKey || null,
        owner_jid: data.ownerJid || null,
        phone: data.phone || null,
        profile_name: data.profileName || null,
        status: 'CONNECTED',
        connected_at: new Date(Date.now() + state.nextId * 1000).toISOString(),
        disconnected_at: null,
      };
      state.rows.push(row);
      return { ...row };
    },
    updateMetadata: async (id, data = {}) => {
      state.calls.push('updateMetadata');
      const row = state.rows.find((r) => r.id === Number(id) && r.status === 'CONNECTED');
      if (!row) return null;
      // COALESCE: solo se pisan los campos presentes.
      if (data.accountKey) row.account_key = data.accountKey;
      if (data.ownerJid) row.owner_jid = data.ownerJid;
      if (data.phone) row.phone = data.phone;
      if (data.profileName) row.profile_name = data.profileName;
      return { ...row };
    },
    deactivateActive: async () => {
      state.calls.push('deactivateActive');
      let count = 0;
      for (const row of state.rows) {
        if (row.status === 'CONNECTED') {
          row.status = 'DISCONNECTED';
          row.disconnected_at = new Date().toISOString();
          count += 1;
        }
      }
      return count;
    },
  };
  return { state, model };
}

function makeEvolution(overrides = {}) {
  const ev = {
    calls: [],
    connection: { status: 'DISCONNECTED' },
    account: {},
    logoutResult: { status: 'SUCCESS' },
    deleteResult: { status: 'SUCCESS' },
    logoutError: null,
    deleteError: null,
    ...overrides,
  };
  ev.service = {
    checkConnection: async (opts) => {
      ev.calls.push({ fn: 'checkConnection', opts });
      if (ev.checkError) throw ev.checkError;
      return { ...ev.connection };
    },
    logoutInstance: async () => {
      ev.calls.push({ fn: 'logoutInstance' });
      if (ev.logoutError) throw ev.logoutError;
      return ev.logoutResult;
    },
    deleteInstance: async () => {
      ev.calls.push({ fn: 'deleteInstance' });
      if (ev.deleteError) throw ev.deleteError;
      return ev.deleteResult;
    },
    getAccountInfo: async () => {
      ev.calls.push({ fn: 'getAccountInfo' });
      if (ev.accountError) throw ev.accountError;
      return { ...ev.account };
    },
    clearConnectionCache: () => {
      ev.calls.push({ fn: 'clearConnectionCache' });
    },
  };
  ev.count = (fn) => ev.calls.filter((c) => c.fn === fn).length;
  ev.resetCalls = () => {
    ev.calls.length = 0;
  };
  return ev;
}

// Carga el servicio real de sesion con el modelo en memoria y Evolution falso.
// setEnv limpia la cache de src/, por eso los inject van despues.
function setupService({ store, evolution, env = ENV } = {}) {
  setEnv(env);
  const sessionStore = store || makeSessionStore();
  const ev = evolution || makeEvolution();
  inject('models/whatsappSession.model.js', sessionStore.model);
  inject('services/evolution.service.js', ev.service);
  const service = load('services/whatsappSession.service.js');
  return { store: sessionStore, state: sessionStore.state, evolution: ev, service };
}

// ===========================================================================
// 1) Servicio de sesion: conectar, desconectar, reiniciar, cambiar de cuenta
// ===========================================================================
describe('Sesion de WhatsApp: conectar, desconectar y no resucitar datos', () => {
  test('1 y 8) conectar por QR crea la sesion activa con la cuenta y desconectar cierra la sesion real en Evolution', async () => {
    const { service, state, evolution } = setupService();

    const synced = await service.syncConnection({
      status: 'CONNECTED',
      ownerJid: '51999000111:3@s.whatsapp.net',
      profileName: 'Mi Negocio',
    });
    assert.equal(synced.status, 'CONNECTED');
    assert.equal(synced.connected, true);
    assert.equal(synced.session_id, 1);
    assert.deepEqual(synced.account, {
      phone: '51999000111',
      profile_name: 'Mi Negocio',
      owner_jid: '51999000111@s.whatsapp.net',
    });
    assert.equal(state.rows.length, 1);
    assert.equal(state.rows[0].status, 'CONNECTED');
    assert.equal(state.rows[0].instance_name, 'whatsapp-bot');
    assert.equal(state.rows[0].account_key, 'phone:51999000111');

    // Con la conexion real CONNECTED, la sesion queda viva para el panel.
    evolution.connection = { status: 'CONNECTED' };
    const live = await service.getLiveSession();
    assert.equal(live.id, 1);
    assert.equal(live.phone, '51999000111');

    // Desconexion: logout + delete de instancia (credenciales/cache) + sesion cerrada.
    evolution.resetCalls();
    const result = await service.disconnect();
    assert.equal(result.status, 'DISCONNECTED');
    assert.equal(result.connected, false);
    assert.equal(result.session_id, null);
    assert.equal(result.account, null);
    assert.equal(result.sessions_closed, 1);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(
      evolution.calls.map((c) => c.fn),
      ['logoutInstance', 'deleteInstance', 'clearConnectionCache']
    );
    assert.equal(state.rows[0].status, 'DISCONNECTED');
    assert.ok(state.rows[0].disconnected_at);
    assert.equal(await service.getActiveSession(), null);

    evolution.connection = { status: 'DISCONNECTED' };
    assert.equal(await service.getLiveSession(), null);
  });

  test('2 y 3) al desconectar se cierra la sesion activa y nada de la sesion anterior vuelve a estar viva', async () => {
    const store = makeSessionStore();
    const evolution = makeEvolution();
    const { service } = setupService({ store, evolution });

    const first = await service.syncConnection({
      status: 'CONNECTED',
      ownerJid: '51999000111@s.whatsapp.net',
      profileName: 'Cuenta A',
    });
    assert.equal(first.session_id, 1);

    const closed = await service.disconnect();
    assert.equal(closed.sessions_closed, 1);
    evolution.connection = { status: 'CONNECTED' }; // aunque el proveedor tarde en reflejarlo, en BD no hay sesion activa
    assert.equal(await service.getLiveSession(), null, 'sin sesion activa en BD no se resucita la anterior');
    assert.equal(store.state.rows.filter((r) => r.status === 'CONNECTED').length, 0);

    // Al volver a vincular (incluso la misma cuenta) se abre una sesion nueva:
    // las conversaciones de la sesion 1 no pertenecen a la sesion 2.
    const again = await service.syncConnection({
      status: 'CONNECTED',
      ownerJid: '51999000111@s.whatsapp.net',
      profileName: 'Cuenta A',
    });
    assert.equal(again.session_id, 2);
    assert.notEqual(again.session_id, first.session_id);
    assert.equal(store.state.rows.length, 2);
    assert.equal(store.state.rows[0].status, 'DISCONNECTED');
    assert.equal(store.state.rows[1].status, 'CONNECTED');
  });

  test('4 y 5) recargar la pagina o reiniciar el backend tras desconectar no resucita la sesion ni los datos', async () => {
    const store = makeSessionStore();
    const evolution = makeEvolution();
    let ctx = setupService({ store, evolution });
    await ctx.service.syncConnection({
      status: 'CONNECTED',
      ownerJid: '51999000111@s.whatsapp.net',
      profileName: 'Cuenta A',
    });
    await ctx.service.disconnect();

    // "Reinicio del backend / recarga": se recargan los modulos con el mismo
    // almacen persistente (lo que habia en la base de datos).
    ctx = setupService({ store, evolution });
    store.state.calls.length = 0; // solo cuenta lo que ocurre despues del reinicio
    evolution.connection = { status: 'DISCONNECTED' };

    assert.equal(await ctx.service.getLiveSession(), null);
    assert.deepEqual(
      store.state.calls,
      ['findActive'],
      'sin sesion activa solo lee la BD: no consulta al proveedor ni crea nada'
    );
    assert.equal(await ctx.service.getActiveSession(), null);

    // Un mensaje entrante tras el reinicio tampoco crea sesion si el proveedor
    // no confirma CONNECTED.
    assert.equal(await ctx.service.resolveSessionForIntake(), null);
    assert.equal(store.state.rows.filter((r) => r.status === 'CONNECTED').length, 0);
    assert.equal(store.state.calls.includes('createActive'), false);

    // El health del panel (syncConnection DISCONNECTED) mantiene todo apagado.
    const synced = await ctx.service.syncConnection({ status: 'DISCONNECTED' });
    assert.equal(synced.session_id, null);
    assert.equal(synced.account, null);
    assert.equal(store.state.rows.filter((r) => r.status === 'CONNECTED').length, 0);
  });

  test('6) vincular otra cuenta cierra la sesion anterior y abre una sesion nueva con la cuenta nueva', async () => {
    const { service, state } = setupService();

    const a = await service.syncConnection({
      status: 'CONNECTED',
      ownerJid: '51999000111@s.whatsapp.net',
      profileName: 'Cuenta A',
    });
    assert.equal(a.session_id, 1);
    assert.equal(a.account.phone, '51999000111');

    // Llega la conexion de la cuenta B (mismo u otro instante, sin logout previo).
    const b = await service.syncConnection({
      status: 'CONNECTED',
      ownerJid: '51988000222:5@s.whatsapp.net',
      profileName: 'Cuenta B',
    });
    assert.equal(b.session_id, 2);
    assert.notEqual(b.session_id, a.session_id);
    assert.equal(b.account.phone, '51988000222');
    assert.equal(b.account.profile_name, 'Cuenta B');

    assert.equal(state.rows.find((r) => r.id === 1).status, 'DISCONNECTED');
    assert.ok(state.rows.find((r) => r.id === 1).disconnected_at);
    assert.equal(state.rows.find((r) => r.id === 2).status, 'CONNECTED');
    assert.equal(state.rows.filter((r) => r.status === 'CONNECTED').length, 1);
    assert.equal((await service.getActiveSession()).id, 2);
    assert.equal((await service.getActiveSession()).account_key, 'phone:51988000222');
  });

  test('resolveSessionForIntake: usa la activa, o crea solo si Evolution confirma CONNECTED (primer arranque)', async () => {
    const { service, state, evolution } = setupService();
    evolution.connection = { status: 'DISCONNECTED' };
    assert.equal(await service.resolveSessionForIntake(), null);
    assert.equal(state.rows.length, 0);

    evolution.connection = { status: 'CONNECTED' };
    evolution.account = {
      ownerJid: '51988000222@s.whatsapp.net',
      phone: '51988000222',
      profileName: 'Cuenta Dos',
    };
    const session = await service.resolveSessionForIntake();
    assert.equal(session.id, 1);
    assert.equal(session.phone, '51988000222');
    assert.equal(session.account_key, 'phone:51988000222');
    const checks = evolution.calls.filter((c) => c.fn === 'checkConnection');
    assert.equal(checks.length, 2);
    assert.equal(checks[1].opts.fresh, true, 'la consulta de intake no usa la cache corta');

    // Con la sesion ya activa, el intake no consulta de nuevo al proveedor.
    const again = await service.resolveSessionForIntake();
    assert.equal(again.id, 1);
    assert.equal(evolution.count('checkConnection'), 2);
  });

  test('getLiveSession: si Evolution esta DISCONNECTED cierra la sesion activa; si esta CONNECTING no la destruye', async () => {
    const { service, state, evolution } = setupService();
    await service.syncConnection({
      status: 'CONNECTED',
      ownerJid: '51999000111@s.whatsapp.net',
    });

    evolution.connection = { status: 'CONNECTING' };
    assert.equal(await service.getLiveSession(), null);
    assert.equal(state.rows[0].status, 'CONNECTED', 'CONNECTING no cierra la sesion');

    evolution.connection = { status: 'DISCONNECTED' };
    assert.equal(await service.getLiveSession(), null);
    assert.equal(state.rows[0].status, 'DISCONNECTED');
    assert.ok(state.rows[0].disconnected_at);
  });

  test('metadatos: la clave de respaldo instance:* se completa con la cuenta real sin abrir otra sesion', async () => {
    const { service, state } = setupService();

    // Sin identidad y sin datos del proveedor: clave de respaldo.
    const first = await service.syncConnection({ status: 'CONNECTED' });
    assert.equal(first.session_id, 1);
    assert.equal(state.rows[0].account_key, 'instance:whatsapp-bot');
    assert.equal(state.rows[0].phone, null);
    assert.equal(state.rows[0].profile_name, null);

    // Despues llega la identidad real (webhook connection.update / QR): se
    // enriquece la MISMA sesion, sin abrir otra ni perder el hilo.
    const second = await service.syncConnection({
      status: 'CONNECTED',
      ownerJid: '51999000111:7@s.whatsapp.net',
      profileName: 'Mi Negocio',
    });
    assert.equal(second.session_id, 1);
    assert.equal(state.rows.length, 1);
    assert.equal(state.rows[0].account_key, 'phone:51999000111');
    assert.equal(state.rows[0].phone, '51999000111');
    assert.equal(state.rows[0].profile_name, 'Mi Negocio');
    assert.equal(state.rows[0].owner_jid, '51999000111@s.whatsapp.net');
  });

  test('identidad: normaliza JIDs, telefonos y claves de cuenta', () => {
    const { service } = setupService();
    assert.equal(service.normalizeOwnerJid('51999000111:12@s.whatsapp.net'), '51999000111@s.whatsapp.net');
    assert.equal(service.normalizeOwnerJid('51999000111@c.us'), '51999000111@c.us');
    assert.equal(service.normalizeOwnerJid('51999000111'), '51999000111@s.whatsapp.net');
    assert.equal(service.normalizeOwnerJid(''), null);
    assert.equal(service.phoneFromJid('51999000111:2@s.whatsapp.net'), '51999000111');
    assert.equal(service.normalizePhone('+51 999 000 111'), '51999000111');
    assert.equal(service.normalizePhone(''), null);
    assert.equal(service.isRealAccountKey('instance:whatsapp-bot'), false);
    assert.equal(service.isRealAccountKey('phone:51999000111'), true);
    assert.equal(service.buildAccountKey({ ownerJid: '51999000111@s.whatsapp.net' }), 'phone:51999000111');
    assert.deepEqual(
      service.normalizeInfo({ wuid: '51999000111:2@s.whatsapp.net', pushName: 'Ana' }),
      {
        ownerJid: '51999000111@s.whatsapp.net',
        phone: '51999000111',
        profileName: 'Ana',
        accountKey: 'phone:51999000111',
      }
    );
  });
});

describe('Desconexion: cierre real en el proveedor y manejo de fallos', () => {
  test('si falla un paso del proveedor (logout) se intenta delete, se cierra la sesion local y se reporta la advertencia', async () => {
    const { service, state, evolution } = setupService();
    await service.syncConnection({
      status: 'CONNECTED',
      ownerJid: '51999000111@s.whatsapp.net',
    });

    evolution.logoutError = Object.assign(new Error('logout caido'), { status: 502 });
    const result = await service.disconnect();
    assert.equal(result.status, 'DISCONNECTED');
    assert.equal(result.connected, false);
    assert.equal(result.sessions_closed, 1);
    assert.equal(result.errors.length, 1);
    assert.equal(result.errors[0].step, 'logout');
    assert.equal(result.errors[0].status, 502);
    assert.equal(evolution.count('logoutInstance'), 1);
    assert.equal(evolution.count('deleteInstance'), 1, 'delete se intenta aunque falle logout');
    assert.equal(evolution.count('clearConnectionCache'), 1);
    assert.equal(state.rows[0].status, 'DISCONNECTED');
  });

  test('si falla delete pero logout funciona, la sesion local se cierra y queda la advertencia', async () => {
    const { service, state, evolution } = setupService();
    await service.syncConnection({
      status: 'CONNECTED',
      ownerJid: '51999000111@s.whatsapp.net',
    });

    evolution.deleteError = Object.assign(new Error('delete caido'), { status: 502 });
    const result = await service.disconnect();
    assert.equal(result.status, 'DISCONNECTED');
    assert.equal(result.sessions_closed, 1);
    assert.deepEqual(result.errors.map((e) => e.step), ['delete']);
    assert.equal(evolution.count('logoutInstance'), 1);
    assert.equal(evolution.count('deleteInstance'), 1);
    assert.equal(state.rows[0].status, 'DISCONNECTED');
  });

  test('si fallan logout y delete responde 502 PROVIDER_DISCONNECT_FAILED, limpia cache y cierra la sesion local', async () => {
    const { service, state, evolution } = setupService();
    await service.syncConnection({
      status: 'CONNECTED',
      ownerJid: '51999000111@s.whatsapp.net',
    });

    evolution.logoutError = Object.assign(new Error('logout caido'), { status: 502 });
    evolution.deleteError = Object.assign(new Error('delete caido'), { status: 502 });
    await assert.rejects(service.disconnect(), (err) => {
      assert.equal(err.status, 502);
      assert.equal(err.code, 'PROVIDER_DISCONNECT_FAILED');
      assert.deepEqual(err.errors.map((e) => e.step), ['logout', 'delete']);
      return true;
    });
    assert.equal(state.rows[0].status, 'DISCONNECTED');
    assert.equal(evolution.count('clearConnectionCache'), 1);
  });

  test('si algun error del proveedor trae 503, el fallo total se propaga como 503 y la sesion queda cerrada', async () => {
    const { service, state, evolution } = setupService();
    await service.syncConnection({
      status: 'CONNECTED',
      ownerJid: '51999000111@s.whatsapp.net',
    });

    evolution.logoutError = Object.assign(new Error('timeout'), { status: 503 });
    evolution.deleteError = new Error('sin status');
    await assert.rejects(service.disconnect(), (err) => {
      assert.equal(err.status, 503);
      assert.equal(err.code, 'PROVIDER_DISCONNECT_FAILED');
      return true;
    });
    assert.equal(state.rows[0].status, 'DISCONNECTED');
    assert.equal(evolution.count('clearConnectionCache'), 1);
  });

  test('si falla cerrar la sesion en la base de datos responde 503 SESSION_CLOSE_FAILED tras intentar el proveedor', async () => {
    const { service, store, evolution } = setupService();
    await service.syncConnection({
      status: 'CONNECTED',
      ownerJid: '51999000111@s.whatsapp.net',
    });

    store.model.deactivateActive = async () => {
      throw new Error('db caida');
    };
    await assert.rejects(service.disconnect(), (err) => {
      assert.equal(err.status, 503);
      assert.equal(err.code, 'SESSION_CLOSE_FAILED');
      return true;
    });
    assert.equal(evolution.count('logoutInstance'), 1);
    assert.equal(evolution.count('deleteInstance'), 1);
    assert.equal(evolution.count('clearConnectionCache'), 1, 'la cache se limpia aunque falle la BD');
  });
});

// ===========================================================================
// 2) Conversaciones por sesion (modelo real + fakePg en memoria + controller)
// ===========================================================================
function makeConversationDb() {
  const db = {
    conversations: [],
    customers: new Map(),
    queries: [],
    nextId: 100,
  };
  db.addCustomer = (id, data = {}) => {
    db.customers.set(Number(id), {
      id: Number(id),
      name: `Cliente ${id}`,
      phone: `51999000${String(id).padStart(3, '0')}`,
      ...data,
    });
    return db.customers.get(Number(id));
  };
  db.addConversation = (row = {}) => {
    const conv = {
      id: db.nextId++,
      customer_id: row.customer_id,
      session_id: row.session_id === undefined ? null : row.session_id,
      status: row.status || 'OPEN',
      pinned: row.pinned === true,
      started_at: row.started_at || new Date(Date.UTC(2026, 0, 1, 0, 0, db.nextId)).toISOString(),
      last_message_at: row.last_message_at === undefined ? null : row.last_message_at,
    };
    db.conversations.push(conv);
    return conv;
  };
  db.handler = async (text, params = []) => {
    db.queries.push({ text, params });
    const sql = text.replace(/\s+/g, ' ').trim();

    if (/^SELECT \* FROM conversations WHERE id = \$1 LIMIT 1/.test(sql)) {
      const row = db.conversations.find((c) => c.id === Number(params[0]));
      return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
    }
    if (/^SELECT \* FROM conversations WHERE customer_id = \$1 AND session_id IS NOT DISTINCT FROM \$2/.test(sql)) {
      const [customerId, sessionId] = params;
      const row = db.conversations
        .filter(
          (c) =>
            c.customer_id === Number(customerId) &&
            (sessionId === null || sessionId === undefined
              ? c.session_id === null || c.session_id === undefined
              : Number(c.session_id) === Number(sessionId)) &&
            ['OPEN', 'PENDING', 'HUMAN'].includes(c.status)
        )
        .sort((a, b) => String(b.started_at).localeCompare(String(a.started_at)))[0];
      return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
    }
    if (/^INSERT INTO conversations \(customer_id, session_id, status\) VALUES \(\$1, \$2, 'OPEN'\) RETURNING \*/.test(sql)) {
      const row = db.addConversation({
        customer_id: Number(params[0]),
        session_id: params[1] === undefined ? null : params[1],
      });
      return { rows: [{ ...row }], rowCount: 1 };
    }
    if (/^SELECT conv\.\*/.test(sql) && /WHERE conv\.session_id = \$3/.test(sql)) {
      const [limit, offset, sessionId] = params;
      const rows = db.conversations
        .filter((c) => Number(c.session_id) === Number(sessionId))
        .sort((a, b) => {
          const pinDiff = Number(b.pinned) - Number(a.pinned);
          if (pinDiff) return pinDiff;
          const dateDiff = String(b.last_message_at || '').localeCompare(String(a.last_message_at || ''));
          if (dateDiff) return dateDiff;
          return b.id - a.id;
        })
        .slice(Number(offset), Number(offset) + Number(limit))
        .map((c) => {
          const cust = db.customers.get(c.customer_id) || {};
          return {
            ...c,
            customer_name: cust.name || null,
            customer_phone: cust.phone || null,
            customer_funnel_stage: cust.funnel_stage || 'NUEVO',
            customer_notes: cust.notes || null,
            customer_ai_paused: Boolean(cust.ai_paused),
            last_message_preview: c.last_message_preview || null,
          };
        });
      return { rows, rowCount: rows.length };
    }
    if (/^SELECT \* FROM conversations WHERE status = \$1/.test(sql)) {
      const [status, limit, offset] = params;
      const rows = db.conversations
        .filter((c) => c.status === status)
        .slice(Number(offset), Number(offset) + Number(limit))
        .map((c) => ({ ...c }));
      return { rows, rowCount: rows.length };
    }
    if (/^SELECT \* FROM conversations ORDER BY/.test(sql)) {
      const [limit, offset] = params;
      const rows = db.conversations.slice(Number(offset), Number(offset) + Number(limit)).map((c) => ({ ...c }));
      return { rows, rowCount: rows.length };
    }
    throw new Error(`SQL no simulada en el check: ${sql}`);
  };
  return db;
}

function setupConversations({ db, sessionId = null } = {}) {
  setEnv(ENV);
  const convDb = db || makeConversationDb();
  fakePg.reset();
  fakePg.handler = convDb.handler;
  const live = { session: sessionId ? { id: sessionId } : null };
  inject('services/whatsappSession.service.js', {
    getLiveSession: async () => live.session,
  });
  const model = load('models/conversation.model.js');
  const controller = load('controllers/conversation.controller.js');
  return { db: convDb, live, model, controller };
}

describe('Conversaciones por sesion: la bandeja en vivo no mezcla cuentas y el historial se conserva', () => {
  test('1, 2 y 6) view=chat lista solo las conversaciones de la sesion viva; sin sesion queda vacio y no consulta la BD', async () => {
    const db = makeConversationDb();
    db.addCustomer(1, { name: 'Ana' });
    db.addCustomer(2, { name: 'Luis' });
    // Conversacion historica (sin sesion) y de dos cuentas distintas.
    const historical = db.addConversation({ customer_id: 1, session_id: null, last_message_at: '2026-01-01T00:00:00.000Z' });
    const fromA = db.addConversation({ customer_id: 1, session_id: 1, last_message_at: '2026-01-02T00:00:00.000Z' });
    const fromB = db.addConversation({ customer_id: 2, session_id: 2, last_message_at: '2026-01-03T00:00:00.000Z' });

    const { controller, live, db: convDb } = setupConversations({ db, sessionId: 2 });

    const res = mockRes();
    await controller.list({ query: { view: 'chat', limit: '50' } }, res, (err) => {
      throw err;
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.length, 1);
    assert.equal(res.body[0].id, fromB.id);
    assert.equal(res.body[0].session_id, 2);
    assert.equal(res.body[0].customer_name, 'Luis');
    assert.equal(res.body.some((c) => c.id === fromA.id || c.id === historical.id), false);

    // El historial permanente (sin view=chat) conserva TODAS las conversaciones.
    const historyRes = mockRes();
    await controller.list({ query: { limit: '50' } }, historyRes, (err) => {
      throw err;
    });
    assert.deepEqual(
      historyRes.body.map((c) => c.id).sort((a, b) => a - b),
      [historical.id, fromA.id, fromB.id].sort((a, b) => a - b)
    );

    // Desconectado (sin sesion viva): bandeja vacia, sin consultar conversaciones.
    live.session = null;
    convDb.queries.length = 0;
    const emptyRes = mockRes();
    await controller.list({ query: { view: 'chat' } }, emptyRes, (err) => {
      throw err;
    });
    assert.deepEqual(emptyRes.body, []);
    assert.equal(convDb.queries.length, 0, 'sin sesion viva no debe consultar la base');
  });

  test('3, 6 y 7) findOrCreateOpenByCustomer separa conversaciones por sesion (no reutiliza hilos de otra cuenta)', async () => {
    const db = makeConversationDb();
    const { model } = setupConversations({ db });

    const s1 = await model.findOrCreateOpenByCustomer(1, 10);
    assert.equal(s1.session_id, 10);
    const s1Again = await model.findOrCreateOpenByCustomer(1, 10);
    assert.equal(s1Again.id, s1.id, 'en la misma sesion se reutiliza la conversacion abierta');

    const s2 = await model.findOrCreateOpenByCustomer(1, 20);
    assert.notEqual(s2.id, s1.id, 'otra sesion abre una conversacion nueva para el mismo cliente');
    assert.equal(s2.session_id, 20);

    // El historial sin sesion (conversaciones antiguas) tampoco se mezcla con la sesion viva.
    const legacy = await model.findOrCreateOpenByCustomer(1, null);
    assert.notEqual(legacy.id, s1.id);
    assert.notEqual(legacy.id, s2.id);
    assert.equal(legacy.session_id, null);

    assert.equal((await model.findOpenByCustomer(1, 10)).id, s1.id);
    assert.equal((await model.findOpenByCustomer(1, 20)).id, s2.id);
    assert.equal((await model.findOpenByCustomer(1, null)).id, legacy.id);
  });
});

// ===========================================================================
// 3) Mensajes del chat en vivo: guards por sesion (409) e historial intacto
// ===========================================================================
function setupMessages() {
  setEnv(ENV);
  const calls = [];
  const state = {
    conversations: {
      10: { id: 10, customer_id: 1, session_id: 11, status: 'OPEN' }, // otra sesion / cerrada
      20: { id: 20, customer_id: 1, session_id: 22, status: 'OPEN' }, // sesion viva
    },
    messages: {
      5: { id: 5, conversation_id: 10, customer_id: 1, direction: 'OUTBOUND', external_message_id: 'ext-5' },
      6: { id: 6, conversation_id: 20, customer_id: 1, direction: 'OUTBOUND', external_message_id: 'ext-6' },
    },
    liveSession: { id: 22 },
    connection: { status: 'CONNECTED' },
  };

  const rec = (name, result) => async (...args) => {
    calls.push({ name, args });
    return typeof result === 'function' ? result(...args) : result;
  };

  inject('models/message.model.js', {
    list: rec('messages.list', [{ id: 1, content: 'hist' }]),
    listByConversation: rec('messages.listByConversation', [{ id: 2, content: 'live' }]),
    listSince: rec('messages.listSince', [{ id: 3, content: 'since' }]),
    listStatuses: rec('messages.listStatuses', [{ id: 2, status: 'READ' }]),
    deleteByConversation: rec('messages.deleteByConversation', 3),
    findById: async (id) => {
      calls.push({ name: 'messages.findById', args: [id] });
      return state.messages[Number(id)] || null;
    },
    remove: rec('messages.remove', true),
    create: async (data) => {
      calls.push({ name: 'messages.create', args: [data] });
      return { id: 99, ...data };
    },
    listRecentByConversation: rec('messages.listRecentByConversation', [
      { direction: 'INBOUND', content: 'Hola, quiero informacion' },
    ]),
    getMediaData: rec('messages.getMediaData', null),
    cacheMediaData: rec('messages.cacheMediaData', true),
  });
  inject('models/conversation.model.js', {
    findById: async (id) => {
      calls.push({ name: 'conversation.findById', args: [id] });
      return state.conversations[Number(id)] || null;
    },
    touchLastMessage: rec('conversation.touchLastMessage', true),
  });
  inject('models/customer.model.js', {
    findById: async (id) => {
      calls.push({ name: 'customer.findById', args: [id] });
      if (Number(id) !== 1) return null;
      return { id: 1, phone: '51999000111', remote_jid: null };
    },
    touchLastMessage: rec('customer.touchLastMessage', true),
  });
  inject('models/messageQueue.model.js', {
    cancelPendingByCustomer: rec('queue.cancelPendingByCustomer', 0),
  });
  inject('models/automationLog.model.js', {
    record: rec('log.record', {}),
  });
  inject('services/evolution.service.js', {
    checkConnection: async () => {
      calls.push({ name: 'evolution.checkConnection' });
      return { ...state.connection };
    },
    sendTextMessage: rec('evolution.sendTextMessage', { externalMessageId: 'ext-out-1' }),
    sendMediaMessage: rec('evolution.sendMediaMessage', { externalMessageId: 'ext-media-1' }),
    sendAudioMessage: rec('evolution.sendAudioMessage', { externalMessageId: 'ext-audio-1' }),
    sendStickerMessage: rec('evolution.sendStickerMessage', { externalMessageId: 'ext-sticker-1' }),
    sendContactMessage: rec('evolution.sendContactMessage', { externalMessageId: 'ext-contact-1' }),
    sendPollMessage: rec('evolution.sendPollMessage', { externalMessageId: 'ext-poll-1' }),
    sendEventMessage: rec('evolution.sendEventMessage', { externalMessageId: 'ext-event-1' }),
    revokeMessage: rec('evolution.revokeMessage', { revoked: true }),
  });
  inject('services/ai.service.js', {
    isEnabled: () => true,
    chat: rec('ai.chat', 'Respuesta sugerida'),
  });
  inject('services/whatsappSession.service.js', {
    getLiveSession: async () => {
      calls.push({ name: 'session.getLiveSession' });
      return state.liveSession ? { ...state.liveSession } : null;
    },
  });
  inject('services/media.service.js', {
    decryptMedia: async () => null,
  });

  const controller = load('controllers/message.controller.js');
  return { controller, state, calls };
}

describe('Mensajes del chat en vivo: guards de sesion (409) e historial permanente', () => {
  test('7) con otra cuenta activa, toda operacion sobre una conversacion de la sesion anterior devuelve 409 sin enviar ni escribir', async () => {
    const { controller, calls } = setupMessages(); // conv 10 -> sesion 11; live -> 22

    const operations = [
      ['list', 'messages.listByConversation', (c, res, contract) => controller.list({ query: { conversation_id: '10' } }, res, contract)],
      ['list (since_id)', 'messages.listSince', (c, res, contract) => controller.list({ query: { conversation_id: '10', since_id: '4' } }, res, contract)],
      ['send', 'evolution.sendTextMessage', (c, res, contract) => controller.send({ body: { conversation_id: 10, text: 'Hola' } }, res, contract)],
      ['statuses', 'messages.listStatuses', (c, res, contract) => controller.statuses({ query: { conversation_id: '10' } }, res, contract)],
      ['clearConversation', 'messages.deleteByConversation', (c, res, contract) => controller.clearConversation({ query: { conversation_id: '10' } }, res, contract)],
      ['suggestions', 'ai.chat', (c, res, contract) => controller.suggestions({ query: { conversation_id: '10' } }, res, contract)],
      ['summary', 'ai.chat', (c, res, contract) => controller.summary({ query: { conversation_id: '10' } }, res, contract)],
      ['remove', 'evolution.revokeMessage', (c, res, contract) => controller.remove({ params: { id: '5' } }, res, contract)],
      ['sendMedia', 'evolution.sendMediaMessage', (c, res, contract) => controller.sendMedia({ body: { conversation_id: 10, kind: 'image', data: 'aGVsbG8=' } }, res, contract)],
    ];
    const allowedCalls = new Set(['conversation.findById', 'messages.findById', 'session.getLiveSession']);

    for (const [label, forbidden, invoke] of operations) {
      calls.length = 0;
      const res = mockRes();
      let captured = null;
      await invoke(controller, res, (err) => {
        captured = err;
      });
      if (captured) {
        assert.equal(captured.status, 409, `${label}: debe responder 409`);
        assert.match(captured.message, /sesion de WhatsApp cerrada/i, `${label}: mensaje`);
      } else {
        // sendMedia/sendContact/sendPoll/sendEvent responden directo con err.status.
        assert.equal(res.statusCode, 409, `${label}: debe responder 409`);
        assert.match(res.body.error, /sesion de WhatsApp cerrada/i, `${label}: mensaje`);
      }
      const names = calls.map((c) => c.name);
      assert.equal(names.includes(forbidden), false, `${label}: no debe ejecutar ${forbidden}`);
      for (const name of names) {
        assert.ok(allowedCalls.has(name), `${label}: no deberia ejecutar ${name}`);
      }
      assert.equal(names.includes('messages.create'), false, `${label}: no debe registrar mensajes`);
      assert.equal(names.includes('queue.cancelPendingByCustomer'), false, `${label}: no debe tocar la cola`);
    }
  });

  test('2) sin sesion viva (desconectado) ninguna conversacion es accesible aunque tenga session_id', async () => {
    const { controller, calls, state } = setupMessages();
    state.liveSession = null; // desconectado
    const allowedCalls = new Set(['conversation.findById', 'messages.findById', 'session.getLiveSession']);

    const operations = [
      ['list', (res, contract) => controller.list({ query: { conversation_id: '20' } }, res, contract)],
      ['send', (res, contract) => controller.send({ body: { conversation_id: 20, text: 'Hola' } }, res, contract)],
      ['statuses', (res, contract) => controller.statuses({ query: { conversation_id: '20' } }, res, contract)],
      ['clearConversation', (res, contract) => controller.clearConversation({ query: { conversation_id: '20' } }, res, contract)],
      ['suggestions', (res, contract) => controller.suggestions({ query: { conversation_id: '20' } }, res, contract)],
      ['summary', (res, contract) => controller.summary({ query: { conversation_id: '20' } }, res, contract)],
      ['remove', (res, contract) => controller.remove({ params: { id: '6' } }, res, contract)],
      ['sendMedia', (res, contract) => controller.sendMedia({ body: { conversation_id: 20, kind: 'image', data: 'aGVsbG8=' } }, res, contract)],
    ];

    for (const [label, invoke] of operations) {
      calls.length = 0;
      const res = mockRes();
      let captured = null;
      await invoke(res, (err) => {
        captured = err;
      });
      if (captured) {
        assert.equal(captured.status, 409, `${label}: 409 sin sesion`);
      } else {
        assert.equal(res.statusCode, 409, `${label}: 409 sin sesion`);
        assert.match(res.body.error, /sesion de WhatsApp cerrada/i);
      }
      const names = calls.map((c) => c.name);
      for (const name of names) {
        assert.ok(allowedCalls.has(name), `${label}: sin sesion no deberia ejecutar ${name}`);
      }
    }
  });

  test('con la sesion viva, las operaciones del chat funcionan normalmente', async () => {
    const { controller, calls } = setupMessages(); // conv 20 -> sesion 22 == live 22

    // listar mensajes
    let res = mockRes();
    await controller.list({ query: { conversation_id: '20' } }, res, (err) => {
      throw err;
    });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, [{ id: 2, content: 'live' }]);

    // enviar
    res = mockRes();
    await controller.send({ body: { conversation_id: 20, text: 'Hola desde el panel' } }, res, (err) => {
      throw err;
    });
    assert.equal(res.statusCode, 201);
    assert.equal(res.body.id, 99);
    assert.equal(calls.some((c) => c.name === 'evolution.sendTextMessage'), true);
    assert.equal(calls.some((c) => c.name === 'messages.create'), true);

    // estados de los ticks
    res = mockRes();
    await controller.statuses({ query: { conversation_id: '20' } }, res, (err) => {
      throw err;
    });
    assert.deepEqual(res.body, [{ id: 2, status: 'READ' }]);

    // vaciar chat local
    res = mockRes();
    await controller.clearConversation({ query: { conversation_id: '20' } }, res, (err) => {
      throw err;
    });
    assert.deepEqual(res.body, { deleted: 3 });

    // sugerencia y resumen IA
    res = mockRes();
    await controller.suggestions({ query: { conversation_id: '20' } }, res, (err) => {
      throw err;
    });
    assert.equal(res.body.suggestion, 'Respuesta sugerida');
    res = mockRes();
    await controller.summary({ query: { conversation_id: '20' } }, res, (err) => {
      throw err;
    });
    assert.equal(res.body.summary, 'Respuesta sugerida');

    // borrar mensaje (revoca en WhatsApp y borra del panel)
    res = mockRes();
    await controller.remove({ params: { id: '6' } }, res, (err) => {
      throw err;
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.ok, true);
    assert.equal(calls.some((c) => c.name === 'evolution.revokeMessage'), true);
  });

  test('el historial permanente (sin conversation_id) y getById siguen disponibles sin sesion viva', async () => {
    const { controller, calls, state } = setupMessages();
    state.liveSession = null;

    let res = mockRes();
    await controller.list({ query: { limit: '10', offset: '0' } }, res, (err) => {
      throw err;
    });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, [{ id: 1, content: 'hist' }]);

    res = mockRes();
    await controller.getById({ params: { id: '5' } }, res, (err) => {
      throw err;
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.id, 5);

    assert.equal(calls.some((c) => c.name === 'messages.list'), true);
    assert.equal(calls.some((c) => c.name === 'session.getLiveSession'), false, 'el historial no depende de la sesion viva');
  });
});

// ===========================================================================
// 4) Frontend: Chat en Vivo como WhatsApp Web + contrato con pro.js
// ===========================================================================
describe('Frontend: Chat en Vivo se limpia al desconectar y se recarga al conectar', () => {
  const app = readSource('public/js/app.js');
  const html = readSource('public/index.html');
  const css = readSource('public/css/style.css');
  const pro = readSource('public/js/pro.js');

  test('index.html y css: estado y cuenta visibles en Estado y en la barra del chat', () => {
    assert.match(html, /id="status-whatsapp"/);
    assert.match(html, /id="wa-phone-note"/);
    assert.match(html, /id="chat-conn"/);
    assert.match(html, /<span class="chat-account" id="chat-account"/);
    const toolbarStart = html.indexOf('id="chat-search"');
    assert.ok(toolbarStart !== -1);
    const toolbar = html.slice(toolbarStart, toolbarStart + 700);
    assert.match(toolbar, /id="chat-account"/);
    assert.match(toolbar, /id="chat-conn"/);
    assert.match(css, /\.chat-account\s*\{/);
    assert.match(css, /\.views \.chat-account/);
  });

  test('updateWhatsappBadge acepta objeto o cadena, conserva CONECTADO para pro.js y muestra la cuenta', () => {
    const body = functionBody(app, 'updateWhatsappBadge');
    assert.match(body, /typeof rawStatusOrObj === 'object'/);
    assert.match(body, /CONNECTED: 'CONECTADO'/);
    assert.match(body, /el\.textContent = labels\[rawStatus\]/);
    assert.match(body, /status-whatsapp/);
    assert.match(body, /waAccount = info\.account/);
    assert.match(body, /wa-phone-note/);
    assert.match(body, /Sesión activa/);
    assert.match(body, /whatsappAccountLabel/);
    assert.match(body, /waConnected = isConnected/);
    assert.match(body, /info\.session_active !== false/);
    assert.match(body, /info\.session_id/);
    // Transicion a conectado: recarga de chats; desconexion o cambio de sesion: limpieza.
    assert.match(body, /onWhatsappConnected\(\)/);
    assert.match(body, /resetChatForDisconnected\(\)/);
    assert.match(body, /nextSessionId !== previousSessionId/);
    // Un corte de red/health (preserveChat) no borra el chat.
    assert.match(body, /!info\.preserveChat/);

    // pro.js sigue dependiendo de la etiqueta exacta 'CONECTADO'.
    assert.match(pro, /\(badge \? badge\.textContent : ''\) === 'CONECTADO'/);
    assert.match(pro, /getElementById\('status-whatsapp'\)|\$\('status-whatsapp'\)/);
  });

  test('fetchHealth sincroniza estado, sesion y cuenta, y no borra el chat por un corte de red', () => {
    const body = functionBody(app, 'fetchHealth');
    assert.match(body, /status: data\.whatsapp/);
    assert.match(body, /connected: data\.whatsapp === 'CONNECTED' && data\.whatsapp_session_active !== false/);
    assert.match(body, /session_active: data\.whatsapp_session_active/);
    assert.match(body, /session_id: data\.whatsapp_session_id \|\| null/);
    assert.match(body, /account: data\.whatsapp_account \|\| null/);
    assert.match(body, /updateWhatsappBadge\(\{ status: 'ERROR', preserveChat: true \}\)/);
    assert.doesNotMatch(body, /updateWhatsappBadge\(data\.whatsapp\)/, 'ya no envia el string crudo');
  });

  test('resetChatForDisconnected limpia todo el estado y DOM del chat sin tocar CRM, clientes ni historial', () => {
    const body = functionBody(app, 'resetChatForDisconnected');
    const expected = [
      /stopWaPolling\(\)/,
      /chatState\.conversations = \[\]/,
      /chatState\.conversationId = null/,
      /chatState\.sinceId = 0/,
      /chatState\.unread = \{\}/,
      /chatState\.lastSeenAt = \{\}/,
      /chatState\.modeOverrides = \{\}/,
      /chatState\.sending = false/,
      /chatState\.filter = ''/,
      /chatState\.listRequestId \+= 1/,
      /getElementById\('chat-search'\)/,
      /getElementById\('chat-list'\)/,
      /Escanea el código QR/,
      /getElementById\('chat-messages'\)/,
      /Conecta WhatsApp para ver tus chats activos\./,
      /getElementById\('chat-header'\)/,
      /Sin sesión de WhatsApp/,
      /getElementById\('chat-sub'\)/,
      /getElementById\('chat-ai'\)/,
      /ai\.hidden = true/,
      /getElementById\('chat-context-body'\)/,
      /getElementById\('chat-crm-card'\)/,
      /crmCustomerId = null/,
      /getElementById\('chat-stage'\)/,
      /stage\.value = 'NUEVO'/,
      /getElementById\('chat-mode'\)/,
      /mode\.value = 'AUTO'/,
      /updateUnreadBadge\(\)/,
      /setChatComposerEnabled\(false\)/,
      /setWaMessage\(/,
    ];
    for (const pattern of expected) assert.match(body, pattern);
    // No borra CRM/clientes/historial: no toca la cache del embudo, ni
    // localStorage, ni llama a la API, ni borra clientes/conversaciones.
    assert.doesNotMatch(body, /funnelCache|localStorage|apiFetch|\/api\//);
    assert.doesNotMatch(app, /\/conectado\/i/, 'sin la regex antigua que confundia DESCONECTADO con conectado');
  });

  test('disconnectWhatsapp limpia siempre en finally (aunque falle el proveedor) y vuelve al estado QR/desconectado', () => {
    const body = functionBody(app, 'disconnectWhatsapp');
    assert.match(body, /apiFetch\('\/api\/instance\/logout', \{ method: 'POST' \}\)/);
    assert.match(body, /result\.errors/);
    const finallyIdx = body.indexOf('finally {');
    assert.ok(finallyIdx > 0, 'debe tener bloque finally');
    const afterFinally = body.slice(finallyIdx);
    assert.match(afterFinally, /stopWaPolling\(\)/);
    assert.match(afterFinally, /waConnected = false/);
    assert.match(afterFinally, /waEverConnected = false/);
    assert.match(afterFinally, /waSessionId = null/);
    assert.match(afterFinally, /waAccount = null/);
    assert.match(afterFinally, /resetChatForDisconnected\(\)/);
    assert.match(afterFinally, /setWaMessage\(/);
    assert.match(afterFinally, /fetchHealth\(\)/);
    // La limpieza no ocurre antes del finally: depende del resultado del backend.
    assert.doesNotMatch(body.slice(0, finallyIdx), /resetChatForDisconnected\(\)/);
    assert.match(body, /setWaMessage\(/);
  });

  test('onWhatsappConnected habilita el compositor y recarga chats y respuestas rapidas de la cuenta', () => {
    const body = functionBody(app, 'onWhatsappConnected');
    assert.match(body, /setChatComposerEnabled\(true\)/);
    assert.match(body, /setWaMessage\('WhatsApp conectado'\)/);
    assert.match(body, /loadChatList\(\)/);
    assert.match(body, /loadQuickReplies\(\)/);
    assert.match(body, /classList\.contains\('hidden'\)/);
  });

  test('polling, pestaña y acciones del chat quedan condicionados a waConnected; connect/QR y polling actualizan el estado', () => {
    for (const fn of ['loadChatList', 'refreshChatMessages', 'refreshChatStatuses', 'openChat', 'sendPanelMessage']) {
      const body = functionBody(app, fn);
      assert.match(body, /!waConnected/, `${fn} debe tener guarda !waConnected`);
    }
    const load = functionBody(app, 'loadChatList');
    assert.match(load, /chatState\.listRequestId \+= 1/);
    assert.match(load, /requestId !== chatState\.listRequestId \|\| !waConnected/);
    assert.match(load, /if \(!waConnected\) return;/);

    const connect = functionBody(app, 'connectWhatsapp');
    assert.match(connect, /updateWhatsappBadge\('CONNECTING'\)/);
    assert.match(connect, /updateWhatsappBadge\(data\)/);
    assert.match(connect, /preserveChat: true/);

    const polling = functionBody(app, 'startWaPolling');
    assert.match(polling, /updateWhatsappBadge\(data\)/);
    assert.match(polling, /stopWaPolling\(\)/);

    assert.match(app, /if \(btn\.dataset\.tab === 'tab-chat' && waConnected\)/);
    const intervalMatch = /setInterval\(\(\) => \{\r?\n\s*const tab = document\.getElementById\('tab-chat'\);/.exec(app);
    assert.notEqual(intervalMatch, null, 'no se encontro el intervalo del chat');
    const intervalStart = intervalMatch.index;
    const intervalBody = app.slice(intervalStart, intervalStart + 900);
    assert.match(intervalBody, /updateChatConnUi\(\)/);
    assert.match(intervalBody, /if \(!waConnected\) return;/);
    assert.match(intervalBody, /chatState\.tick \+= 1/);
    assert.match(intervalBody, /loadChatList\(\)/);
    assert.match(intervalBody, /refreshChatMessages\(\)/);
    assert.match(intervalBody, /refreshChatStatuses\(\)/);

    // updateChatConnUi centraliza la barra del chat y la cuenta (sin regex fragil).
    const connUi = functionBody(app, 'updateChatConnUi');
    assert.match(connUi, /if \(waConnected\)/);
    assert.match(connUi, /'● CONECTADO'/);
    assert.match(connUi, /'● DESCONECTADO'/);
    assert.match(connUi, /'● CONECTANDO'/);
    assert.match(connUi, /chat-account/);
  });
});

// ===========================================================================
// 5) Estaticos del backend: health, QR/status, logout, webhook, intake y BD
// ===========================================================================
describe('Backend: health, QR, logout, webhook, worker y migracion alineados con la sesion', () => {
  test('health, instance controller, webhook e intake sincronizan la sesion activa', () => {
    const health = readSource('backend/src/routes/dashboard.routes.js');
    assert.match(health, /whatsapp_session_active: Boolean\(synced && synced\.session_id\)/);
    assert.match(health, /whatsapp_session_id: \(synced && synced\.session_id\) \|\| null/);
    assert.match(health, /whatsapp_account: \(synced && synced\.account\) \|\| null/);
    assert.match(health, /whatsappSessionService\.syncConnection\(evolutionStatus\)/);

    const instance = readSource('backend/src/controllers/instance.controller.js');
    assert.match(instance, /whatsappSessionService\.syncConnection\(status\)/);
    assert.match(instance, /whatsappSessionService\.syncConnection\(\{ \.\.\.data, status: 'CONNECTED' \}\)/);
    assert.match(instance, /whatsappSessionService\.syncConnection\(\{ \.\.\.data, status: 'DISCONNECTED' \}\)/);
    assert.match(instance, /whatsappSessionService\.disconnect\(\)/);

    const webhook = readSource('backend/src/controllers/webhook.controller.js');
    const start = webhook.indexOf("event === 'connection.update'");
    const end = webhook.indexOf("event === 'qrcode.updated'");
    assert.ok(start !== -1 && end > start);
    const connEvent = webhook.slice(start, end);
    assert.match(connEvent, /clearConnectionCache\(\)/);
    assert.match(connEvent, /whatsappSessionService\.syncConnection\(/);
    assert.match(connEvent, /ownerJid: parsed\.ownerJid \|\| parsed\.wuid/);

    const intake = readSource('backend/src/services/messageIntake.service.js');
    const resolveIdx = intake.indexOf('whatsappSessionService.resolveSessionForIntake()');
    const skipIdx = intake.indexOf("reason: 'no_active_session'");
    const customerIdx = intake.indexOf('customerModel.findOrCreateByPhone(');
    assert.ok(resolveIdx !== -1 && skipIdx > resolveIdx && customerIdx > skipIdx, 'el intake exige sesion antes de crear cliente');
    assert.match(intake, /findOrCreateOpenByCustomer\(customer\.id, session\.id\)/);
  });

  test('worker, asistente y Evolution cierran la sesion real (logout + delete de instancia)', () => {
    const worker = readSource('backend/src/workers/message.worker.js');
    const workerStart = worker.indexOf('const connection = await evolutionService.checkConnection()');
    const workerEnd = worker.indexOf('// 6. Limites');
    assert.ok(workerStart !== -1 && workerEnd > workerStart);
    const workerConn = worker.slice(workerStart, workerEnd);
    assert.match(workerConn, /ensureActiveSession\(\{\}\)/);
    assert.match(workerConn, /if \(!session \|\| !session\.id\)/);
    assert.match(workerConn, /return 'skipped'/);
    assert.match(worker, /findOrCreateOpenByCustomer\(item\.customer_id, session\.id\)/);

    const assistant = readSource('backend/src/controllers/assistantChat.controller.js');
    assert.match(assistant, /ensureActiveSession\(\{\}\)/);
    assert.match(assistant, /if \(!session \|\| !session\.id\)/);
    assert.match(assistant, /findOrCreateOpenByCustomer\(customer\.id, session\.id\)/);

    const evo = readSource('backend/src/services/evolution.service.js');
    assert.match(evo, /async function logoutInstance\(\)/);
    assert.match(evo, /async function deleteInstance\(\)/);
    assert.match(evo, /async function getAccountInfo\(\)/);
    assert.match(evo, /client\(baseURL\)\.delete\(`\/instance\/logout\/\$\{encodeURIComponent\(instanceName\(\)\)\}`\)/);
    assert.match(evo, /client\(baseURL\)\.delete\(`\/instance\/delete\/\$\{encodeURIComponent\(instanceName\(\)\)\}`\)/);
    assert.match(evo, /'\/instance\/fetchInstances'/);
    // checkConnection consulta solo connectionState (getAccountInfo es best-effort y no se llama ahi).
    const checkBody = functionBody(evo, 'checkConnection');
    assert.doesNotMatch(checkBody, /getAccountInfo|fetchInstances/);
  });

  test('el servicio de sesion nunca auto-crea en getLiveSession y el disconnect es completo', () => {
    const svc = readSource('backend/src/services/whatsappSession.service.js');
    const live = functionBody(svc, 'getLiveSession');
    assert.doesNotMatch(live, /ensureActiveSession|createActive/, 'getLiveSession no debe crear sesiones');
    assert.match(live, /whatsappSessionModel\.findActive\(\)/);
    assert.match(live, /evolutionService\.checkConnection\(\)/);
    assert.match(live, /whatsappSessionModel\.deactivateActive\(\)/);

    const intake = functionBody(svc, 'resolveSessionForIntake');
    assert.match(intake, /checkConnection\(\{ fresh: true \}\)/);
    assert.match(intake, /ensureActiveSession\(\{\}\)/);

    const disconnectFn = functionBody(svc, 'disconnect');
    assert.match(disconnectFn, /logoutInstance\(\)/);
    assert.match(disconnectFn, /deleteInstance\(\)/);
    assert.match(disconnectFn, /deactivateActive\(\)/);
    assert.match(disconnectFn, /clearConnectionCache\(\)/);
    assert.match(disconnectFn, /SESSION_CLOSE_FAILED/);
    assert.match(disconnectFn, /PROVIDER_DISCONNECT_FAILED/);
    assert.match(disconnectFn, /finally \{/);

    const controller = readSource('backend/src/controllers/message.controller.js');
    const guard = functionBody(controller, 'assertConversationInLiveSession');
    assert.match(guard, /getLiveSession\(\)/);
    assert.match(guard, /Number\(conversation\.session_id\) !== Number\(session\.id\)/);
    assert.match(guard, /err\.status = 409/);
  });

  test('migracion y esquema: whatsapp_sessions, session_id y pinned son aditivos e idempotentes', () => {
    const migration = readSource('database/whatsapp-session.sql');
    const schema = readSource('database/schema.sql');
    for (const src of [migration, schema]) {
      assert.match(src, /CREATE TABLE IF NOT EXISTS whatsapp_sessions/);
      assert.match(src, /uq_whatsapp_sessions_active/);
      assert.match(src, /WHERE status = 'CONNECTED'/);
      assert.match(src, /ADD COLUMN IF NOT EXISTS session_id INTEGER REFERENCES whatsapp_sessions\(id\) ON DELETE SET NULL/);
    }
    assert.match(migration, /ADD COLUMN IF NOT EXISTS pinned BOOLEAN NOT NULL DEFAULT FALSE/);
    assert.doesNotMatch(migration, /DROP TABLE|DELETE FROM|TRUNCATE/i, 'la migracion no borra datos');
  });
});
