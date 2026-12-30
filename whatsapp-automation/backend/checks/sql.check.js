// Verifica, sin base de datos, que TODAS las consultas SQL de los modelos son
// coherentes con PostgreSQL: placeholders $1..$n contiguos y con el mismo
// numero de parametros, sin restos de sintaxis MySQL, INSERT con columnas y
// valores parejos. Ademas prueba la configuracion de conexion a Supabase.
//
// Ejecutar:  npm run check

const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { fakePg, setEnv, load } = require('./_harness');

const SUPABASE_URL =
  'postgresql://postgres.abcdefgh:p%40ss@aws-0-us-east-1.pooler.supabase.com:6543/postgres?sslmode=require&pgbouncer=true';

// ------------------------------------------------------------------ linter SQL
function splitTopLevel(str) {
  const parts = [];
  let depth = 0;
  let current = '';
  for (const ch of str) {
    if (ch === '(') depth += 1;
    if (ch === ')') depth -= 1;
    if (ch === ',' && depth === 0) {
      parts.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function lintSql(text, params, label) {
  const where = `${label}\n  SQL: ${text.replace(/\s+/g, ' ').trim()}\n  params: ${JSON.stringify(params)}`;

  // 1) placeholders contiguos y == numero de parametros
  const used = [...new Set([...text.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])))].sort((a, b) => a - b);
  const max = used.length ? used[used.length - 1] : 0;
  assert.deepEqual(used, Array.from({ length: max }, (_, i) => i + 1), `placeholders no contiguos\n  ${where}`);
  assert.equal((params || []).length, max, `cantidad de parametros distinta a la de placeholders\n  ${where}`);

  // 2) nada de sintaxis MySQL
  assert.ok(!text.includes('?'), `usa "?" (MySQL) en vez de $n\n  ${where}`);
  assert.ok(!text.includes('`'), `usa backticks (MySQL)\n  ${where}`);
  assert.ok(
    !/ON DUPLICATE KEY|INSERT IGNORE|AUTO_INCREMENT|INTERVAL\s+\S+\s+MINUTE|VALUES\(\s*`?value/i.test(text),
    `sintaxis exclusiva de MySQL\n  ${where}`
  );

  // 3) INSERT: mismo numero de columnas y valores
  const ins = text.match(/INSERT\s+INTO\s+\w+\s*\(([^)]*)\)\s*VALUES\s*\((.*?)\)\s*(?:ON CONFLICT|RETURNING|$)/is);
  if (ins) {
    const cols = splitTopLevel(ins[1]);
    const vals = splitTopLevel(ins[2]);
    assert.equal(cols.length, vals.length, `INSERT con distinto numero de columnas y valores\n  ${where}`);
  }
}

function lintAllCalls(label) {
  assert.ok(fakePg.calls.length > 0, `${label}: no ejecuto ninguna consulta`);
  fakePg.calls.forEach((c, i) => lintSql(c.text, c.params, `${label} (consulta ${i + 1})`));
}

// ----------------------------------------------------------- casos por modelo
const NOW = new Date('2026-09-19T15:00:00Z');

const CASES = {
  'models/customer.model.js': {
    findByPhone: [['51999000111']],
    findById: [[1]],
    create: [[{ phone: '51999000111', name: 'Ana', email: 'a@a.com' }]],
    findOrCreateByPhone: [['51999000111', 'Ana']],
    setName: [[1, 'Ana']],
    updateClassification: [[1, { interestType: 'PRODUCTO', interestLevel: 'ALTO' }]],
    touchLastMessage: [[1]],
    touchLastMessageAt: [[1, NOW]],
    findByRemoteJid: [['123@lid']],
    updateContactProfile: [
      [1, { name: 'Ana', avatarUrl: 'https://x/p.jpg', remoteJid: '123@lid', fillName: true }],
      [1, {}],
    ],
    advanceFunnelStage: [[1, 'NEGOCIANDO'], [1, 'CERRADO']],
    list: [[{ limit: 10, offset: 0 }], [undefined]],
    count: [[{}], [{ search: 'Ana', status: 'ACTIVE', interestType: 'PRODUCTO' }], [{ search: 'Ana 519 999', status: 'BLOCKED' }]],
    search: [['Ana'], ['51999000111', 5]],
    listByIds: [[[1, 2]]],
    update: [[1, { name: 'Ana', status: 'BLOCKED', interest_type: 'SERVICIO', evil: 'x' }], [1, {}]],
    remove: [[1]],
    ensureAiProfile: [[]],
    updateAiProfile: [[1, 'Perfil de prueba']],
    getAiProfile: [[1]],
  },
  'models/whatsappSession.model.js': {
    findActive: [[]],
    findById: [[1]],
    createActive: [
      [{ instanceName: 'wa', accountKey: 'phone:51999000111', ownerJid: '51999000111@s.whatsapp.net', phone: '51999000111', profileName: 'Ana' }],
      [],
    ],
    updateMetadata: [[1, { accountKey: null, ownerJid: null, phone: '51999000111', profileName: 'Ana' }], [1, {}]],
    deactivateActive: [[]],
    claimSync: [[1], [1, 60]],
    saveSyncProgress: [
      [1, { status: 'RUNNING', cursor: { v: 1, phase: 'initial' }, totalChats: 10, doneChats: 2 }],
      [1, {}],
    ],
    releaseSync: [
      [1, { status: 'DONE', cursor: { v: 1 }, totalChats: 10, doneChats: 10, initial: true }],
      [1, {}],
    ],
  },
  'models/conversation.model.js': {
    findById: [[1]],
    findOpenByCustomer: [[1], [1, 7]],
    create: [[1], [1, 7]],
    findOrCreateOpenByCustomer: [[1], [1, 7]],
    touchLastMessage: [[1]],
    touchLastMessageAt: [[1, NOW]],
    updateStatus: [[1, 'CLOSED'], [1, 'HUMAN', { assignedTo: 3 }], [1, 'OPEN', { assignedTo: null }]],
    list: [[{ status: 'OPEN', limit: 5, offset: 0 }], [{ limit: 5, offset: 0 }]],
    listForChat: [
      [{ limit: 5, offset: 0, sessionId: 7 }],
      [{ sessionId: 7 }],
      [{ limit: 5, offset: 0, sessionId: 7, search: 'Ana' }],
      [{ limit: 5, offset: 0, sessionId: 7, search: '519 999' }],
    ],
  },
  'models/message.model.js': {
    findById: [[1]],
    getMediaData: [[1]],
    cacheMediaData: [[1, Buffer.from('x'), 'image/jpeg']],
    findByExternalId: [['ABC']],
    create: [
      [{ conversationId: 1, customerId: 1, direction: 'INBOUND', content: 'hola', externalMessageId: 'X' }],
      [{
        conversationId: 1,
        customerId: 1,
        direction: 'OUTBOUND',
        content: 'hola',
        externalMessageId: 'Y',
        createdAt: NOW,
        sentAt: NOW,
      }],
    ],
    updateStatus: [[1, 'SENT'], [1, 'READ']],
    updateStatusByExternalId: [['X', 'DELIVERED'], ['X', 'SENT']],
    deleteByConversation: [[1]],
    listStatuses: [[1, { limit: 50 }], [1]],
    remove: [[1]],
    listByConversation: [[1, { limit: 10, offset: 0 }]],
    listBefore: [[1, { limit: 10, beforeTs: NOW, beforeId: 5 }], [1, { limit: 10 }]],
    listSince: [[1, 5, { limit: 10 }]],
    listRecentByConversation: [[1, 20]],
    countByConversation: [[1]],
    list: [[{ limit: 10, offset: 0 }]],
  },
  'models/messageQueue.model.js': {
    findById: [[1]],
    enqueue: [[{ customerId: 1, phone: '519', message: 'hola' }], [{ customerId: 1, phone: '519', message: 'hola', scheduledAt: NOW }]],
    findNextBatch: [[3]],
    markProcessing: [[1]],
    markSent: [[1]],
    markFailed: [[1, 'boom']],
    incrementAttempt: [[1, 'boom']],
    cancelPendingByCustomer: [[1]],
    cancelPendingAiRepliesByCustomer: [[1]],
    markCancelled: [[1, 'IA en pausa para este cliente'], [1]],
    requeueStale: [[5]],
    pauseAllPending: [[]],
    resumeAllPaused: [[]],
    cancelAllOpen: [[]],
    list: [[{ status: 'PENDING', limit: 5, offset: 0 }], [{ limit: 5, offset: 0 }]],
  },
  'models/scheduledMessage.model.js': {
    findById: [[1]],
    create: [[{ customerId: 1, phone: '519', message: 'hola', scheduledAt: NOW }]],
    findDue: [[20]],
    markQueued: [[1]],
    markSent: [[1]],
    markFailed: [[1, 'boom']],
    cancel: [[1]],
    update: [[1, { message: 'nuevo', scheduledAt: NOW }], [1, {}]],
    list: [[{ status: 'SCHEDULED', limit: 5, offset: 0 }], [{ limit: 5, offset: 0 }]],
  },
  'models/communicationPreference.model.js': {
    findByCustomer: [[1]],
    ensureForCustomer: [[1]],
    optIn: [[1]],
    optOut: [[1]],
  },
  'models/automationLog.model.js': {
    record: [[{ eventType: 'x', level: 'INFO', message: 'm' }], [{ eventType: 'x', message: 'm', metadata: { a: 1 } }]],
    list: [[{ limit: 10, offset: 0 }], [{ level: 'ERROR', eventType: 'x', limit: 10, offset: 5 }], [{ level: 'WARN' }]],
    countRecentErrors: [['queue_send_error', 10]],
  },
  'models/systemSetting.model.js': {
    get: [['automation_status']],
    set: [['pause_queue', 'true']],
    getAll: [[]],
  },
  'models/user.model.js': {
    findByEmail: [['a@a.com']],
    findById: [[1]],
    create: [[{ name: 'Admin', email: 'a@a.com', passwordHash: 'h', role: 'ADMIN' }]],
    list: [[]],
  },
  'models/rateCounter.model.js': {
    increment: [['rl:minute:2026-09-19T15:00', 120]],
    acquire: [['rl:concurrent_sends', 60]],
    acquireLimited: [['rl:concurrent_sends', 2, 60]],
    release: [['rl:concurrent_sends']],
    decrement: [['rl:minute:2026-09-19T15:00']],
    purgeExpired: [[]],
  },
  'models/workerLock.model.js': {
    acquire: [['message_worker_tick', 60]],
    release: [['message_worker_tick']],
  },
  'models/campaign.model.js': {
    list: [[50], []],
    getById: [[1]],
    progress: [[1]],
    progressFor: [[[1, 2]]],
    create: [[{ name: 'Promo', message: 'Hola', audience: { mode: 'ALL' }, total: 2 }]],
    refreshProgress: [[1]],
    enqueueForCampaign: [[{ customerId: 1, phone: '519', message: 'hola', campaignId: 5 }]],
    enqueueMany: [[5, [{ customerId: 1, phone: '519', message: 'hola' }]]],
    countAudience: [
      [{ mode: 'ALL' }],
      [{ mode: 'FILTER', statuses: ['ACTIVE'], interestTypes: ['PRODUCTO'] }],
      [{ mode: 'LIST', customerIds: [1, 2] }],
    ],
    resolveAudience: [
      [{ mode: 'ALL' }],
      [{ mode: 'FILTER', statuses: ['ACTIVE', 'BLOCKED'], interestTypes: ['SERVICIO'] }, 500],
      [{ mode: 'LIST', customerIds: [1, 2] }],
      [{ mode: 'LIST', customerIds: [] }],
    ],
    remove: [[1]],
    countAll: [[]],
  },
  'models/product.model.js': {
    ensureReady: [[]],
    search: [['arroz'], ['a']],
    list: [[]],
    listPaginated: [
      [{ limit: 10, offset: 0, search: '' }],
      [{ limit: 5, offset: 5, search: 'cable' }],
      [{}],
    ],
    countAll: [[]],
    getById: [[1]],
    create: [[{ name: 'Arroz', price: '5' }]],
    update: [[1, { name: 'Arroz', price: '6' }], [1, {}], [1, { evil: 1 }]],
    remove: [[1]],
    removeAll: [[]],
  },
};

describe('SQL de los modelos (PostgreSQL)', () => {
  beforeEach(() => {
    fakePg.reset();
    setEnv({ DATABASE_URL: SUPABASE_URL, NODE_ENV: 'test' });
  });

  for (const [file, fns] of Object.entries(CASES)) {
    for (const [fnName, argSets] of Object.entries(fns)) {
      argSets.forEach((args, i) => {
        test(`${file} -> ${fnName}() #${i + 1}`, async () => {
          const model = load(file);
          assert.equal(typeof model[fnName], 'function', `${fnName} no existe en ${file}`);
          await model[fnName](...args);
          lintAllCalls(`${file} ${fnName}`);
        });
      });
    }
  }

  test('todas las funciones exportadas por los modelos estan cubiertas', () => {
    // isUsableName es una funcion pura (no ejecuta SQL), por eso no tiene
    // sentido dentro de CASES: se prueba aparte mas abajo.
    const PURE = new Set([
      'models/customer.model.js:isUsableName',
      'models/campaign.model.js:normalize',
      'models/campaign.model.js:normalizeAudience',
    ]);
    for (const [file, fns] of Object.entries(CASES)) {
      const exported = Object.keys(load(file))
        .filter((fn) => !PURE.has(`${file}:${fn}`))
        .sort();
      assert.deepEqual(Object.keys(fns).sort(), exported, `funciones sin caso de prueba en ${file}`);
    }
  });

  test('customer.model.isUsableName descarta nombres vacios o de relleno', () => {
    const model = load('models/customer.model.js');
    assert.equal(model.isUsableName('Ana'), true);
    assert.equal(model.isUsableName('123'), false);
    assert.equal(model.isUsableName('.'), false);
    assert.equal(model.isUsableName(''), false);
  });
});

