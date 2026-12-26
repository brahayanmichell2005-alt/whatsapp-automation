// Verifica las mejoras de seguridad y robustez del panel/backend:
//  - redaccion de tokens en URLs y query string antes de escribir logs;
//  - el 404 no devuelve la query string (posible ?token=) al cliente;
//  - diag-check.js no tiene credenciales ni rutas locales hardcodeadas;
//  - regresiones del panel (401 del login y hora local en la lista del chat).
//
// Ejecutar:  npm run check

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setEnv, load, SRC } = require('./_harness');

const REPO = path.resolve(SRC, '..', '..');
const readSource = (rel) => fs.readFileSync(path.join(REPO, rel), 'utf8');

describe('Redaccion de secretos en logs (utils/logRedact.js)', () => {
  test('redactUrl oculta el token y conserva el resto de la URL', () => {
    const { redactUrl } = load('utils/logRedact.js');
    const url = '/api/messages/5/media?token=eyJhbGciOiJIUzI1NiJ9.carga.firma&v=3&download=1';
    const clean = redactUrl(url);
    assert.ok(!clean.includes('eyJhbGciOiJIUzI1NiJ9'));
    assert.ok(!clean.includes('carga.firma'));
    assert.match(clean, /^\/api\/messages\/5\/media\?token=\[Redacted\]&v=3&download=1$/);
  });

  test('redactUrl cubre otros parametros sensibles, mayusculas, URL-encoded y hash', () => {
    const { redactUrl } = load('utils/logRedact.js');
    assert.equal(
      redactUrl('/x?TOKEN=abc&api_key=def&password=ghi&otro=ok#seccion'),
      '/x?TOKEN=[Redacted]&api_key=[Redacted]&password=[Redacted]&otro=ok#seccion'
    );
    assert.equal(redactUrl('/x?access_token=abc&access%5Ftoken=def'), '/x?access_token=[Redacted]&access%5Ftoken=[Redacted]');
    assert.equal(redactUrl('/x?refresh_token=abc'), '/x?refresh_token=[Redacted]');
    assert.equal(redactUrl('/x?flag'), '/x?flag');
  });

  test('redactUrl deja intactas las URLs sin query o sin parametros sensibles', () => {
    const { redactUrl } = load('utils/logRedact.js');
    assert.equal(redactUrl('/api/dashboard/health'), '/api/dashboard/health');
    assert.equal(redactUrl('/api/products?limit=50&offset=0&search=arroz'), '/api/products?limit=50&offset=0&search=arroz');
    assert.equal(redactUrl(undefined), undefined);
  });

  test('redactQuery y serializeRequest no exponen token ni cabeceras', () => {
    const { redactQuery, serializeRequest } = load('utils/logRedact.js');
    assert.deepEqual(redactQuery({ token: 'secreto', v: '2' }), { token: '[Redacted]', v: '2' });
    assert.equal(redactQuery(null), null);

    const req = {
      id: 'req-1',
      method: 'GET',
      url: '/api/messages/5/media?token=secreto&v=2',
      query: { token: 'secreto', v: '2' },
      remoteAddress: '127.0.0.1',
      remotePort: 5555,
      headers: { authorization: 'Bearer secreto', cookie: 'a=b' },
    };
    const out = serializeRequest(req);
    const json = JSON.stringify(out);
    assert.ok(!json.includes('secreto'), json);
    assert.equal(out.id, 'req-1');
    assert.equal(out.method, 'GET');
    assert.equal(out.url, '/api/messages/5/media?token=[Redacted]&v=2');
    assert.deepEqual(out.query, { token: '[Redacted]', v: '2' });
    assert.equal(out.headers, undefined, 'no se registran cabeceras en el serializador');
  });

  test('app.js usa el serializador seguro y logger.js redacta campos sensibles', () => {
    const appSource = readSource('backend/src/app.js');
    assert.match(appSource, /serializers:\s*\{\s*req:\s*serializeRequest\s*\}/);
    const loggerSource = readSource('backend/src/utils/logger.js');
    assert.match(loggerSource, /redact:\s*\{/);
    assert.match(loggerSource, /'req\.headers\.authorization'/);
    assert.match(loggerSource, /'err\.config\.headers\.authorization'/);
  });

  test('el 404 no devuelve la query string (evita filtrar ?token=)', () => {
    setEnv({ NODE_ENV: 'test' });
    const { notFoundHandler } = load('middleware/errorHandler.js');
    let status;
    let body;
    notFoundHandler(
      { method: 'GET', path: '/api/no-existe', originalUrl: '/api/no-existe?token=JWT-SECRETO' },
      { status: (s) => { status = s; return { json: (b) => { body = b; } }; } }
    );
    assert.equal(status, 404);
    assert.ok(!JSON.stringify(body).includes('JWT-SECRETO'));
    assert.match(body.error, /GET \/api\/no-existe$/);
  });
});

describe('Higiene de secretos en el repositorio', () => {
  test('diag-check.js lee la conexion del entorno y no tiene credenciales ni rutas locales', () => {
    const source = readSource('backend/src/database/diag-check.js');
    assert.match(source, /process\.env\.DATABASE_URL/);
    assert.match(source, /require\('pg'\)/);
    assert.ok(!/pooler\.supabase\.com/i.test(source), 'no debe contener hosts reales');
    assert.ok(!/postgres(ql)?:\/\//i.test(source), 'no debe contener cadenas de conexion con credenciales');
    assert.ok(!/require\(['"][A-Za-z]:[\\/]/.test(source), 'no debe requerir modulos por ruta absoluta local');
    assert.ok(!/:\/\/[^'"\s]+:[^'"\s]+@/.test(source), 'no debe contener usuario:contrasena@host');
  });

  test('ningun archivo de backend/src ni public contiene una URL de Supabase con credenciales', () => {
    const roots = ['backend/src', 'public', 'chrome-extension'];
    const offenders = [];
    const walk = (dir) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) { walk(full); continue; }
        if (!/\.(js|json|html|css|md|sql|txt)$/i.test(ent.name)) continue;
        const txt = fs.readFileSync(full, 'utf8');
        if (/postgres(ql)?:\/\/[^'"\s]+:[^'"\s]+@[^'"\s]+pooler\.supabase\.com/i.test(txt)) {
          offenders.push(path.relative(REPO, full));
        }
      }
    };
    for (const rel of roots) walk(path.join(REPO, rel));
    assert.deepEqual(offenders, []);
  });
});

describe('Regresiones del panel (public/js/app.js)', () => {
  const source = readSource('public/js/app.js');

  test('apiFetch no cierra sesion ni oculta el error cuando el 401 viene del login', () => {
    const start = source.indexOf('async function apiFetch');
    const end = source.indexOf('// Login / logout', start);
    assert.ok(start !== -1 && end > start, 'no se encontro apiFetch');
    const body = source.slice(start, end);
    assert.match(body, /const esLogin = String\(path\)\.split\('\?'\)\[0\] === '\/api\/auth\/login'/);
    assert.match(body, /if \(res\.status === 401 && !esLogin\)/);
    // El logout debe estar despues y condicionado; el error real del backend
    // (Credenciales invalidas) se lanza en el bloque !res.ok.
    const logoutIndex = body.indexOf('logout();');
    assert.ok(logoutIndex > body.indexOf('if (res.status === 401 && !esLogin)'));
    assert.match(body, /throw new Error\(body\.error \|\| `Error \$\{res\.status\}`\)/);
  });

  test('la lista del chat muestra la hora local con fmtTime en lugar de recortar UTC', () => {
    assert.match(source, /function fmtTime\(value\)/);
    assert.match(source, /const hora = fmtTime\(c\.last_message_at\);/);
    assert.ok(!source.includes('String(c.last_message_at).slice(11, 16)'));
    const start = source.indexOf('function fmtTime');
    const end = source.indexOf('}', source.indexOf('toLocaleTimeString', start)) + 1;
    const body = source.slice(start, end);
    assert.match(body, /new Date\(value\)/);
    assert.match(body, /toLocaleTimeString\('es-PE'/);
  });

  test('apiFetch cancela peticiones colgadas con AbortController y muestra el error del 429', () => {
    const start = source.indexOf('async function apiFetch');
    const end = source.indexOf('// Login / logout', start);
    const body = source.slice(start, end);
    assert.match(body, /new AbortController\(\)/);
    assert.match(body, /clearTimeout\(timer\)/);
    assert.match(body, /err\.name === 'AbortError'/);
    assert.match(body, /La solicitud tardó demasiado/);
    assert.match(body, /No se pudo conectar con el servidor/);
    assert.match(body, /res\.status === 429/);
    assert.match(body, /Demasiadas solicitudes/);
  });

  test('el rate limit global responde 429 en JSON con un mensaje claro', () => {
    const appSource = readSource('backend/src/app.js');
    assert.match(appSource, /handler:\s*\(req, res\)\s*=>\s*\{\s*res\.status\(429\)\.json\(\{\s*error:\s*'Demasiadas solicitudes/);
  });

  test('fetchHealth no consulta el backend con la pestaña oculta', () => {
    const start = source.indexOf('async function fetchHealth');
    const end = source.indexOf('// Una vez por sesion', start);
    const body = source.slice(start, end);
    assert.match(body, /if \(document\.hidden\) return;/);
    assert.match(source, /if \(!document\.hidden && getAuthToken\(\)\) fetchHealth\(\)/);
    assert.match(source, /addEventListener\('visibilitychange'/);
  });

  test('contactos: filtros y paginacion se resuelven en el servidor', () => {
    assert.match(source, /async function loadCustomers\(options = \{\}\)/);
    assert.match(source, /\/api\/customers\/count/);
    assert.match(source, /interestType/);
    assert.match(source, /async function loadFunnelBoard\(\)/);
    assert.match(source, /\/api\/customers\?limit=200/);
    assert.match(source, /requestId !== customersState\.requestId/);

    const html = readSource('public/index.html');
    assert.match(html, /id="cust-count"/);
    assert.match(html, /id="cust-page"/);
    assert.match(html, /id="cust-prev"/);
    assert.match(html, /id="cust-next"/);

    const pro = readSource('public/js/pro.js');
    assert.ok(!pro.includes('function filterCustomerRows'), 'ya no se filtra la tabla en el cliente');
    assert.match(pro, /\/api\/campaigns\/audience-count/);
    assert.match(pro, /apiFetch\(`\/api\/customers\?/);
  });

  test('la importacion de productos envia lotes a /api/products/import sin pausas por fila', () => {
    const start = source.indexOf('async function importProductsFile');
    const end = source.indexOf('// Eventos del catalogo', start);
    assert.ok(start !== -1 && end > start, 'no se encontro importProductsFile');
    const body = source.slice(start, end);
    assert.match(body, /'\/api\/products\/import'/);
    assert.match(body, /BATCH_SIZE = 50/);
    assert.ok(!body.includes('setTimeout(resolve, 600)'), 'ya no espera 600 ms por producto');
    const routes = readSource('backend/src/routes/product.routes.js');
    assert.match(routes, /router\.post\('\/import', productController\.importMany\)/);
    const campaignRoutes = readSource('backend/src/routes/campaign.routes.js');
    assert.match(campaignRoutes, /router\.post\('\/audience-count', campaignController\.audienceCount\)/);
    const customerRoutes = readSource('backend/src/routes/customer.routes.js');
    const countIdx = customerRoutes.indexOf("router.get('/count'");
    const idIdx = customerRoutes.indexOf("router.get('/:id'");
    assert.ok(countIdx !== -1 && idIdx !== -1 && countIdx < idIdx, '/count debe ir antes de /:id');
  });
});