describe('Comportamiento de los modelos', () => {
  beforeEach(() => {
    fakePg.reset();
    setEnv({ DATABASE_URL: SUPABASE_URL, NODE_ENV: 'test' });
  });

  test('create devuelve la fila de RETURNING (ya no existe insertId)', async () => {
    fakePg.handler = async () => ({ rows: [{ id: 42, phone: '519' }], rowCount: 1 });
    const row = await load('models/customer.model.js').create({ phone: '519' });
    assert.equal(row.id, 42);
    assert.match(fakePg.calls[0].text, /RETURNING \*/);
  });

  test('findById devuelve null cuando no hay fila', async () => {
    fakePg.handler = async () => ({ rows: [], rowCount: 0 });
    assert.equal(await load('models/customer.model.js').findById(99), null);
    assert.equal(await load('models/conversation.model.js').findById(99), null);
  });

  test('findOrCreateByPhone: existente -> no inserta', async () => {
    fakePg.handler = async () => ({ rows: [{ id: 7, phone: '519', name: 'Ana' }], rowCount: 1 });
    const row = await load('models/customer.model.js').findOrCreateByPhone('519', 'Ana');
    assert.equal(row.id, 7);
    assert.equal(fakePg.calls.length, 1);
  });

  test('findOrCreateByPhone: carrera (otro webhook lo creo primero) -> relee sin fallar', async () => {
    const answers = [
      { rows: [], rowCount: 0 }, // SELECT inicial: no existe
      { rows: [], rowCount: 0 }, // INSERT ... ON CONFLICT DO NOTHING: perdio la carrera
      { rows: [{ id: 5, phone: '519' }], rowCount: 1 }, // SELECT final
    ];
    fakePg.handler = async () => answers.shift();
    const row = await load('models/customer.model.js').findOrCreateByPhone('519');
    assert.equal(row.id, 5);
    assert.match(fakePg.calls[1].text, /ON CONFLICT \(phone\) DO NOTHING/);
  });

  test('conversation: cada sesion tiene sus propias conversaciones y sin sesion no lista nada', async () => {
    const conv = load('models/conversation.model.js');
    fakePg.handler = async (text) => {
      if (/SELECT \* FROM conversations/.test(text)) return { rows: [], rowCount: 0 };
      return { rows: [{ id: 55, customer_id: 7, session_id: 12 }], rowCount: 1 };
    };
    const created = await conv.findOrCreateOpenByCustomer(7, 12);
    assert.equal(created.id, 55);
    assert.match(fakePg.calls[0].text, /session_id IS NOT DISTINCT FROM \$2/);
    assert.deepEqual(fakePg.calls[0].params, [7, 12]);
    assert.match(fakePg.calls[1].text, /INSERT INTO conversations \(customer_id, session_id, status\)/);
    assert.deepEqual(fakePg.calls[1].params, [7, 12]);

    fakePg.reset();
    fakePg.handler = async () => ({ rows: [{ id: 1, session_id: 12 }], rowCount: 1 });
    const rows = await conv.listForChat({ limit: 5, offset: 0, sessionId: 12 });
    assert.equal(rows.length, 1);
    assert.match(fakePg.calls[0].text, /WHERE conv\.session_id = \$3/);
    assert.deepEqual(fakePg.calls[0].params, [5, 0, 12]);

    fakePg.reset();
    assert.deepEqual(await conv.listForChat({ limit: 5, offset: 0 }), []);
    assert.deepEqual(await conv.listForChat({}), []);
    assert.equal(fakePg.calls.length, 0, 'sin sesion no debe consultar la base');
  });

  test('whatsappSession.createActive tolera carrera y devuelve la sesion activa existente', async () => {
    const model = load('models/whatsappSession.model.js');
    fakePg.reset();
    fakePg.handler = async (text) => {
      if (/INSERT INTO whatsapp_sessions/.test(text)) return { rows: [], rowCount: 0 };
      return { rows: [{ id: 9, status: 'CONNECTED' }], rowCount: 1 };
    };
    const row = await model.createActive({ instanceName: 'wa', accountKey: 'phone:519' });
    assert.equal(row.id, 9);
    assert.match(fakePg.calls[0].text, /ON CONFLICT DO NOTHING/);
    assert.match(fakePg.calls[1].text, /FROM whatsapp_sessions\s+WHERE status = 'CONNECTED'/);
  });

  test('whatsappSession.deactivateActive informa cuantas sesiones cerro', async () => {
    const model = load('models/whatsappSession.model.js');
    fakePg.handler = async () => ({ rows: [{ id: 1 }], rowCount: 1 });
    assert.equal(await model.deactivateActive(), 1);
    assert.match(fakePg.calls[0].text, /SET status = 'DISCONNECTED', disconnected_at = NOW\(\)/);
    fakePg.handler = async () => ({ rows: [] });
    assert.equal(await model.deactivateActive(), 0);
  });

  test('las listas con fechas anulables usan NULLS LAST (como MySQL)', async () => {
    await load('models/conversation.model.js').list({ limit: 5, offset: 0 });
    await load('models/conversation.model.js').list({ status: 'OPEN', limit: 5, offset: 0 });
    fakePg.calls.forEach((c) => assert.match(c.text, /last_message_at DESC NULLS LAST/));
  });

  test('countRecentErrors devuelve un numero', async () => {
    fakePg.handler = async () => ({ rows: [{ total: 7 }], rowCount: 1 });
    assert.equal(await load('models/automationLog.model.js').countRecentErrors('x', 10), 7);
  });

  test('operaciones masivas de la cola devuelven rowCount', async () => {
    fakePg.handler = async () => ({ rows: [], rowCount: 4 });
    const q = load('models/messageQueue.model.js');
    assert.equal(await q.pauseAllPending(), 4);
    assert.equal(await q.resumeAllPaused(), 4);
    assert.equal(await q.cancelAllOpen(), 4);
    assert.equal(await q.requeueStale(5), 4);
  });

  test('workerLock.acquire: true si toma el candado, false si otro lo tiene', async () => {
    const lock = load('models/workerLock.model.js');
    fakePg.handler = async () => ({ rows: [{ name: 'x' }], rowCount: 1 });
    assert.equal(await lock.acquire('x', 60), true);
    fakePg.handler = async () => ({ rows: [], rowCount: 0 });
    assert.equal(await lock.acquire('x', 60), false);
  });

  test('customer.search ignora textos muy cortos sin consultar la base', async () => {
    const rows = await load('models/customer.model.js').search('.');
    assert.deepEqual(rows, []);
    assert.equal(fakePg.calls.length, 0);
  });

  test('customer.update solo permite columnas de la lista blanca', async () => {
    await load('models/customer.model.js').update(1, { name: 'Ana', password_hash: 'x', 'id; DROP TABLE users': 1 });
    const { text, params } = fakePg.calls[0];
    assert.match(text, /SET name = \$1 WHERE id = \$2/);
    assert.deepEqual(params, ['Ana', 1]);
  });

  test('scheduledMessage.update sin cambios no rompe (COALESCE con NULL)', async () => {
    await load('models/scheduledMessage.model.js').update(1, {});
    assert.deepEqual(fakePg.calls[0].params, [null, null, 1]);
  });

  test('queue.markProcessing solo reclama filas PENDING y devuelve si gano la carrera', async () => {
    const q = load('models/messageQueue.model.js');
    fakePg.handler = async () => ({ rows: [{ id: 7 }], rowCount: 1 });
    assert.equal(await q.markProcessing(7), true);
    assert.match(fakePg.calls[0].text, /WHERE id = \$1 AND status = 'PENDING'/);
    assert.match(fakePg.calls[0].text, /RETURNING id/);
    assert.deepEqual(fakePg.calls[0].params, [7]);

    fakePg.reset();
    setEnv({ DATABASE_URL: SUPABASE_URL, NODE_ENV: 'test' });
    fakePg.handler = async () => ({ rows: [], rowCount: 0 });
    assert.equal(await load('models/messageQueue.model.js').markProcessing(7), false);
  });

  test('updateStatus CLOSED agrega closed_at y asigna agente si se indica', async () => {
    await load('models/conversation.model.js').updateStatus(9, 'CLOSED', { assignedTo: 3 });
    const { text, params } = fakePg.calls[0];
    assert.match(text, /status = \$1, assigned_to = \$2, closed_at = NOW\(\) WHERE id = \$3/);
    assert.deepEqual(params, ['CLOSED', 3, 9]);
  });

  test('updateStatus OPEN limpia closed_at al reabrir', async () => {
    await load('models/conversation.model.js').updateStatus(9, 'OPEN');
    const { text, params } = fakePg.calls[0];
    assert.match(text, /status = \$1, closed_at = NULL WHERE id = \$2/);
    assert.deepEqual(params, ['OPEN', 9]);
  });

  test('queue.cancelPendingAiRepliesByCustomer excluye campanas y programados manuales', async () => {
    fakePg.handler = async () => ({ rows: [], rowCount: 2 });
    const q = load('models/messageQueue.model.js');
    const n = await q.cancelPendingAiRepliesByCustomer(7);
    assert.equal(n, 2);
    const { text, params } = fakePg.calls[0];
    assert.match(text, /SET status = 'CANCELLED'/);
    assert.match(text, /status IN \('PENDING', 'PAUSED'\)/);
    assert.match(text, /campaign_id IS NULL/);
    assert.match(text, /scheduled_message_id IS NULL/);
    assert.deepEqual(params, [7]);
  });

  test('queue.markCancelled marca CANCELLED el item indicado con su motivo', async () => {
    const q = load('models/messageQueue.model.js');
    await q.markCancelled(5, 'IA en pausa');
    const { text, params } = fakePg.calls[0];
    assert.match(text, /SET status = 'CANCELLED'/);
    assert.match(text, /error_message = COALESCE\(\$1, error_message\)/);
    assert.match(text, /WHERE id = \$2/);
    assert.deepEqual(params, ['IA en pausa', 5]);
  });

  test('customer.list filtra y pagina en SQL escapando comodines de LIKE', async () => {
    fakePg.handler = async () => ({ rows: [], rowCount: 0 });
    await load('models/customer.model.js').list({
      limit: 50,
      offset: 100,
      search: 'Ana 519%',
      status: 'ACTIVE',
      interestType: 'PRODUCTO',
    });
    const { text, params } = fakePg.calls[0];
    assert.match(text, /status = \$1/);
    assert.match(text, /interest_type = \$2/);
    assert.match(text, /name ILIKE \$3 ESCAPE/);
    assert.match(text, /phone ILIKE \$4 ESCAPE/);
    assert.match(text, /LIMIT \$5 OFFSET \$6/);
    assert.deepEqual(params, ['ACTIVE', 'PRODUCTO', '%Ana 519\\%%', '%519%', 50, 100]);
  });

  test('customer.count usa los mismos filtros que list', async () => {
    fakePg.handler = async () => ({ rows: [{ total: 7 }], rowCount: 1 });
    const total = await load('models/customer.model.js').count({ status: 'ACTIVE', search: 'Ana' });
    assert.equal(total, 7);
    const { text, params } = fakePg.calls[0];
    assert.match(text, /COUNT\(\*\)::int AS total FROM customers WHERE status = \$1/);
    assert.match(text, /name ILIKE \$2 ESCAPE/);
    assert.deepEqual(params, ['ACTIVE', '%Ana%']);
  });

  test('campaign.normalizeAudience sanea modos, estados, intereses e ids', () => {
    const model = load('models/campaign.model.js');
    assert.deepEqual(model.normalizeAudience({ mode: 'ALL', statuses: ['BLOCKED'], interestTypes: ['PRODUCTO'] }), {
      mode: 'ALL',
      statuses: ['ACTIVE'],
      interestTypes: [],
    });
    assert.deepEqual(model.normalizeAudience({ mode: 'FILTER', statuses: ['active', 'RARO'], interestTypes: ['producto', 'X'] }), {
      mode: 'FILTER',
      statuses: ['ACTIVE'],
      interestTypes: ['PRODUCTO'],
    });
    assert.deepEqual(model.normalizeAudience({ mode: 'FILTER', statuses: [] }), {
      mode: 'FILTER',
      statuses: ['ACTIVE'],
      interestTypes: [],
    });
    assert.deepEqual(model.normalizeAudience({ mode: 'LIST', customerIds: ['3', 1, 3, 0, -2, 'x', 2.5] }), {
      mode: 'LIST',
      customerIds: [1, 3],
    });
    assert.deepEqual(model.normalizeAudience(undefined), { mode: 'ALL', statuses: ['ACTIVE'], interestTypes: [] });
  });

  test('campaign.countAudience excluye opted_out y usa filtros parametrizados', async () => {
    fakePg.handler = async () => ({ rows: [{ total: 3 }], rowCount: 1 });
    const model = load('models/campaign.model.js');
    const n = await model.countAudience({
      mode: 'FILTER',
      statuses: ['ACTIVE'],
      interestTypes: ['PRODUCTO'],
    });
    assert.equal(n, 3);
    const { text, params } = fakePg.calls[0];
    assert.match(text, /LEFT JOIN communication_preferences cp ON cp\.customer_id = c\.id/);
    assert.match(text, /COALESCE\(cp\.opted_out, FALSE\) = FALSE/);
    assert.match(text, /c\.status = ANY\(\$1::text\[\]\)/);
    assert.match(text, /c\.interest_type = ANY\(\$2::text\[\]\)/);
    assert.deepEqual(params, [['ACTIVE'], ['PRODUCTO']]);
  });

  test('campaign.resolveAudience limita en SQL y tambien excluye opted_out', async () => {
    fakePg.handler = async () => ({ rows: [], rowCount: 0 });
    const model = load('models/campaign.model.js');
    await model.resolveAudience({ mode: 'LIST', customerIds: [4, 2, 4] }, 500);
    const { text, params } = fakePg.calls[0];
    assert.match(text, /COALESCE\(cp\.opted_out, FALSE\) = FALSE/);
    assert.match(text, /c\.id = ANY\(\$1::int\[\]\)/);
    assert.match(text, /ORDER BY c\.id ASC/);
    assert.match(text, /LIMIT \$2/);
    assert.deepEqual(params, [[2, 4], 500]);
  });

  test('campaign.enqueueMany usa UNNEST e idempotencia por campana y cliente', async () => {
    fakePg.handler = async () => ({ rows: [], rowCount: 2 });
    const model = load('models/campaign.model.js');
    const n = await model.enqueueMany(7, [
      { customerId: 1, phone: '519', message: 'Hola Ana' },
      { customerId: 2, phone: '518', message: 'Hola Luis' },
    ]);
    assert.equal(n, 2);
    const { text, params } = fakePg.calls[0];
    assert.match(text, /FROM UNNEST\(\$2::int\[\], \$3::text\[\], \$4::text\[\], \$5::text\[\]\)/);
    assert.match(text, /ON CONFLICT DO NOTHING/);
    assert.equal(params[0], 7);
    assert.deepEqual(params[1], [1, 2]);
    assert.deepEqual(params[4], ['campaign:7:customer:1', 'campaign:7:customer:2']);
    assert.equal(await model.enqueueMany(7, []), 0);
  });

  test('campaign.progressFor agrega varias campanas en una sola consulta', async () => {
    fakePg.handler = async () => ({
      rows: [
        { campaign_id: 1, status: 'SENT', n: 2 },
        { campaign_id: 1, status: 'PENDING', n: 1 },
        { campaign_id: 2, status: 'FAILED', n: 4 },
      ],
      rowCount: 3,
    });
    const model = load('models/campaign.model.js');
    const p = await model.progressFor([1, 2, 3]);
    assert.equal(fakePg.calls.length, 1);
    assert.equal(p[1].total, 3);
    assert.equal(p[1].SENT, 2);
    assert.equal(p[1].PENDING, 1);
    assert.equal(p[2].total, 4);
    assert.equal(p[2].FAILED, 4);
    assert.equal(p[3].total, 0);
  });
});

describe('Conexion a Supabase (config/database.js)', () => {
  beforeEach(() => fakePg.reset());

  test('quita sslmode y pgbouncer del URL y fuerza SSL sin verificar cadena', async () => {
    setEnv({ DATABASE_URL: SUPABASE_URL, DB_SSL: undefined, DB_POOL_MAX: undefined, NODE_ENV: 'test' });
    await load('config/database.js').pool.query('SELECT 1');
    const opts = fakePg.instances[0].options;
    assert.ok(!opts.connectionString.includes('sslmode'));
    assert.ok(!opts.connectionString.includes('pgbouncer'));
    assert.ok(opts.connectionString.includes(':6543/postgres'));
    assert.ok(opts.connectionString.includes('p%40ss'), 'la contrasena codificada debe conservarse');
    assert.deepEqual(opts.ssl, { rejectUnauthorized: false });
    assert.equal(opts.max, 3);
  });

  test('Postgres local -> sin SSL', async () => {
    setEnv({ DATABASE_URL: 'postgresql://postgres:pw@localhost:5432/postgres', DB_SSL: undefined, NODE_ENV: 'test' });
    await load('config/database.js').pool.query('SELECT 1');
    assert.equal(fakePg.instances[0].options.ssl, false);
  });

  test('sin DATABASE_URL falla con un mensaje claro, sin crear el pool', async () => {
    setEnv({ DATABASE_URL: undefined, NODE_ENV: 'test' });
    await assert.rejects(() => load('config/database.js').pool.query('SELECT 1'), /DATABASE_URL/);
    assert.equal(fakePg.instances.length, 0);
  });

  test('el pool se crea una sola vez y se reutiliza', async () => {
    setEnv({ DATABASE_URL: SUPABASE_URL, NODE_ENV: 'test' });
    const { pool } = load('config/database.js');
    await pool.query('SELECT 1');
    await pool.query('SELECT 2');
    assert.equal(fakePg.instances.length, 1);
  });

  test('BIGINT (COUNT) se convierte a numero', () => {
    setEnv({ DATABASE_URL: SUPABASE_URL, NODE_ENV: 'test' });
    load('config/database.js');
    assert.equal(fakePg.typeParsers[20]('12'), 12);
  });

  test('checkConnection: true si responde, false si falla', async () => {
    setEnv({ DATABASE_URL: SUPABASE_URL, NODE_ENV: 'test' });
    const db = load('config/database.js');
    assert.equal(await db.checkConnection(), true);
    fakePg.handler = async () => {
      throw new Error('Tenant or user not found');
    };
    assert.equal(await db.checkConnection(), false);
  });
});

describe('Configuracion (config/env.js)', () => {
  test('en produccion exige JWT_SECRET', () => {
    setEnv({ NODE_ENV: 'production', JWT_SECRET: undefined });
    assert.throws(() => load('config/env.js'), /JWT_SECRET/);
  });

  test('en produccion no hay admin por defecto', () => {
    setEnv({ NODE_ENV: 'production', JWT_SECRET: 'x'.repeat(40), ADMIN_EMAIL: undefined, ADMIN_PASSWORD: undefined });
    const env = load('config/env.js');
    assert.equal(env.ADMIN_EMAIL, '');
    assert.equal(env.ADMIN_PASSWORD, '');
  });

  test('en Vercel siempre es produccion, aunque NODE_ENV diga development', () => {
    setEnv({ VERCEL: '1', VERCEL_ENV: 'production', NODE_ENV: 'development', JWT_SECRET: undefined });
    assert.throws(() => load('config/env.js'), /JWT_SECRET/);
    setEnv({ VERCEL: '1', VERCEL_ENV: 'preview', NODE_ENV: 'development', JWT_SECRET: 'x'.repeat(40) });
    assert.equal(load('config/env.js').NODE_ENV, 'production');
    setEnv({ VERCEL: undefined, VERCEL_ENV: undefined });
  });

  test('`vercel dev` local conserva el modo desarrollo', () => {
    setEnv({ VERCEL: '1', VERCEL_ENV: 'development', NODE_ENV: 'development', JWT_SECRET: undefined });
    assert.equal(load('config/env.js').NODE_ENV, 'development');
    setEnv({ VERCEL: undefined, VERCEL_ENV: undefined });
  });

  test('en desarrollo/test conserva los valores por defecto', () => {
    setEnv({ NODE_ENV: 'test', JWT_SECRET: undefined, ADMIN_EMAIL: undefined, ADMIN_PASSWORD: undefined });
    const env = load('config/env.js');
    assert.equal(env.ADMIN_EMAIL, 'admin@example.com');
    assert.equal(env.CRON_SECRET, '');
  });
});
