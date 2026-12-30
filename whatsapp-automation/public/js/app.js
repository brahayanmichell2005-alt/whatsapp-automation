// Panel administrativo (Entrega 9). Vanilla JS, sin build step:
// login con JWT (guardado en memoria + localStorage para persistir la
// sesion entre recargas), navegacion por pestañas, y una seccion por
// entidad (clientes, conversaciones, cola, programados, logs).

const API_BASE = window.location.origin.includes(':8080')
  ? window.location.origin.replace(':8080', ':3000')
  : window.location.origin;

const TOKEN_STORAGE_KEY = 'wa_admin_token';

// Escapa todo dato que venga de WhatsApp o de la base de datos antes de
// pintarlo con innerHTML. Sin esto, el nombre de un cliente (pushName) o el
// texto de un mensaje podrian inyectar HTML/JS en el panel (XSS almacenado).
function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[c]);
}

// Función para obtener siempre el token fresco del almacenamiento local
function getAuthToken() {
  return localStorage.getItem(TOKEN_STORAGE_KEY) || null;
}

// Rol del usuario de la sesion (el backend tambien lo valida en cada accion
// sensible; esto solo sirve para ocultar botones que no le corresponden).
function getAuthRole() {
  try {
    const token = getAuthToken();
    if (!token) return null;
    const payload = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(atob(payload)).role || null;
  } catch (err) {
    return null;
  }
}

// ---------------------------------------------------------------------
// Fetch autenticado
// ---------------------------------------------------------------------
async function apiFetch(path, options = {}) {
  const currentToken = getAuthToken();
  const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
  if (currentToken) headers.Authorization = `Bearer ${currentToken}`;

  // Timeout por defecto (20 s) para que una peticion colgada no deje la UI
  // esperando para siempre; se puede ajustar con options.timeoutMs.
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 20000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const fetchOptions = { ...options, headers, signal: controller.signal };
  delete fetchOptions.timeoutMs;

  let res;
  try {
    res = await fetch(`${API_BASE}${path}`, fetchOptions);
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new Error('La solicitud tardó demasiado. Revisa tu conexión e inténtalo de nuevo.');
    }
    throw new Error('No se pudo conectar con el servidor. Revisa tu conexión e inténtalo de nuevo.');
  } finally {
    clearTimeout(timer);
  }

  // Un 401 en el login son credenciales incorrectas, no una sesion caducada:
  // se muestra el error real del backend y no se dispara logout().
  const esLogin = String(path).split('?')[0] === '/api/auth/login';
  if (res.status === 401 && !esLogin) {
    logout();
    throw new Error('Sesion expirada, vuelve a iniciar sesion');
  }

  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    // 429: el backend responde JSON con el mensaje de espera; si el cuerpo no
    // trae texto (p. ej. un proxy), se muestra un mensaje claro igualmente.
    if (res.status === 429 && !body.error) {
      const err = new Error('Demasiadas solicitudes. Espera un momento e inténtalo de nuevo.');
      err.status = res.status;
      throw err;
    }
    // 409: conflicto de sesion (la conversacion pertenece a una sesion cerrada);
    // se conserva el codigo HTTP para reaccionar sin depender del texto.
    if (res.status === 409) {
      const conflict = new Error(body.error || `Error ${res.status}`);
      conflict.status = 409;
      throw conflict;
    }
    throw new Error(body.error || `Error ${res.status}`);
  }

  if (res.status === 204) return null;
  return res.json();
}

// ---------------------------------------------------------------------
// Login / logout
// ---------------------------------------------------------------------
function showApp() {
  document.getElementById('login-screen').classList.add('hidden');
  document.getElementById('app').classList.remove('hidden');
  refreshAll();
}

function showLogin() {
  localStorage.removeItem(TOKEN_STORAGE_KEY);
  document.getElementById('app').classList.add('hidden');
  document.getElementById('login-screen').classList.remove('hidden');
}

function logout() {
  localStorage.removeItem(TOKEN_STORAGE_KEY);
  showLogin();
}

document.getElementById('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const email = document.getElementById('login-email').value;
  const password = document.getElementById('login-password').value;
  const errorEl = document.getElementById('login-error');
  errorEl.textContent = '';

  try {
    const data = await apiFetch('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    });
    localStorage.setItem(TOKEN_STORAGE_KEY, data.token);
    showApp();
  } catch (err) {
    errorEl.textContent = err.message || 'No se pudo iniciar sesion';
  }
});

document.getElementById('btn-logout').addEventListener('click', async () => {
  try {
    await apiFetch('/api/auth/logout', { method: 'POST' });
  } catch (err) {
    // ignorar: igual cerramos sesion localmente
  }
  logout();
});

// ---------------------------------------------------------------------
// Tabs
// ---------------------------------------------------------------------
document.querySelectorAll('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.add('hidden'));
    btn.classList.add('active');
    document.getElementById(btn.dataset.tab).classList.remove('hidden');
  });
});

// ---------------------------------------------------------------------
// Estado / healthcheck
// ---------------------------------------------------------------------
async function fetchHealth() {
  // Con la pestaña en segundo plano no se consulta el estado (ahorra cuota y
  // bateria); al volver a primer plano se refresca de inmediato.
  if (document.hidden) return;
  try {
    const res = await fetch(`${API_BASE}/api/dashboard/health`);
    const data = await res.json();
    updateBadge('backend', data.backend === 'UP');
    updateBadge('database', data.database === 'UP');
    updateWhatsappBadge({
      status: data.whatsapp,
      connected: data.whatsapp === 'CONNECTED' && data.whatsapp_session_active !== false,
      session_active: data.whatsapp_session_active,
      session_id: data.whatsapp_session_id || null,
      account: data.whatsapp_account || null,
      sync: data.whatsapp_sync || null,
    });
  } catch (err) {
    updateBadge('backend', false);
    updateBadge('database', false);
    // Fallo de red/health: no borra el chat por si es un corte pasajero; el
    // proximo health (10 s) reconcilia con el estado real.
    updateWhatsappBadge({ status: 'ERROR', preserveChat: true });
  }
}

// Una vez por sesion: se asegura de que Evolution API envie los mensajes al backend.
let webhookEnsured = false;
async function ensureWebhookOnce() {
  if (webhookEnsured || !getAuthToken()) return;
  webhookEnsured = true;
  try {
    await apiFetch('/api/instance/webhook', { method: 'POST' });
  } catch (err) {
    webhookEnsured = false; // se reintenta en el siguiente chequeo de estado
  }
}

// Estado de WhatsApp compartido por el panel: badge, cuenta vinculada y el
// Chat en Vivo (que solo muestra datos de una sesion realmente conectada).
let waStatus = 'DISCONNECTED';
let waConnected = false;
let waEverConnected = false; // la UI del chat puede tener datos de una sesion
let waSessionId = null;
let waAccount = null;
// Estado de la sincronizacion de chats con WhatsApp (lo reporta el backend en
// /health, /instance/status y /instance/qrcode).
let waSync = null;

function normalizeWhatsappStatus(value) {
  const raw = String(value || '').toUpperCase();
  return ['CONNECTED', 'DISCONNECTED', 'CONNECTING', 'ERROR'].includes(raw) ? raw : 'ERROR';
}

function whatsappAccountLabel(account) {
  if (!account || typeof account !== 'object') return '';
  const phone = String(account.phone || '').trim();
  const name = String(account.profile_name || account.profileName || '').trim();
  if (name && phone) return `${name} · +${phone}`;
  if (phone) return `+${phone}`;
  return name;
}

function updateChatConnUi() {
  const conn = document.getElementById('chat-conn');
  if (!conn) return;
  if (waConnected) {
    conn.textContent = '● CONECTADO';
    conn.className = 'chat-conn ok';
  } else if (waStatus === 'CONNECTING') {
    conn.textContent = '● CONECTANDO';
    conn.className = 'chat-conn';
  } else {
    conn.textContent = '● DESCONECTADO';
    conn.className = 'chat-conn warn';
  }
  const chatAccount = document.getElementById('chat-account');
  if (chatAccount) {
    const label = whatsappAccountLabel(waAccount);
    chatAccount.textContent = waConnected && label ? `📱 ${label}` : '';
  }
  updateChatSyncUi();
}

// Pildora de estado de la importacion/sincronizacion del historial real de
// WhatsApp en la barra del chat.
function updateChatSyncUi() {
  const el = document.getElementById('chat-sync');
  if (!el) return;
  if (!waConnected) {
    el.hidden = true;
    el.textContent = '';
    el.className = 'chat-sync';
    el.title = '';
    return;
  }
  const s = waSync || {};
  const status = String(s.status || '').toUpperCase();
  const total = Number(s.total_chats) || 0;
  const done = Number(s.done_chats) || 0;
  el.title = s.error || '';
  if (status === 'RUNNING') {
    el.hidden = false;
    el.className = 'chat-sync wait';
    el.textContent = total > 0 ? `⟳ Sincronizando ${done}/${total}` : '⟳ Sincronizando…';
  } else if (status === 'PARTIAL') {
    el.hidden = false;
    el.className = 'chat-sync wait';
    el.textContent = total > 0 ? `⟳ Sincronización parcial ${done}/${total}` : '⟳ Sincronización parcial';
  } else if (status === 'ERROR') {
    el.hidden = false;
    el.className = 'chat-sync err';
    el.textContent = '⚠ Error de sincronización';
  } else if (status === 'DONE') {
    el.hidden = false;
    el.className = 'chat-sync ok';
    el.textContent = '✓ Sincronizado';
  } else {
    el.hidden = true;
    el.textContent = '';
    el.className = 'chat-sync';
  }
}

// Acepta un string ('CONNECTED', ...) o un objeto { status, account,
// connected, session_id, session_active }. Mantiene #status-whatsapp con la
// etiqueta exacta CONECTADO porque pro.js la lee para el boton primario.
function updateWhatsappBadge(rawStatusOrObj) {
  const el = document.getElementById('status-whatsapp');
  if (!el) return;
  const info = rawStatusOrObj && typeof rawStatusOrObj === 'object'
    ? rawStatusOrObj
    : { status: rawStatusOrObj };
  const rawStatus = normalizeWhatsappStatus(
    info.status || (info.connected === true ? 'CONNECTED' : 'DISCONNECTED')
  );
  const labels = { CONNECTED: 'CONECTADO', DISCONNECTED: 'DESVINCULADO', CONNECTING: 'CONECTANDO', ERROR: 'ERROR' };
  el.textContent = labels[rawStatus] || 'ERROR';
  el.classList.remove('up', 'down');
  el.classList.add(rawStatus === 'CONNECTED' ? 'up' : 'down');

  // Cuenta vinculada (telefono/nombre de perfil) en el sistema y en el chat.
  if (info.account !== undefined) waAccount = info.account || null;
  if (info.sync !== undefined) waSync = info.sync || null;
  const accountText = whatsappAccountLabel(waAccount);
  const phoneNote = document.getElementById('wa-phone-note');
  if (phoneNote) {
    phoneNote.textContent = rawStatus === 'CONNECTED'
      ? (accountText ? `Sesión activa · ${accountText}` : 'Sesión activa')
      : rawStatus === 'CONNECTING' ? 'Conectando…' : 'Sin sesión activa';
  }

  // Sincroniza el bloque de conexion del sidebar Pro Suite y el topbar
  const conn = document.getElementById('sb-conn');
  const connDot = document.getElementById('sb-conn-dot');
  const connText = document.getElementById('sb-conn-text');
  const connLabel = document.getElementById('sb-conn-label');
  if (conn && connDot && connText) {
    const on = rawStatus === 'CONNECTED';
    conn.classList.toggle('on', on);
    conn.classList.toggle('off', !on);
    connText.textContent = on
      ? 'WhatsApp Conectado'
      : rawStatus === 'CONNECTING' ? 'Conectando...' : 'Sesión Desconectada';
    if (connLabel) connLabel.textContent = on ? 'Activo' : 'Vincular';
  }
  const topInstance = document.getElementById('top-instance');
  if (topInstance) {
    topInstance.textContent = rawStatus === 'CONNECTED'
      ? 'conectada'
      : rawStatus === 'CONNECTING' ? 'conectando…' : 'sin sesión';
  }
  const dc = document.getElementById('btn-disconnect');
  if (dc) dc.hidden = rawStatus !== 'CONNECTED';

  // El chat en vivo solo se habilita con conexion real Y sesion activa.
  const isConnected = rawStatus === 'CONNECTED' && info.connected !== false && info.session_active !== false;
  const wasConnected = waConnected;
  const previousSessionId = waSessionId;
  waStatus = rawStatus;
  waConnected = isConnected;
  const nextSessionId = info.session_id !== undefined && info.session_id !== null && info.session_id !== ''
    ? String(info.session_id)
    : null;

  if (isConnected) {
    waEverConnected = true;
    if (!wasConnected) {
      waSessionId = nextSessionId;
      ensureWebhookOnce();
      onWhatsappConnected();
    } else if (nextSessionId && previousSessionId && nextSessionId !== previousSessionId) {
      // Cambio de cuenta/sesion en el proveedor: no se mezclan los chats.
      waSessionId = nextSessionId;
      resetChatForDisconnected();
      onWhatsappConnected();
      ensureWebhookOnce();
    } else {
      if (nextSessionId) waSessionId = nextSessionId;
      ensureWebhookOnce();
    }
  } else {
    waSessionId = null;
    waSync = null;
    const shouldReset = rawStatus !== 'CONNECTING'
      && !info.preserveChat
      && (wasConnected || waEverConnected);
    if (shouldReset) {
      waEverConnected = false;
      resetChatForDisconnected();
    }
  }
  updateChatConnUi();
}

// PostgreSQL devuelve fechas ISO (2026-09-19T14:30:00.000Z): se muestran en hora local.
function fmtDate(value) {
  if (!value) return '-';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? String(value) : d.toLocaleString('es-PE');
}

// Hora local (HH:mm) de una fecha ISO. La vista previa del chat no debe
// recortar la cadena UTC (slice(11, 16)), que mostraba la hora equivocada.
function fmtTime(value) {
  if (!value) return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value).slice(11, 16);
  return d.toLocaleTimeString('es-PE', { hour: '2-digit', minute: '2-digit', hour12: false });
}

function updateBadge(service, isUp) {
  const el = document.getElementById(`status-${service}`);
  if (!el) return;
  el.textContent = isUp ? 'CONECTADO' : 'DESCONECTADO';
  el.classList.remove('up', 'down');
  el.classList.add(isUp ? 'up' : 'down');
}

let waPollTimer = null;

function setWaMessage(text, extraNode) {
  const container = document.getElementById('qr-container');
  container.textContent = '';
  if (text) {
    const p = document.createElement('p');
    p.className = 'note';
    p.textContent = text;
    container.appendChild(p);
  }
  if (extraNode) container.appendChild(extraNode);
}

function stopWaPolling() {
  if (waPollTimer) clearInterval(waPollTimer);
  waPollTimer = null;
}

// Consulta el estado REAL de Evolution API cada 5 s (maximo 3 minutos).
function startWaPolling() {
  stopWaPolling();
  let tries = 0;
  waPollTimer = setInterval(async () => {
    tries += 1;
    try {
      const res = await fetch(`${API_BASE}/api/instance/status`);
      const data = await res.json();
      // data incluye status, connected, session_id y account: al pasar a
      // CONNECTED se recargan los chats de la cuenta recien vinculada.
      updateWhatsappBadge(data);
      if (data.status === 'CONNECTED') {
        stopWaPolling();
        setWaMessage('WhatsApp conectado');
        return;
      }
    } catch (err) {
      /* se reintenta en el siguiente ciclo */
    }
    if (tries >= 36) {
      stopWaPolling();
      setWaMessage('Tiempo agotado. Genera un codigo nuevo e intentalo otra vez.');
    }
  }, 5000);
}

async function connectWhatsapp() {
  const btnQr = document.getElementById('btn-qr');
  const path = '/api/instance/qrcode';
  btnQr.disabled = true;
  setWaMessage('Conectando...');
  updateWhatsappBadge('CONNECTING');

  try {
    const data = await apiFetch(path);
    if (data.status === 'CONNECTED') {
      // El backend devuelve la sesion/cuenta vinculada: updateWhatsappBadge
      // dispara la carga de chats y habilita el compositor al conectar.
      updateWhatsappBadge(data);
      setWaMessage('WhatsApp conectado');
      return;
    }
    if (data.pairingCode) {
      const code = String(data.pairingCode).replace(/(.{4})(?=.)/, '$1-');
      const big = document.createElement('div');
      big.textContent = code;
      big.style.cssText = 'font-size:2rem;letter-spacing:.2em;font-weight:700;margin:12px 0';
      setWaMessage('En WhatsApp: Dispositivos vinculados > Vincular con el numero de telefono. Escribe este codigo:', big);
      startWaPolling();
    } else if (data.base64) {
      const img = document.createElement('img');
      img.alt = 'Codigo QR de WhatsApp';
      img.src = data.base64.startsWith('data:') ? data.base64 : `data:image/png;base64,${data.base64}`;
      setWaMessage('Escanea este QR desde WhatsApp > Dispositivos vinculados > Vincular un dispositivo.', img);
      startWaPolling();
    } else {
      setWaMessage('Evolution API aun esta preparando la sesion. Espera unos segundos y vuelve a pulsar el boton.');
    }
  } catch (err) {
    updateWhatsappBadge({ status: 'ERROR', preserveChat: true });
    setWaMessage(`No se pudo conectar: ${err.message}`);
  } finally {
    btnQr.disabled = false;
  }
}

async function disconnectWhatsapp() {
  if (!window.confirm('Desconectar WhatsApp de este panel?')) return;
  stopWaPolling();
  let errorMsg = null;
  let providerWarning = null;
  try {
    const result = await apiFetch('/api/instance/logout', { method: 'POST' });
    if (result && Array.isArray(result.errors) && result.errors.length) {
      providerWarning = result.errors.map((e) => (e && (e.step || e.message)) || 'error').join(', ');
    }
  } catch (err) {
    errorMsg = err.message || 'error desconocido';
  } finally {
    // Pase lo que pase con el proveedor, la interfaz se limpia SIEMPRE:
    // se ocultan chats/mensajes de la sesion cerrada y se vuelve al estado QR.
    stopWaPolling();
    waConnected = false;
    waEverConnected = false;
    waSessionId = null;
    waAccount = null;
    resetChatForDisconnected();
    if (errorMsg) {
      setWaMessage(`No se pudo confirmar la desconexión en WhatsApp (${errorMsg}). La sesión local se cerró; revisa el estado antes de reconectar.`);
    } else if (providerWarning) {
      setWaMessage(`WhatsApp desconectado con advertencias del proveedor (${providerWarning}).`);
    } else {
      setWaMessage('WhatsApp desconectado. La sesión se cerró y los chats activos se ocultaron; el historial queda en la pestaña Conversaciones.');
    }
    fetchHealth();
  }
}


document.getElementById('btn-qr')?.addEventListener('click', () => connectWhatsapp());
document.getElementById('btn-disconnect')?.addEventListener('click', disconnectWhatsapp);

// ---------------------------------------------------------------------
// Control de automatizacion
// ---------------------------------------------------------------------
async function fetchAutomationStatus() {
  const topMode = document.getElementById('top-mode');
  try {
    const data = await apiFetch('/api/automation/status');
    document.getElementById('automation-status').textContent = data.status;
    // Topbar: modo real de la automatizacion (ACTIVE/PAUSED/STOPPED)
    if (topMode) {
      topMode.textContent =
        data.status === 'ACTIVE' ? 'AUTO' : data.status === 'PAUSED' ? 'PAUSA' : data.status;
      topMode.className = data.status === 'ACTIVE' ? 'on' : data.status === 'PAUSED' ? 'warn' : '';
    }
  } catch (err) {
    document.getElementById('automation-status').textContent = 'ERROR';
    if (topMode) {
      topMode.textContent = 'sin conexión';
      topMode.className = 'warn';
    }
  }
}

document.querySelectorAll('[data-automation]').forEach((btn) => {
  btn.addEventListener('click', async () => {
    try {
      await apiFetch(`/api/automation/${btn.dataset.automation}`, { method: 'POST' });
      fetchAutomationStatus();
    } catch (err) {
      alert(err.message);
    }
  });
});

// ---------------------------------------------------------------------
// Clientes
// ---------------------------------------------------------------------
// Lista de contactos con filtros y paginacion resueltos en el servidor: solo
// se pinta la pagina pedida, asi la tabla sigue siendo rapida con miles de
// clientes. El embudo (Kanban) se alimenta aparte de la primera pagina (200).
const customersState = {
  page: 1,
  pageSize: 50,
  total: 0,
  totalAll: 0,
  requestId: 0,
};

function readCustomerFilters() {
  const searchEl = document.getElementById('cust-search');
  const statusEl = document.getElementById('cust-filter-status');
  const interestEl = document.getElementById('cust-filter-interest');
  const search = ((searchEl && searchEl.value) || '').trim();
  const statusRaw = ((statusEl && statusEl.value) || 'ALL').trim().toUpperCase();
  const interestRaw = ((interestEl && interestEl.value) || 'ALL').trim().toUpperCase();
  return {
    search,
    status: statusRaw && statusRaw !== 'ALL' ? statusRaw : '',
    interestType: interestRaw && interestRaw !== 'ALL' ? interestRaw : '',
  };
}

function customerFilterParams(filters) {
  const params = new URLSearchParams();
  if (filters.search) params.set('search', filters.search);
  if (filters.status) params.set('status', filters.status);
  if (filters.interestType) params.set('interestType', filters.interestType);
  return params;
}

function updateCustomersPager() {
  const info = document.getElementById('cust-count');
  const label = document.getElementById('cust-page');
  const prev = document.getElementById('cust-prev');
  const next = document.getElementById('cust-next');
  const total = customersState.total;
  const totalPages = Math.max(1, Math.ceil(total / customersState.pageSize));
  const from = total === 0 ? 0 : (customersState.page - 1) * customersState.pageSize + 1;
  const to = Math.min(customersState.page * customersState.pageSize, total);
  if (info) info.textContent = `Mostrando ${from}-${to} de ${total} contacto${total === 1 ? '' : 's'}`;
  if (label) label.textContent = `Página ${customersState.page} de ${totalPages}`;
  if (prev) prev.disabled = customersState.page <= 1;
  if (next) next.disabled = customersState.page >= totalPages;
}

async function loadFunnelBoard() {
  try {
    const customers = await apiFetch('/api/customers?limit=200');
    renderFunnelBoard(customers);
  } catch (err) {
    const board = document.getElementById('funnel-board');
    if (board) board.innerHTML = `<p class="empty-note">No se pudo cargar el embudo: ${esc(err.message)}</p>`;
  }
}

async function loadCustomers(options = {}) {
  const tbody = document.querySelector('#table-customers tbody');
  if (!tbody) return;

  const filters = readCustomerFilters();
  const hasFilters = Boolean(filters.search || filters.status || filters.interestType);
  if (options.page !== undefined) {
    customersState.page = Math.max(1, Number(options.page) || 1);
  }
  customersState.pageSize = 50;

  const requestId = customersState.requestId + 1;
  customersState.requestId = requestId;

  const params = customerFilterParams(filters);
  params.set('limit', String(customersState.pageSize));
  params.set('offset', String((customersState.page - 1) * customersState.pageSize));
  const countParams = customerFilterParams(filters).toString();

  if (!tbody.dataset.loaded) tbody.innerHTML = '<tr><td colspan="7">Cargando...</td></tr>';

  try {
    const [customers, count] = await Promise.all([
      apiFetch(`/api/customers?${params.toString()}`),
      apiFetch(`/api/customers/count${countParams ? `?${countParams}` : ''}`),
    ]);
    // Si llego una respuesta vieja (otra busqueda/pagina ya pidio despues), se
    // descarta para no pisar la tabla con datos anteriores.
    if (requestId !== customersState.requestId) return;

    const list = Array.isArray(customers) ? customers : [];
    customersState.total = Number(count && count.total) || 0;

    // Badge del sidebar: total de contactos sin filtros. Con filtros activos se
    // conserva el ultimo total general conocido.
    if (!hasFilters) customersState.totalAll = customersState.total;
    const totalAll = hasFilters ? customersState.totalAll : customersState.total;
    const contactsBadge = document.getElementById('contacts-count-badge');
    if (contactsBadge) {
      contactsBadge.textContent = String(totalAll);
      contactsBadge.hidden = totalAll === 0;
    }

    const totalPages = Math.max(1, Math.ceil(customersState.total / customersState.pageSize));
    if (customersState.page > totalPages) {
      // Al filtrar, la pagina actual pudo quedar fuera de rango.
      customersState.page = totalPages;
      return loadCustomers({ withFunnel: false });
    }

    tbody.innerHTML = list
      .map(
        (c) => `<tr>
          <td>${esc(c.id)}</td>
          <td>${esc(c.phone)}</td>
          <td>${esc(c.name || '-')}</td>
          <td>${esc(c.status)}</td>
          <td>${esc(c.interest_type || '-')}</td>
          <td>${esc(fmtDate(c.last_message_at))}</td>
          <td>
            <select class="stage-mini" data-stage-customer="${esc(c.id)}" title="Etapa de embudo">
              <option value="NUEVO"${c.funnel_stage === 'NUEVO' ? ' selected' : ''}>🆕 Nuevo</option>
              <option value="NEGOCIANDO"${c.funnel_stage === 'NEGOCIANDO' ? ' selected' : ''}>🤝 Negociando</option>
              <option value="CERRADO"${c.funnel_stage === 'CERRADO' ? ' selected' : ''}>🏆 Cerrado</option>
            </select>
          </td>
        </tr>`
      )
      .join('') || `<tr><td colspan="7">${hasFilters ? 'Sin contactos que coincidan con el filtro.' : 'Sin clientes todavia.'}</td></tr>`;
    tbody.dataset.loaded = '1';
    tbody.querySelectorAll('[data-stage-customer]').forEach((sel) => {
      sel.addEventListener('change', () => setCustomerStage(Number(sel.dataset.stageCustomer), sel.value));
    });
    updateCustomersPager();

    // El embudo muestra todo (primeros 200) y no depende del filtro de la tabla.
    if (!hasFilters && options.withFunnel !== false) loadFunnelBoard();
  } catch (err) {
    if (requestId !== customersState.requestId) return;
    tbody.innerHTML = `<tr><td colspan="7">Error: ${esc(err.message)}</td></tr>`;
  }
}

// ---------------------------------------------------------------------
// Conversaciones
// ---------------------------------------------------------------------
async function loadConversations() {
  const tbody = document.querySelector('#table-conversations tbody');
  tbody.innerHTML = '<tr><td colspan="5">Cargando...</td></tr>';
  try {
    const conversations = await apiFetch('/api/conversations?limit=100');
    tbody.innerHTML = conversations
      .map(
        (c) => `<tr>
          <td>${esc(c.id)}</td>
          <td>${esc(c.customer_id)}</td>
          <td>${esc(c.status)}</td>
          <td>${esc(fmtDate(c.last_message_at))}</td>
          <td>
            ${c.status !== 'CLOSED' ? `<button class="btn btn-secondary" data-close-conversation="${esc(c.id)}">Cerrar</button>` : '-'}
          </td>
        </tr>`
      )
      .join('') || '<tr><td colspan="5">Sin conversaciones todavia.</td></tr>';

    tbody.querySelectorAll('[data-close-conversation]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          await apiFetch(`/api/conversations/${btn.dataset.closeConversation}`, {
            method: 'PUT',
            body: JSON.stringify({ status: 'CLOSED' }),
          });
          loadConversations();
        } catch (err) {
          alert(err.message);
        }
      });
    });
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="5">Error: ${esc(err.message)}</td></tr>`;
  }
}

// ---------------------------------------------------------------------
// Cola de mensajes
// ---------------------------------------------------------------------
async function loadQueue() {
  const tbody = document.querySelector('#table-queue tbody');
  tbody.innerHTML = '<tr><td colspan="5">Cargando...</td></tr>';
  try {
    const items = await apiFetch('/api/queue?limit=100');
    // Badge ambar de la pestana Cola: mensajes aun pendientes de envio
    const pending = items.filter((q) => q.status === 'PENDING' || q.status === 'PROCESSING').length;
    const colaBadge = document.getElementById('cola-count-badge');
    if (colaBadge) {
      colaBadge.textContent = String(pending);
      colaBadge.hidden = pending === 0;
    }
    // Caja de cola del sidebar Pro Suite
    const sbNum = document.getElementById('sb-queue-num');
    if (sbNum) sbNum.textContent = String(pending);
    const sbFill = document.getElementById('sb-queue-fill');
    if (sbFill) sbFill.style.width = `${Math.min(100, Math.round((pending / 50) * 100))}%`;
    tbody.innerHTML = items
      .map(
        (q) => `<tr>
          <td>${esc(q.id)}</td>
          <td>${esc(q.phone)}</td>
          <td>${esc((q.message || '').slice(0, 60))}</td>
          <td>${esc(q.status)}</td>
          <td>${esc(q.attempts)}</td>
        </tr>`
      )
      .join('') || '<tr><td colspan="5">Cola vacia.</td></tr>';
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="5">Error: ${esc(err.message)}</td></tr>`;
  }
}

document.querySelectorAll('[data-queue]').forEach((btn) => {
  btn.addEventListener('click', async () => {
    try {
      await apiFetch(`/api/queue/${btn.dataset.queue}`, { method: 'POST' });
      loadQueue();
    } catch (err) {
      alert(err.message);
    }
  });
});

// ---------------------------------------------------------------------
// Mensajes programados
// ---------------------------------------------------------------------
async function loadScheduled() {
  const tbody = document.querySelector('#table-scheduled tbody');
  tbody.innerHTML = '<tr><td colspan="5">Cargando...</td></tr>';
  try {
    const items = await apiFetch('/api/scheduled-messages?limit=100');
    tbody.innerHTML = items
      .map(
        (s) => `<tr>
          <td>${esc(s.id)}</td>
          <td>${esc(s.phone)}</td>
          <td>${esc((s.message || '').slice(0, 60))}</td>
          <td>${esc(fmtDate(s.scheduled_at))}</td>
          <td>${esc(s.status)}</td>
        </tr>`
      )
      .join('') || '<tr><td colspan="5">Sin mensajes programados.</td></tr>';
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="5">Error: ${esc(err.message)}</td></tr>`;
  }
}

// ---------------------------------------------------------------------
// Logs / errores
// ---------------------------------------------------------------------
async function loadLogs() {
  const tbody = document.querySelector('#table-logs tbody');
  tbody.innerHTML = '<tr><td colspan="4">Cargando...</td></tr>';
  try {
    const logs = await apiFetch('/api/dashboard/logs?limit=100');
    tbody.innerHTML = logs
      .map(
        (l) => `<tr>
          <td>${esc(fmtDate(l.created_at))}</td>
          <td><span class="badge-inline" style="background:${l.level === 'ERROR' ? '#ef4444' : l.level === 'WARN' ? '#f59e0b' : '#334155'}">${esc(l.level)}</span></td>
          <td>${esc(l.event_type)}</td>
          <td>${esc(l.message)}</td>
        </tr>`
      )
      .join('') || '<tr><td colspan="4">Sin registros todavia.</td></tr>';
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="4">Error: ${esc(err.message)}</td></tr>`;
  }
}

// ---------------------------------------------------------------------
// ---------------------------------------------------------------------
// Chat en vivo (modulo avanzado)
// 3 columnas: conversaciones | chat | panel del asistente. Polling
// incremental (since_id): sin WebSockets (Vercel serverless no los
// soporta) pero sin duplicados ni recargar el historial.
// ---------------------------------------------------------------------
const chatState = {
  conversationId: null,
  conversations: [],
  sinceId: 0, // ultimo mensaje ya pintado: el poll solo pide id > sinceId
  tick: 0,
  filter: '',
  unread: {}, // {conversationId: noLeidos} (lo detecta el poll de la lista)
  lastSeenAt: {}, // ultima actividad vista por conversacion
  sending: false,
  // Modo de atencion por cliente (customers.ai_paused): secuencia y overrides
  // optimistas para que una respuesta vieja del polling no pise el cambio.
  modeSeq: 0,
  modeOverrides: {}, // { [customerId]: { paused, seq, pending } }
  listRequestId: 0,
  // Conversacion abierta (aunque el filtro de busqueda la oculte de la lista).
  activeConv: null,
  // Paginacion del historial hacia atras (boton "cargar anteriores").
  hasMoreHistory: false,
  oldestTs: null,
  oldestId: null,
  loadingOlder: false,
};

// URL del archivo (almacenado en BD o CDN) para <img>/<audio>: no pueden
// mandar cabeceras, por eso el token va en la query. download=1 fuerza
// la descarga en lugar de mostrarlo inline. MEDIA_VER invalida la cache
// HTTP del navegador: si alguna vez se sirvieron bytes corruptos, la URL
// nueva fuerza una descarga fresca (solo subir MEDIA_VER para refrescar).
const MEDIA_VER = 2;
function chatMediaUrl(m, download = false) {
  return `${API_BASE}/api/messages/${m.id}/media?token=${encodeURIComponent(getAuthToken())}&v=${MEDIA_VER}${download ? '&download=1' : ''}`;
}

// Nombre de archivo legible al descargar: cliente + fecha + tipo + id.
// El nombre viaja en el atributo download (mismo origen) y el backend pone
// ademas su propio Content-Disposition.
const MEDIA_EXT = { IMAGE: 'jpg', VIDEO: 'mp4', AUDIO: 'ogg' };
function chatMediaName(m, kind) {
  const conv =
    (chatState.conversations || []).find((c) => Number(c.id) === Number(m.conversation_id)) ||
    (chatState.activeConv && Number(chatState.activeConv.id) === Number(m.conversation_id)
      ? chatState.activeConv
      : null);
  const cliente =
    String((conv && (conv.customer_name || conv.customer_phone)) || 'cliente')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^\w-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'cliente';
  const fecha = String(m.created_at || '').slice(0, 10) || new Date().toISOString().slice(0, 10);
  const ext = MEDIA_EXT[kind] || '';
  return `${cliente}-${fecha}-${String(kind).toLowerCase()}-${m.id}${ext ? '.' + ext : ''}`;
}

// Los archivos de mas de 16 MB no se guardan en la base (solo CDN): se avisa
// para que el operador los descargue antes de que venza el enlace.
function mediaSizeHint(m) {
  const bytes = Number((m.media_meta && m.media_meta.fileLength) || 0);
  if (!bytes || bytes <= 16 * 1024 * 1024) return '';
  return '<div class="media-hint">Archivo grande: descárgalo ahora, el enlace de WhatsApp puede caducar.</div>';
}

function chatBubbleParts(m) {
  let texto = String(m.content || '');
  let etiqueta = null;
  // Las transcripciones/descripciones llegan como "[La persona envio ...]: texto"
  const match = texto.match(/^\[([^\]]+)\]:?\s*/);
  if (match) {
    etiqueta = match[1];
    texto = texto.slice(match[0].length);
  }
  const tipoLabel = {
    AUDIO: '🎙️ Nota de voz',
    IMAGE: '🖼️ Imagen',
    STICKER: '🔧 Sticker',
    VIDEO: '🎬 Video',
    DOCUMENT: '📄 Documento',
    LOCATION: '📍 Ubicación',
    VIEW_ONCE: '🔒 Ver una vez',
    CONTACT: '👤 Contacto',
    POLL: '📊 Encuesta',
    EVENT: '📅 Evento',
    CALL: '📞 Llamada',
  };
  const kind = m.media_kind || m.message_type;
  return { etiqueta, texto, tipo: tipoLabel[kind] || (m.media_url ? '📎 Archivo' : null), kind };
}

// "Ver una vez": no hay archivo guardado (ni se descarga). La tarjeta avisa
// y ofrece pedir el reenvio como mensaje normal; nunca se envia sola.
const VIEW_ONCE_NOUNS = {
  AUDIO: 'nota de voz',
  IMAGE: 'imagen',
  VIDEO: 'video',
  DOCUMENT: 'archivo',
  OTHER: 'archivo',
};

// Burbuja con multimedia inline: imagen (con zoom al clic), sticker pequeno
// sin fondo, audio/video con descarga, video y documento. Todo pasa por
// /media autenticado: nada queda expuesto.
function chatBubbleMedia(m, kind) {
  if (kind === 'VIEW_ONCE') {
    const subtype = (m.media_meta && m.media_meta.subtype) || 'OTHER';
    const noun = VIEW_ONCE_NOUNS[subtype] || VIEW_ONCE_NOUNS.OTHER;
    const titulo = noun.charAt(0).toUpperCase() + noun.slice(1);
    return `<div class="bubble-viewonce">
      <div class="bubble-viewonce-title">🔒 ${esc(titulo)} «ver una vez»</div>
      <div class="bubble-viewonce-note">Por privacidad no se guarda ni se puede volver a abrir. Pídele al cliente que lo reenvíe como mensaje normal.</div>
      <button type="button" class="bubble-viewonce-btn" data-ask-resend data-subtype="${esc(subtype)}">Pedir reenvío</button>
    </div>`;
  }
  // Solo estos tipos tienen archivo. Contacto/encuesta/evento se pintan como
  // texto formateado (no deben caer en "Archivo no disponible").
  if (!['IMAGE', 'STICKER', 'AUDIO', 'VIDEO', 'DOCUMENT'].includes(kind)) return '';
  if (!m.media_url && !m.media_key && !m.media_mime) return '';
  if (kind === 'IMAGE' || kind === 'STICKER') {
    const cls = kind === 'STICKER' ? ' bubble-img sticker' : ' bubble-img';
    const zoom = kind === 'IMAGE' ? ' data-zoom="1"' : '';
    const dl =
      kind === 'IMAGE'
        ? `<a class="media-dl media-dl-float" href="${chatMediaUrl(m, true)}" download="${esc(chatMediaName(m, kind))}" title="Descargar imagen">&#11015;&#65039;</a>`
        : '';
    return `<div class="media-wrap"><span class="media-load" aria-hidden="true"></span><img class="${cls}" loading="lazy" src="${chatMediaUrl(m)}" alt="multimedia"${zoom} />${dl}</div>${mediaSizeHint(m)}`;
  }
  if (kind === 'AUDIO') {
    return `<div class="bubble-audio-wrap"><audio controls preload="metadata" class="bubble-audio" src="${chatMediaUrl(m)}"></audio><a class="media-dl" href="${chatMediaUrl(m, true)}" download="${esc(chatMediaName(m, kind))}" title="Descargar audio">&#11015;&#65039;</a></div>`;
  }
  if (kind === 'VIDEO') {
    return `<div class="media-wrap"><span class="media-load" aria-hidden="true"></span><video controls preload="metadata" class="bubble-video" src="${chatMediaUrl(m)}"></video><a class="media-dl media-dl-float" href="${chatMediaUrl(m, true)}" download="${esc(chatMediaName(m, kind))}" title="Descargar video">&#11015;&#65039;</a></div>${mediaSizeHint(m)}`;
  }
  if (kind === 'DOCUMENT') {
    const nombre = (m.media_meta && m.media_meta.fileName) || 'documento';
    return `<a class="bubble-file" href="${chatMediaUrl(m, true)}" download>&#128196; ${esc(nombre)}<span class="bubble-file-go">Descargar</span></a>`;
  }
  return '<div class="bubble-type">📎 Archivo (vista no disponible)</div>';
}

// --- Estados del mensaje (ticks) -------------------------------------
// WhatsApp informa enviado/entregado/leido por webhook (messages.update) y
// el backend lo guarda en messages.status. Aqui solo se dibuja.
const TICK_SVG_SINGLE =
  '<svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M1.5 6.5l3.2 3.2L11 3"/></svg>';
const TICK_SVG_DOUBLE =
  '<svg viewBox="0 0 18 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M1 6.5l3.2 3.2L11 3"/><path d="M7 6.5l3.2 3.2L17 3"/></svg>';
const TICK_SVG_PENDING =
  '<svg viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="7" cy="7" r="5.5"/><path d="M7 4v3.2l2 1.3"/></svg>';

const STATUS_LABEL = {
  PENDING: 'Pendiente de envío',
  SENT: 'Enviado',
  DELIVERED: 'Entregado',
  READ: 'Leído',
  FAILED: 'No se pudo enviar',
};

function statusTickHtml(status) {
  const st = String(status || 'SENT').toUpperCase();
  if (st === 'FAILED' || st === 'ERROR') return '!';
  if (st === 'PENDING') return TICK_SVG_PENDING;
  if (st === 'READ' || st === 'DELIVERED') return TICK_SVG_DOUBLE;
  return TICK_SVG_SINGLE;
}

function chatStatusHtml(m) {
  if (m.direction === 'INBOUND') return '';
  const st = String(m.status || 'SENT').toUpperCase();
  const cls = st === 'ERROR' ? 'failed' : st.toLowerCase();
  return `<span class="bubble-status ${cls}" data-status-msg="${esc(m.id)}" data-status="${esc(st)}" title="${esc(STATUS_LABEL[st] || st)}">${statusTickHtml(st)}</span>`;
}

function chatBubbleHtml(m) {
  const { etiqueta, texto, tipo, kind } = chatBubbleParts(m);
  const side = m.direction === 'INBOUND' ? 'in' : 'out';
  const parts = [];
  const mediaHtml = chatBubbleMedia(m, kind);
  if (mediaHtml) parts.push(mediaHtml);
  if (tipo && kind !== 'IMAGE' && kind !== 'STICKER' && kind !== 'AUDIO' && kind !== 'DOCUMENT' && kind !== 'VIEW_ONCE') {
    parts.push(`<div class="bubble-type">${esc(tipo)}</div>`);
  } else if (etiqueta) {
    parts.push(`<div class="bubble-type">${esc(etiqueta)}</div>`);
  }
  if (texto) parts.push(`<div class="bubble-text">${esc(texto).replace(/\n/g, '<br>')}</div>`);
  return `<div class="chat-row ${side}" data-msg="${esc(m.id)}">
    <div class="bubble">
      ${parts.join('')}
      <div class="bubble-meta">${esc(fmtDate(m.created_at))}${chatStatusHtml(m)}
        <button class="bubble-del" data-del-msg="${esc(m.id)}" title="Borrar mensaje">🗑️</button>
      </div>
    </div>
  </div>`;
}

// Actualiza los ticks sin recargar el historial (el poll los pide aparte).
async function refreshChatStatuses() {
  if (!waConnected || !chatState.conversationId) return;
  try {
    const rows = await apiFetch(`/api/messages/statuses?conversation_id=${chatState.conversationId}`);
    (rows || []).forEach((row) => {
      const el = document.querySelector(`[data-status-msg="${row.id}"]`);
      if (!el) return;
      const st = String(row.status || '').toUpperCase();
      if (el.dataset.status === st) return;
      el.dataset.status = st;
      el.className = `bubble-status ${st === 'ERROR' ? 'failed' : st.toLowerCase()}`;
      el.title = STATUS_LABEL[st] || st;
      el.innerHTML = statusTickHtml(st);
    });
  } catch (err) {
    /* sin conexion: el proximo tick reintenta */
  }
}

function chatNombre(c) {
  if (!c) return 'Cliente';
  return c.customer_name || c.customer_phone || `Cliente ${c.customer_id}`;
}

// Avatar de la conversacion: foto publica de WhatsApp si el proveedor la dio
// (cae a las iniciales si la imagen no carga) o iniciales del contacto.
function chatAvatarHtml(c) {
  const nombre = chatNombre(c);
  const initial =
    String(nombre)
      .replace(/[^\p{L}\p{N}]/gu, '')
      .charAt(0)
      .toUpperCase() || '?';
  const url = String((c && c.customer_avatar_url) || '').trim();
  const hasImg = /^https?:\/\//i.test(url);
  const img = hasImg
    ? `<img class="chat-avatar-img" src="${esc(url)}" alt="" loading="lazy" referrerpolicy="no-referrer" data-avatar="1" />`
    : '';
  return `<span class="chat-avatar${hasImg ? ' has-img' : ''}"><span class="chat-avatar-ini">${esc(initial)}</span>${img}</span>`;
}

function updateDocumentTitle() {
  const total = Object.values(chatState.unread).reduce((a, b) => a + Number(b || 0), 0);
  const base = 'WhatsApp Pro - Automation Suite';
  document.title = total > 0 ? `(${total > 99 ? '99+' : total}) ${base}` : base;
}

function updateUnreadBadge() {
  const badge = document.getElementById('chat-unread-badge');
  if (!badge) return;
  const total = Object.values(chatState.unread).reduce((a, b) => a + b, 0);
  if (total > 0) {
    badge.textContent = total > 99 ? '99+' : String(total);
    badge.hidden = false;
  } else {
    badge.hidden = true;
  }
  updateDocumentTitle();
}

// Notificaciones de mensajes nuevos: respeta el silencio por chat
// (wa_chat_muted) y usa la Notification API si la pestana no esta visible;
// si no hay permiso o el navegador no la soporta, cae a un toast del panel.
function notifyIncomingMessage(text, title, opts = {}) {
  const convId = opts.conversationId ? Number(opts.conversationId) : null;
  if (convId) {
    try {
      const muted = chatMutedMap();
      if (muted && (muted[convId] || muted[String(convId)])) return;
    } catch (err) {
      /* sin mapa de silencio: se notifica igual */
    }
  }
  const heading = title || 'Nuevo mensaje de WhatsApp';
  const body = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 140);
  const background = document.hidden || !document.hasFocus();
  if (background && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
    try {
      const n = new Notification(heading, { body, tag: `wa-chat-${convId || 'nuevo'}` });
      n.onclick = () => {
        try {
          window.focus();
          if (convId) openChat(convId);
        } catch (err) {
          /* ignorar */
        }
        n.close();
      };
      return;
    } catch (err) {
      /* cae al toast */
    }
  }
  if (!background && convId && chatState.conversationId === convId) return;
  chatToast(`🔔 ${heading}${body ? `: ${body}` : ''}`, 'success');
}

async function ensureNotificationPermission() {
  try {
    if (typeof Notification === 'undefined') return;
    if (Notification.permission === 'default') {
      await Notification.requestPermission();
    }
  } catch (err) {
    /* sin permiso: el toast del panel sigue funcionando */
  }
}

// Aplica los cambios de modo aun no confirmados por el servidor (o pedidos
// despues de iniciada la consulta) sobre la lista recibida del backend.
function applyAttentionModeOverrides(conversations, seqAtStart) {
  return (conversations || []).map((conv) => {
    const ov = chatState.modeOverrides[conv.customer_id];
    if (!ov) return conv;
    if (ov.pending || ov.seq > seqAtStart) {
      return { ...conv, customer_ai_paused: ov.paused };
    }
    // La lista ya se pidio despues de confirmar el cambio: manda el servidor.
    delete chatState.modeOverrides[conv.customer_id];
    return conv;
  });
}

// Habilita/deshabilita el compositor y las acciones del chat segun la sesion.
function setChatComposerEnabled(enabled) {
  const ids = ['chat-input', 'btn-attach', 'btn-call', 'btn-video-call', 'btn-suggest', 'btn-summary', 'btn-pin', 'chat-stage', 'chat-mode'];
  ids.forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.disabled = !enabled;
  });
  const submit = document.querySelector('#chat-form button[type="submit"]');
  if (submit) submit.disabled = !enabled;
}

// Limpia TODO el estado y la interfaz del Chat en Vivo al desconectar (o al
// cambiar de cuenta). No toca el CRM, los clientes ni el historial permanente:
// solo oculta las conversaciones de la sesion cerrada.
function resetChatForDisconnected() {
  stopWaPolling();
  chatState.conversations = [];
  chatState.conversationId = null;
  chatState.sinceId = 0;
  chatState.unread = {};
  chatState.lastSeenAt = {};
  chatState.modeOverrides = {};
  chatState.sending = false;
  chatState.filter = '';
  chatState.listRequestId += 1;
  chatState.activeConv = null;
  chatState.hasMoreHistory = false;
  chatState.oldestTs = null;
  chatState.oldestId = null;
  chatState.loadingOlder = false;
  waSync = null;
  const search = document.getElementById('chat-search');
  if (search) search.value = '';
  const listEl = document.getElementById('chat-list');
  if (listEl) {
    listEl.innerHTML = '<p class="chat-empty">Sin sesión de WhatsApp activa. Escanea el código QR en la pestaña <strong>Estado</strong> para ver tus chats.</p>';
  }
  const messages = document.getElementById('chat-messages');
  if (messages) messages.innerHTML = '<p class="chat-empty">Conecta WhatsApp para ver tus chats activos.</p>';
  const header = document.getElementById('chat-header');
  if (header) header.textContent = 'Sin sesión de WhatsApp';
  const sub = document.getElementById('chat-sub');
  if (sub) sub.textContent = '';
  const ai = document.getElementById('chat-ai');
  if (ai) {
    ai.hidden = true;
    ai.innerHTML = '';
  }
  const ctx = document.getElementById('chat-context-body');
  if (ctx) ctx.innerHTML = '<p class="chat-empty">Elige una conversacion.</p>';
  const crm = document.getElementById('chat-crm-card');
  if (crm) crm.innerHTML = '<p class="chat-empty">Elige una conversacion.</p>';
  crmCustomerId = null;
  const stage = document.getElementById('chat-stage');
  if (stage) stage.value = 'NUEVO';
  const mode = document.getElementById('chat-mode');
  if (mode) mode.value = 'AUTO';
  updateUnreadBadge();
  updateHistoryBar();
  updateChatConnUi();
  setChatComposerEnabled(false);
  setWaMessage('Sin sesión de WhatsApp. Pulsa "Generar código QR" y escanea desde WhatsApp > Dispositivos vinculados.');
}

// El backend respondio 409: la conversacion pertenece a una sesion cerrada.
// Se apaga el chat en vivo igual que al desconectar y se reconcilia el estado.
function handleChatSessionConflict() {
  waConnected = false;
  waEverConnected = false;
  waSessionId = null;
  waAccount = null;
  resetChatForDisconnected();
  fetchHealth();
}

// Muestra/oculta el boton "cargar mensajes anteriores" segun la paginacion.
function updateHistoryBar() {
  const btn = document.getElementById('chat-load-older');
  if (!btn) return;
  const show = Boolean(waConnected && chatState.conversationId && chatState.hasMoreHistory);
  btn.hidden = !show;
  btn.disabled = !show || chatState.loadingOlder;
  btn.textContent = chatState.loadingOlder ? 'Cargando mensajes anteriores…' : 'Cargar mensajes anteriores';
}

// Transicion a CONECTADO: recarga los chats de la cuenta vinculada y
// habilita el compositor. Los chats de sesiones anteriores ya se limpiaron.
function onWhatsappConnected() {
  setChatComposerEnabled(true);
  setWaMessage('WhatsApp conectado');
  loadChatList();
  const tab = document.getElementById('tab-chat');
  if (tab && !tab.classList.contains('hidden')) loadQuickReplies();
}

async function loadChatList() {
  const listEl = document.getElementById('chat-list');
  if (!listEl) return;
  if (!waConnected) {
    // Sin sesion conectada no se consulta la lista: evita recuperar chats
    // de una sesion cerrada si una peticion vieja llega tarde.
    chatState.listRequestId += 1;
    return;
  }
  const requestId = ++chatState.listRequestId;
  const seqAtStart = chatState.modeSeq;
  try {
    // Busqueda en el servidor: nombre, telefono, JID o contenido de mensajes
    // de toda la sesion (no solo de las conversaciones ya cargadas).
    const filtro = String(chatState.filter || '').trim();
    const params = new URLSearchParams({ view: 'chat', limit: '50' });
    if (filtro) params.set('search', filtro);
    const conversations = await apiFetch(`/api/conversations?${params.toString()}`);
    // Descarta respuestas viejas si ya se pidio otra lista despues (o si la
    // sesion se desconecto mientras la peticion estaba en vuelo).
    if (requestId !== chatState.listRequestId || !waConnected) return;
    chatState.conversations = applyAttentionModeOverrides(
      Array.isArray(conversations) ? conversations : [],
      seqAtStart
    );
    const abierta = chatState.conversations.find((c) => c.id === chatState.conversationId);
    if (abierta) chatState.activeConv = abierta;
    listEl.innerHTML =
      chatState.conversations
        .map((c) => {
          const nombre = chatNombre(c);
          const prev = String(c.last_message_preview || '')
            .replace(/^\[[^\]]+\]:?\s*/, '')
            .slice(0, 42);
          const activa = c.id === chatState.conversationId ? ' active' : '';
          const unread = chatState.unread[c.id] || 0;
          const modo = c.customer_ai_paused === true ? '🙋' : c.status === 'CLOSED' ? '✔️' : '';
          const stageEmoji = { NUEVO: '🆕', NEGOCIANDO: '🤝', CERRADO: '🏆' }[c.customer_funnel_stage] || '';
          const pin = c.pinned ? '<span class="chat-item-pin" title="Anclada">📌</span>' : '';
          const hora = fmtTime(c.last_message_at);
          return `<div class="chat-item${activa}" data-chat="${esc(c.id)}">
            ${chatAvatarHtml(c)}
            <div class="chat-item-body">
              <div class="chat-item-top"><span class="chat-item-name">${pin}${esc(nombre)}</span><span class="chat-item-hora">${esc(hora)}</span></div>
              <div class="chat-item-bottom"><span class="chat-item-preview">${esc(stageEmoji)} ${esc(prev || 'Sin mensajes')}</span>${unread > 0 ? `<span class="chat-unread">${unread > 9 ? '9+' : unread}</span>` : ''}<span class="chat-item-modo">${modo}</span></div>
            </div>
          </div>`;
        })
        .join('') || `<p class="chat-empty">${filtro ? 'Sin resultados.' : 'Sin conversaciones todavía.'}</p>`;
    listEl.querySelectorAll('[data-chat]').forEach((el) => {
      el.addEventListener('click', () => openChat(Number(el.dataset.chat)));
    });
    listEl.querySelectorAll('img[data-avatar]').forEach((img) => {
      img.addEventListener('error', () => {
        const box = img.closest('.chat-avatar');
        if (box) {
          box.classList.remove('has-img');
          box.classList.add('is-broken');
        }
        img.remove();
      });
    });
    // Actividad nueva en conversaciones NO abiertas: solo los mensajes
    // ENTRANTES (last_message_direction === 'INBOUND') suman al no-leido y
    // disparan notificacion.
    for (const c of chatState.conversations) {
      const last = c.last_message_at || '';
      const seen = chatState.lastSeenAt[c.id];
      if (chatState.conversationId === c.id) {
        chatState.lastSeenAt[c.id] = last;
        continue;
      }
      if (seen && last && last !== seen && c.last_message_direction === 'INBOUND') {
        chatState.unread[c.id] = (chatState.unread[c.id] || 0) + 1;
        notifyIncomingMessage(
          c.last_message_preview || 'Nuevo mensaje',
          `Mensaje de ${chatNombre(c)}`,
          { conversationId: c.id }
        );
      }
      if (last) chatState.lastSeenAt[c.id] = last;
    }
    updateUnreadBadge();
    syncChatMode();
  } catch (err) {
    if (err && err.status === 409) {
      handleChatSessionConflict();
      return;
    }
    if (!waConnected) return;
    listEl.innerHTML = `<p class="chat-empty">Error: ${esc(err.message)}</p>`;
  }
}

// Refleja el modo de atencion del cliente abierto (customers.ai_paused) en el
// selector del chat, en la casilla del CRM y en el icono de la lista. Unica
// fuente de verdad: el cliente, no conversations.status.
function syncChatMode() {
  const conv = chatConv();
  const paused = !!(conv && conv.customer_ai_paused === true);
  const sel = document.getElementById('chat-mode');
  if (sel) {
    sel.disabled = !conv;
    sel.value = paused ? 'HUMAN' : 'AUTO';
  }
  const check = document.getElementById('crm-ai-paused');
  if (check) check.checked = paused;
  updateChatModeBadges();
}

// Actualiza solo el icono de modo de cada fila de la lista (sin reconstruirla).
function updateChatModeBadges() {
  const listEl = document.getElementById('chat-list');
  if (!listEl) return;
  chatState.conversations.forEach((c) => {
    const el = listEl.querySelector(`[data-chat="${c.id}"] .chat-item-modo`);
    if (!el) return;
    el.textContent = c.customer_ai_paused === true ? '🙋' : c.status === 'CLOSED' ? '✔️' : '';
  });
}

async function openChat(conversationId) {
  if (!waConnected) return;
  chatState.conversationId = conversationId;
  chatState.sinceId = 0; // recarga completa del historial
  chatState.hasMoreHistory = false;
  chatState.oldestTs = null;
  chatState.oldestId = null;
  chatState.loadingOlder = false;
  delete chatState.unread[conversationId];
  updateUnreadBadge();
  loadChatList();
  const conv =
    chatState.conversations.find((c) => c.id === conversationId) ||
    (chatState.activeConv && chatState.activeConv.id === conversationId ? chatState.activeConv : null);
  chatState.activeConv = conv || null;
  document.getElementById('chat-header').textContent = conv
    ? chatNombre(conv)
    : `Conversación ${conversationId}`;
  const sub = document.getElementById('chat-sub');
  sub.textContent = conv && conv.customer_phone ? `📱 ${conv.customer_phone}` : '';
  const container = document.getElementById('chat-messages');
  if (container) container.innerHTML = '<p class="chat-empty">Cargando mensajes…</p>';
  updateHistoryBar();
  syncChatMode();
  syncChatExtras();
  await refreshChatMessages();
}

async function refreshChatMessages() {
  if (!waConnected || !chatState.conversationId) return;
  const container = document.getElementById('chat-messages');
  if (!container) return;
  const conversationId = chatState.conversationId;
  try {
    if (chatState.sinceId === 0) {
      // Carga inicial del chat: ultimos 60 mensajes (paginado en el servidor)
      // con indicador de si existen mensajes anteriores.
      const data = await apiFetch(
        `/api/messages?conversation_id=${conversationId}&paged=1&limit=60`
      );
      if (!waConnected || chatState.conversationId !== conversationId) return;
      const items = Array.isArray(data) ? data : data && Array.isArray(data.items) ? data.items : [];
      chatState.hasMoreHistory =
        data && !Array.isArray(data) && typeof data === 'object'
          ? data.hasMore === true
          : items.length >= 60;
      chatState.oldestTs = items.length ? items[0].created_at || null : null;
      chatState.oldestId = items.length ? items[0].id || null : null;
      if (!items.length) {
        container.innerHTML = '<p class="chat-empty">Sin mensajes.</p>';
        updateHistoryBar();
        return;
      }
      container.innerHTML = items.map(chatBubbleHtml).join('');
      bindBubbleActions(container);
      container.scrollTop = container.scrollHeight;
      chatState.sinceId = items[items.length - 1].id;
      updateHistoryBar();
      return;
    }
    // Polling incremental: con since_id solo llegan los mensajes nuevos
    // (recupera lo perdido tras una desconexion consultando el historial
    // persistido, y la dedup por id evita repetidos).
    const fresh = await apiFetch(
      `/api/messages?conversation_id=${conversationId}&since_id=${chatState.sinceId}&limit=100`
    );
    if (!waConnected || chatState.conversationId !== conversationId) return;
    const messages = fresh || [];
    if (!messages.length) return;
    const yaVistos = new Set(
      Array.from(container.querySelectorAll('[data-msg]')).map((el) => Number(el.dataset.msg))
    );
    const nuevos = messages.filter((m) => !yaVistos.has(Number(m.id)));
    if (!nuevos.length) {
      chatState.sinceId = messages[messages.length - 1].id;
      return;
    }
    const cercaDelFinal = container.scrollHeight - container.scrollTop - container.clientHeight < 120;
    container.insertAdjacentHTML('beforeend', nuevos.map(chatBubbleHtml).join(''));
    bindBubbleActions(container);
    if (cercaDelFinal) container.scrollTop = container.scrollHeight;
    chatState.sinceId = messages[messages.length - 1].id;
    const conv = chatConv();
    for (const m of nuevos) {
      if (m.direction !== 'INBOUND') continue;
      const texto =
        m.content ||
        (['IMAGE', 'VIDEO', 'AUDIO', 'DOCUMENT', 'STICKER'].includes(m.media_kind)
          ? `📎 ${m.media_kind}`
          : 'Nuevo mensaje');
      notifyIncomingMessage(texto, `Mensaje de ${chatNombre(conv)}`, { conversationId });
    }
  } catch (err) {
    if (err && err.status === 409) {
      handleChatSessionConflict();
      return;
    }
    // Error de red momentaneo: el proximo tick reintenta (la BD es la fuente
    // de verdad, no se pierde nada).
    console.warn('chat refresh:', err.message);
  }
}

// Carga la pagina anterior del historial (mensajes mas viejos que el primero
// visible) sin perder la posicion de lectura.
async function loadOlderMessages() {
  if (!waConnected || !chatState.conversationId || chatState.loadingOlder || !chatState.hasMoreHistory) return;
  if (!chatState.oldestTs || !chatState.oldestId) return;
  const container = document.getElementById('chat-messages');
  if (!container) return;
  const conversationId = chatState.conversationId;
  chatState.loadingOlder = true;
  updateHistoryBar();
  try {
    const params = new URLSearchParams({
      conversation_id: String(conversationId),
      paged: '1',
      limit: '60',
      before_ts: String(chatState.oldestTs),
      before_id: String(chatState.oldestId),
    });
    const data = await apiFetch(`/api/messages?${params.toString()}`);
    if (!waConnected || chatState.conversationId !== conversationId) return;
    const items = Array.isArray(data) ? data : data && Array.isArray(data.items) ? data.items : [];
    const existing = new Set(
      Array.from(container.querySelectorAll('[data-msg]')).map((el) => Number(el.dataset.msg))
    );
    const older = items.filter((m) => !existing.has(Number(m.id)));
    const prevHeight = container.scrollHeight;
    const prevTop = container.scrollTop;
    if (older.length) {
      container.insertAdjacentHTML('afterbegin', older.map(chatBubbleHtml).join(''));
      bindBubbleActions(container);
      container.scrollTop = container.scrollHeight - prevHeight + prevTop;
    }
    if (items.length) {
      chatState.oldestTs = items[0].created_at || chatState.oldestTs;
      chatState.oldestId = items[0].id || chatState.oldestId;
    }
    chatState.hasMoreHistory =
      data && !Array.isArray(data) && typeof data === 'object'
        ? data.hasMore === true
        : items.length >= 60;
  } catch (err) {
    if (err && err.status === 409) {
      handleChatSessionConflict();
      return;
    }
    chatToast(`No se pudieron cargar los mensajes anteriores: ${err.message}`, 'error');
  } finally {
    chatState.loadingOlder = false;
    updateHistoryBar();
  }
}

// Ampliacion de imagenes del chat: overlay unico, se cierra con clic o ESC.
function ensureMediaLightbox() {
  let box = document.getElementById('media-lightbox');
  if (box) return box;
  box = document.createElement('div');
  box.id = 'media-lightbox';
  box.hidden = true;
  box.innerHTML = '<img alt="vista ampliada" />';
  box.addEventListener('click', () => {
    box.hidden = true;
    box.querySelector('img').src = '';
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') box.hidden = true;
  });
  document.body.appendChild(box);
  return box;
}

function openMediaLightbox(src) {
  const box = ensureMediaLightbox();
  box.querySelector('img').src = src;
  box.hidden = false;
}

// Peticion de reenvio para un "ver una vez": solo prepara el texto.
function askResend(subtype) {
  const input = document.getElementById('chat-input');
  if (!input) return;
  const noun = VIEW_ONCE_NOUNS[subtype] || VIEW_ONCE_NOUNS.OTHER;
  input.value = `Hola, me llegó tu ${noun} como «ver una vez» y por privacidad no se guarda aquí. ¿Me lo puedes reenviar como mensaje normal, por favor? Así queda en tu historial y lo reviso sin problema.`;
  input.focus();
  input.dispatchEvent(new Event('input'));
}

function bindBubbleActions(container) {
  container.querySelectorAll('[data-del-msg]').forEach((btn) => {
    if (btn.dataset.bound) return;
    btn.dataset.bound = '1';
    btn.addEventListener('click', () => deleteMessage(Number(btn.dataset.delMsg)));
  });
  // "Ver una vez": rellena el compositor con la peticion de reenvio. No se
  // envia sola: el operador revisa el texto y decide.
  container.querySelectorAll('[data-ask-resend]').forEach((btn) => {
    if (btn.dataset.bound) return;
    btn.dataset.bound = '1';
    btn.addEventListener('click', () => askResend(btn.dataset.subtype));
  });
  // Multimedia: indicador de carga, fallo claro con descarga alternativa y
  // ampliacion de imagenes. load/error no burbujean: se engancha directo.
  container.querySelectorAll('.media-wrap, .bubble-audio-wrap').forEach((wrap) => {
    if (wrap.dataset.mediaBound) return;
    wrap.dataset.mediaBound = '1';
    const row = wrap.closest('[data-msg]');
    const msgId = row ? Number(row.dataset.msg) : null;
    const el = wrap.querySelector('img, video, audio');
    if (!el) return;
    const done = () => wrap.classList.add('loaded');
    if (el.tagName === 'IMG' && el.complete) done();
    el.addEventListener('load', done);
    el.addEventListener('error', () => {
      // Primer error: reintentar una vez con cache-bust (por si el navegador
      // retuvo bytes corruptos o la red fallo). Solo si sigue fallando se
      // muestra "Archivo no disponible".
      if (!el.dataset.mediaRetried) {
        el.dataset.mediaRetried = '1';
        el.src = `${el.src}${el.src.includes('?') ? '&' : '?'}retry=${Date.now()}`;
        return;
      }
      wrap.classList.add('loaded');
      const dl = document.createElement('a');
      dl.className = 'media-dl media-dl-fail';
      if (msgId) {
        dl.href = `${API_BASE}/api/messages/${msgId}/media?token=${encodeURIComponent(getAuthToken())}&v=${MEDIA_VER}&download=1`;
        dl.download = '';
      }
      dl.textContent = 'Archivo no disponible';
      if (msgId) {
        const retry = document.createElement('a');
        retry.className = 'media-dl';
        retry.href = dl.href;
        retry.download = '';
        retry.textContent = 'Descargar';
        wrap.replaceChildren(dl, document.createTextNode(' '), retry);
      } else {
        wrap.replaceChildren(dl);
      }
    });
  });
  container.querySelectorAll('[data-zoom]').forEach((img) => {
    if (img.dataset.zoomBound) return;
    img.dataset.zoomBound = '1';
    img.addEventListener('click', () => openMediaLightbox(img.src));
  });
}

async function sendPanelMessage(text) {
  if (!waConnected || !chatState.conversationId || chatState.sending) return;
  chatState.sending = true;
  const input = document.getElementById('chat-input');
  const btn = document.querySelector('#chat-form button[type="submit"]');
  input.disabled = true;
  if (btn) btn.disabled = true;
  try {
    const message = await apiFetch('/api/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversation_id: chatState.conversationId, text }),
    });
    input.value = '';
    dismissChatAi();
    // El mensaje ya esta en WhatsApp: lo agrego al chat sin esperar al poll.
    appendOutgoingMessage(message);
    loadChatList();
  } catch (err) {
    if (err && err.status === 409) {
      handleChatSessionConflict();
      return;
    }
    alert(`No se pudo enviar: ${err.message}`);
  } finally {
    chatState.sending = false;
    input.disabled = !waConnected;
    if (btn) btn.disabled = !waConnected;
    if (waConnected) input.focus();
  }
}

// Respuesta SUGERIDA por la IA: se muestra en una caja aparte con
// Enviar/Descartar. Queda claro que es una propuesta, no un mensaje enviado.
function dismissChatAi() {
  const box = document.getElementById('chat-ai');
  if (box) box.hidden = true;
}

async function requestSuggestion() {
  if (!chatState.conversationId) return;
  const box = document.getElementById('chat-ai');
  box.hidden = false;
  box.innerHTML = '<p class="chat-empty">✨ Generando sugerencia...</p>';
  try {
    const r = await apiFetch(`/api/messages/suggestions?conversation_id=${chatState.conversationId}`);
    if (r.suggestion) {
      box.innerHTML = `<div class="chat-ai-label">✨ Respuesta sugerida (propuesta, no enviada)</div>
        <div class="chat-ai-text">${esc(r.suggestion)}</div>
        <div class="btn-row">
          <button class="btn" data-ai="send">Enviar</button>
          <button class="btn btn-secondary" data-ai="discard">Descartar</button>
        </div>`;
      box.querySelector('[data-ai="send"]').addEventListener('click', () => {
        document.getElementById('chat-input').value = r.suggestion;
        dismissChatAi();
        document.getElementById('chat-input').focus();
      });
      box.querySelector('[data-ai="discard"]').addEventListener('click', dismissChatAi);
    } else {
      box.innerHTML = `<p class="chat-empty">✨ ${esc(r.reason || 'No hay sugerencia disponible, intenta de nuevo.')}</p>`;
    }
  } catch (err) {
    box.innerHTML = `<p class="chat-empty">Error: ${esc(err.message)}</p>`;
  }
}

async function requestSummary() {
  if (!chatState.conversationId) return;
  const body = document.getElementById('chat-context-body');
  body.innerHTML = '<p class="chat-empty">📄 Resumiendo la conversacion...</p>';
  try {
    const r = await apiFetch(`/api/messages/summary?conversation_id=${chatState.conversationId}`);
    body.innerHTML = r.summary
      ? `<div class="chat-ctx-block"><strong>📄 Resumen</strong><p>${esc(r.summary)}</p></div>`
      : `<p class="chat-empty">📄 ${esc(r.reason || 'No hay resumen disponible, intenta de nuevo.')}</p>`;
  } catch (err) {
    body.innerHTML = `<p class="chat-empty">Error: ${esc(err.message)}</p>`;
  }
}

// Modo de atencion por contacto. Fuente unica: customers.ai_paused
// (false = AUTOMATICO / IA activa, true = HUMANO / IA en pausa).
// El selector del chat y la casilla del CRM llaman a esta misma funcion.
// Optimista: actualiza selector, casilla e icono de la lista al instante; si
// el backend falla, revierte y resincroniza con el servidor. Los overrides con
// secuencia evitan que una respuesta vieja del polling pise la eleccion.
async function setCustomerAiMode(customerId, paused) {
  if (!customerId) return;
  const wantPaused = paused === true;
  const prevConv =
    chatState.conversations.find((c) => c.customer_id === customerId) ||
    (chatState.activeConv && Number(chatState.activeConv.customer_id) === Number(customerId)
      ? chatState.activeConv
      : null);
  const previous = prevConv ? prevConv.customer_ai_paused === true : false;
  const seq = ++chatState.modeSeq;
  chatState.modeOverrides[customerId] = { paused: wantPaused, seq, pending: true };

  const applyLocal = (value) => {
    chatState.conversations.forEach((c) => {
      if (c.customer_id === customerId) c.customer_ai_paused = value;
    });
    if (chatState.activeConv && Number(chatState.activeConv.customer_id) === Number(customerId)) {
      chatState.activeConv.customer_ai_paused = value;
    }
    const cached = funnelCache.customers.find((c) => c.id === customerId);
    if (cached) cached.ai_paused = value;
    syncChatMode();
  };
  applyLocal(wantPaused);

  try {
    const updated = await apiFetch(`/api/customers/${customerId}`, {
      method: 'PUT',
      body: JSON.stringify({ ai_paused: wantPaused }),
    });
    const current = chatState.modeOverrides[customerId];
    if (!current || current.seq !== seq) return; // una eleccion mas nueva manda
    const confirmed =
      updated && updated.ai_paused !== undefined ? updated.ai_paused === true : wantPaused;
    chatState.modeOverrides[customerId] = { paused: confirmed, seq, pending: false };
    applyLocal(confirmed);
    loadChatList();
  } catch (err) {
    const current = chatState.modeOverrides[customerId];
    if (!current || current.seq !== seq) return;
    delete chatState.modeOverrides[customerId];
    applyLocal(previous);
    loadChatList();
    alert(`No se pudo cambiar el modo de atencion: ${err.message}`);
  }
}

async function changeChatMode(value) {
  const conv = chatConv();
  if (!conv || !conv.customer_id) return;
  await setCustomerAiMode(conv.customer_id, value === 'HUMAN');
}

// Cierre de conversacion (menu "Marcar como cerrada"): es ciclo de vida, no
// cambia el modo de atencion del cliente.
async function closeConversation() {
  const conv = chatConv();
  if (!conv) return;
  try {
    await apiFetch(`/api/conversations/${conv.id}`, {
      method: 'PUT',
      body: JSON.stringify({ status: 'CLOSED' }),
    });
    conv.status = 'CLOSED';
    loadChatList();
    syncChatMode();
  } catch (err) {
    alert(`No se pudo cerrar la conversacion: ${err.message}`);
  }
}

async function deleteMessage(id) {
  if (
    !window.confirm(
      '¿Borrar este mensaje del panel? Si fue enviado por el bot, también se intentará borrar en WhatsApp para todos.'
    )
  )
    return;
  try {
    const r = await apiFetch(`/api/messages/${id}`, { method: 'DELETE' });
    if (r.deletedFromPanel && r.whatsappRevoked) {
      alert('Borrado del panel y de WhatsApp ✅');
    } else if (r.deletedFromPanel) {
      alert(
        'Borrado del panel ✅\n\nNota: en WhatsApp no se pudo borrar porque la versión actual de Evolution API todavía no trae la ruta de borrado (delete for everyone). Quedará funcionando automáticamente en cuanto se actualice el servidor.'
      );
    }
    chatState.sinceId = 0; // recarga completa: el mensaje ya no existe
    await refreshChatMessages();
    loadChatList();
  } catch (err) {
    alert(err.message);
  }
}

// ---------------------------------------------------------------------
// Chat en vivo avanzado: adjuntos (documento, fotos/videos, camara, audio,
// contacto, encuesta, evento y sticker), llamadas y menu de "mas opciones".
// Todo lo que se envia desde aqui pasa por el backend, que lo manda a
// WhatsApp y lo registra como mensaje OUTBOUND (con su estado real).
// ---------------------------------------------------------------------
const MAX_CHAT_FILE_BYTES = 3 * 1024 * 1024; // 3 MB (base64 -> ~4 MB)
let cameraStream = null;

function chatConv() {
  const direct = chatState.conversations.find((c) => c.id === chatState.conversationId);
  if (direct) return direct;
  if (chatState.activeConv && chatState.activeConv.id === chatState.conversationId) {
    return chatState.activeConv;
  }
  return null;
}

function chatToast(message, type = 'success') {
  const t = document.getElementById('toast');
  if (!t) {
    console.log(message);
    return;
  }
  t.textContent = message;
  t.className = `toast ${type}`;
  clearTimeout(chatToast._timer);
  chatToast._timer = setTimeout(() => t.classList.add('hidden'), 3600);
}

// Cierra los menus flotantes (adjuntos y mas opciones).
function closeChatMenus() {
  const attach = document.getElementById('attach-menu');
  const more = document.getElementById('chat-more-menu');
  if (attach) attach.hidden = true;
  if (more) more.hidden = true;
}

function toggleChatMenu(id) {
  const el = document.getElementById(id);
  if (!el) return;
  const willOpen = el.hidden;
  closeChatMenus();
  el.hidden = !willOpen;
}

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('No se pudo leer el archivo'));
    reader.readAsDataURL(file);
  });
}

// Un sticker de WhatsApp debe ser WEBP: si el operador elige un JPG/PNG se
// convierte aqui mismo (canvas) antes de enviarlo.
async function toStickerWebp(file) {
  const bitmap = await createImageBitmap(file);
  const max = 512;
  const scale = Math.min(1, max / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/webp', 0.9));
  if (!blob) throw new Error('No se pudo convertir la imagen a sticker');
  return new File([blob], 'sticker.webp', { type: 'image/webp' });
}

// Pinta un mensaje ya enviado sin esperar al poll de 5 s.
function appendOutgoingMessage(message) {
  const container = document.getElementById('chat-messages');
  if (!container || !message || !message.id) return;
  const yaVisto = Array.from(container.querySelectorAll('[data-msg]')).some(
    (el) => Number(el.dataset.msg) === message.id
  );
  if (yaVisto) return;
  const vacio = container.querySelector('.chat-empty');
  if (vacio) vacio.remove();
  container.insertAdjacentHTML('beforeend', chatBubbleHtml(message));
  bindBubbleActions(container);
  container.scrollTop = container.scrollHeight;
  if (message.id > chatState.sinceId) chatState.sinceId = message.id;
}

// Envia un archivo como adjunto del chat (base64 dentro del JSON).
async function uploadChatFile(file, kind, caption = '') {
  if (!chatState.conversationId) return chatToast('Elige una conversacion primero', 'error');
  if (!file) return;
  if (file.size > MAX_CHAT_FILE_BYTES) {
    return chatToast('El archivo supera 3 MB. Comprime el archivo o envia un enlace.', 'error');
  }
  try {
    let finalFile = file;
    let finalKind = kind;
    if (kind === 'sticker') {
      finalFile = await toStickerWebp(file);
      finalKind = 'sticker';
    }
    const data = await readFileAsBase64(finalFile);
    chatToast('Enviando archivo...', 'success');
    const message = await apiFetch('/api/messages/media', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        conversation_id: chatState.conversationId,
        kind: finalKind,
        filename: finalFile.name,
        mimetype: finalFile.type || 'application/octet-stream',
        caption: caption || '',
        data,
      }),
    });
    appendOutgoingMessage(message);
    chatToast('Archivo enviado ✅');
    loadChatList();
  } catch (err) {
    chatToast(`No se pudo enviar: ${err.message}`, 'error');
  }
}

// Toma el texto escrito como pie de foto (si hay) y limpia el compositor.
function takeChatCaption() {
  const input = document.getElementById('chat-input');
  const caption = input ? input.value.trim() : '';
  if (input && caption) input.value = '';
  return caption;
}

function chatDigits(value) {
  return String(value || '').replace(/\D/g, '');
}

// ---------------------------------------------------------------------
// Camara (solo foto: getUserMedia + canvas -> JPEG)
// ---------------------------------------------------------------------
async function openChatCamera() {
  const modal = document.getElementById('modal-chat-camera');
  const video = document.getElementById('chat-camera-video');
  const note = document.getElementById('chat-camera-note');
  if (!modal || !video) return;
  modal.classList.remove('hidden');
  if (note) note.textContent = 'Pidiendo permiso a la camara...';
  try {
    cameraStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user' }, audio: false });
    video.srcObject = cameraStream;
    if (note) note.textContent = 'Toma una foto y enviala como imagen.';
  } catch (err) {
    if (note) note.textContent = `No se pudo abrir la camara: ${err.message}. Puedes usar "Fotos y videos".`;
  }
}

function stopChatCamera() {
  if (cameraStream) {
    cameraStream.getTracks().forEach((track) => track.stop());
    cameraStream = null;
  }
  const video = document.getElementById('chat-camera-video');
  if (video) video.srcObject = null;
}

async function captureChatPhoto() {
  const video = document.getElementById('chat-camera-video');
  if (!video || !video.videoWidth) return chatToast('La camara todavia no esta lista', 'error');
  const canvas = document.createElement('canvas');
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  canvas.getContext('2d').drawImage(video, 0, 0);
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.9));
  if (!blob) return chatToast('No se pudo tomar la foto', 'error');
  const file = new File([blob], `camara-${Date.now()}.jpg`, { type: 'image/jpeg' });
  const modal = document.getElementById('modal-chat-camera');
  if (modal) modal.classList.add('hidden');
  stopChatCamera();
  await uploadChatFile(file, 'image', takeChatCaption());
}

// ---------------------------------------------------------------------
// Llamadas: WhatsApp no permite iniciar llamadas desde la API/panel; el
// modal muestra el numero y abre WhatsApp para llamar desde el telefono.
// ---------------------------------------------------------------------
function openCallModal(isVideo = false) {
  const conv = chatConv();
  if (!conv) return chatToast('Elige una conversacion primero', 'error');
  const phone = chatDigits(conv.customer_phone || conv.customer_remote_jid);
  if (!phone) return chatToast('Este cliente no tiene un telefono valido', 'error');

  const nombre = chatNombre(conv);
  const initials = nombre
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0].toUpperCase())
    .join('');
  const avatar = document.getElementById('call-avatar');
  const nameEl = document.getElementById('call-name');
  const phoneEl = document.getElementById('call-phone');
  const link = document.getElementById('call-wa-link');
  if (avatar) avatar.textContent = initials || 'WA';
  if (nameEl) nameEl.textContent = nombre;
  if (phoneEl) phoneEl.textContent = `+${phone}`;
  if (link) link.href = `https://wa.me/${phone}`;

  const modal = document.getElementById('modal-call');
  if (modal) modal.classList.remove('hidden');
  if (isVideo) {
    chatToast('WhatsApp no permite iniciar videollamadas desde el panel. Abre WhatsApp y toca 🎥.', 'error');
  }
}

// ---------------------------------------------------------------------
// Menu de "mas opciones" (⋮)
// ---------------------------------------------------------------------
function chatMutedMap() {
  try {
    return JSON.parse(localStorage.getItem('wa_chat_muted') || '{}') || {};
  } catch (err) {
    return {};
  }
}

function toggleChatMuted() {
  if (!chatState.conversationId) return;
  const map = chatMutedMap();
  const id = String(chatState.conversationId);
  map[id] = !map[id];
  try {
    localStorage.setItem('wa_chat_muted', JSON.stringify(map));
  } catch (err) {
    /* almacenamiento lleno o bloqueado: no es critico */
  }
  syncMuteLabel();
  chatToast(map[id] ? 'Notificaciones silenciadas para este chat' : 'Notificaciones activadas');
}

function syncMuteLabel() {
  const btn = document.querySelector('#chat-more-menu [data-more="silenciar"]');
  if (!btn) return;
  const muted = !!chatMutedMap()[String(chatState.conversationId)];
  btn.textContent = muted ? '🔔 Activar notificaciones' : '🔕 Silenciar notificaciones';
}

function findInChat() {
  const q = window.prompt('Buscar en esta conversacion:');
  if (!q || !q.trim()) return;
  const needle = q.trim().toLowerCase();
  const bubbles = Array.from(document.querySelectorAll('#chat-messages .bubble'));
  const hit = bubbles.find((b) => b.textContent.toLowerCase().includes(needle));
  if (!hit) return chatToast('No se encontro ese texto en la conversacion', 'error');
  hit.scrollIntoView({ block: 'center', behavior: 'smooth' });
  hit.classList.add('bubble-flash');
  setTimeout(() => hit.classList.remove('bubble-flash'), 1800);
}

function exportChat() {
  const rows = Array.from(document.querySelectorAll('#chat-messages .chat-row'));
  if (!rows.length) return chatToast('No hay mensajes para exportar', 'error');
  const conv = chatConv();
  const lines = rows.map((row) => {
    const meta = row.querySelector('.bubble-meta');
    const hora = meta ? String(meta.textContent || '').trim().split(' ')[0] : '';
    const quien = row.classList.contains('out') ? 'Yo' : chatNombre(conv);
    const texto = String(row.querySelector('.bubble')?.innerText || '')
      .replace(/\s+/g, ' ')
      .trim();
    return `[${hora}] ${quien}: ${texto}`;
  });
  const header = `Conversacion con ${chatNombre(conv)}\nTelefono: ${(conv && conv.customer_phone) || '-'}\n\n`;
  const blob = new Blob([header + lines.join('\n')], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `conversacion-${chatState.conversationId}.txt`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
  chatToast('Conversacion exportada ✅');
}

async function blockChatCustomer() {
  const conv = chatConv();
  if (!conv) return;
  if (!window.confirm(`¿Bloquear a ${chatNombre(conv)}? La IA dejara de responderle.`)) return;
  try {
    await apiFetch(`/api/customers/${conv.customer_id}`, {
      method: 'PUT',
      body: JSON.stringify({ status: 'BLOCKED' }),
    });
    chatToast('Cliente bloqueado ✅');
    loadChatList();
  } catch (err) {
    chatToast(`No se pudo bloquear: ${err.message}`, 'error');
  }
}

async function clearChat() {
  if (!chatState.conversationId) return;
  if (!window.confirm('¿Vaciar el chat? Se borra el historial de este panel (no de WhatsApp).')) return;
  try {
    const r = await apiFetch(`/api/messages?conversation_id=${chatState.conversationId}`, {
      method: 'DELETE',
    });
    chatState.sinceId = 0;
    const container = document.getElementById('chat-messages');
    if (container) container.innerHTML = '<p class="chat-empty">Sin mensajes.</p>';
    chatToast(`Chat vaciado (${r.deleted || 0} mensajes)`);
    loadChatList();
  } catch (err) {
    chatToast(`No se pudo vaciar: ${err.message}`, 'error');
  }
}

// Envia contacto/encuesta/evento desde sus modales.
async function submitChatContact(e) {
  e.preventDefault();
  if (!chatState.conversationId) return;
  const name = document.getElementById('chat-contact-name').value.trim();
  const phone = document.getElementById('chat-contact-phone').value.trim();
  try {
    const message = await apiFetch('/api/messages/contact', {
      method: 'POST',
      body: JSON.stringify({ conversation_id: chatState.conversationId, name, phone }),
    });
    appendOutgoingMessage(message);
    document.getElementById('modal-chat-contact').classList.add('hidden');
    document.getElementById('form-chat-contact').reset();
    chatToast('Contacto enviado ✅');
  } catch (err) {
    chatToast(`No se pudo enviar: ${err.message}`, 'error');
  }
}

async function submitChatPoll(e) {
  e.preventDefault();
  if (!chatState.conversationId) return;
  const question = document.getElementById('chat-poll-question').value.trim();
  const options = ['chat-poll-opt1', 'chat-poll-opt2', 'chat-poll-opt3', 'chat-poll-opt4']
    .map((id) => document.getElementById(id).value.trim())
    .filter(Boolean);
  try {
    const message = await apiFetch('/api/messages/poll', {
      method: 'POST',
      body: JSON.stringify({ conversation_id: chatState.conversationId, question, options }),
    });
    appendOutgoingMessage(message);
    document.getElementById('modal-chat-poll').classList.add('hidden');
    document.getElementById('form-chat-poll').reset();
    chatToast('Encuesta enviada ✅');
  } catch (err) {
    chatToast(`No se pudo enviar: ${err.message}`, 'error');
  }
}

async function submitChatEvent(e) {
  e.preventDefault();
  if (!chatState.conversationId) return;
  const name = document.getElementById('chat-event-name').value.trim();
  const start = document.getElementById('chat-event-start').value;
  const location = document.getElementById('chat-event-location').value.trim();
  const description = document.getElementById('chat-event-desc').value.trim();
  try {
    const message = await apiFetch('/api/messages/event', {
      method: 'POST',
      body: JSON.stringify({
        conversation_id: chatState.conversationId,
        name,
        start_time: start,
        location,
        description,
      }),
    });
    appendOutgoingMessage(message);
    document.getElementById('modal-chat-event').classList.add('hidden');
    document.getElementById('form-chat-event').reset();
    chatToast('Evento enviado ✅');
  } catch (err) {
    chatToast(`No se pudo enviar: ${err.message}`, 'error');
  }
}

function bindChatExtras() {
  // Boton de adjuntar y menu de 8 opciones.
  const btnAttach = document.getElementById('btn-attach');
  if (btnAttach) {
    btnAttach.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleChatMenu('attach-menu');
    });
  }
  const attachMenu = document.getElementById('attach-menu');
  if (attachMenu) {
    attachMenu.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-attach]');
      if (!btn) return;
      closeChatMenus();
      const action = btn.dataset.attach;
      if (action === 'document') document.getElementById('file-document').click();
      else if (action === 'media') document.getElementById('file-media').click();
      else if (action === 'audio') document.getElementById('file-audio').click();
      else if (action === 'sticker') document.getElementById('file-sticker').click();
      else if (action === 'camera') openChatCamera();
      else if (action === 'contact') document.getElementById('modal-chat-contact').classList.remove('hidden');
      else if (action === 'poll') document.getElementById('modal-chat-poll').classList.remove('hidden');
      else if (action === 'event') document.getElementById('modal-chat-event').classList.remove('hidden');
    });
  }

  // Archivos ocultos: el tipo real se deduce del archivo elegido.
  const fileDoc = document.getElementById('file-document');
  if (fileDoc) {
    fileDoc.addEventListener('change', async () => {
      const file = fileDoc.files && fileDoc.files[0];
      fileDoc.value = '';
      if (file) await uploadChatFile(file, 'document', takeChatCaption());
    });
  }
  const fileMedia = document.getElementById('file-media');
  if (fileMedia) {
    fileMedia.addEventListener('change', async () => {
      const file = fileMedia.files && fileMedia.files[0];
      fileMedia.value = '';
      if (!file) return;
      const kind = String(file.type || '').startsWith('video') ? 'video' : 'image';
      await uploadChatFile(file, kind, takeChatCaption());
    });
  }
  const fileAudio = document.getElementById('file-audio');
  if (fileAudio) {
    fileAudio.addEventListener('change', async () => {
      const file = fileAudio.files && fileAudio.files[0];
      fileAudio.value = '';
      if (file) await uploadChatFile(file, 'audio', '');
    });
  }
  const fileSticker = document.getElementById('file-sticker');
  if (fileSticker) {
    fileSticker.addEventListener('change', async () => {
      const file = fileSticker.files && fileSticker.files[0];
      fileSticker.value = '';
      if (file) await uploadChatFile(file, 'sticker', '');
    });
  }

  // Boton de camara y captura de foto.
  const shot = document.getElementById('chat-camera-shot');
  if (shot) shot.addEventListener('click', captureChatPhoto);
  const cameraModal = document.getElementById('modal-chat-camera');
  if (cameraModal) {
    // Cerrar por la X, por Cancelar o clic fuera: apagar la camara siempre.
    new MutationObserver(() => {
      if (cameraModal.classList.contains('hidden')) stopChatCamera();
    }).observe(cameraModal, { attributes: true, attributeFilter: ['class'] });
  }

  // Llamada y videollamada.
  const btnCall = document.getElementById('btn-call');
  if (btnCall) btnCall.addEventListener('click', () => openCallModal(false));
  const btnVideoCall = document.getElementById('btn-video-call');
  if (btnVideoCall) btnVideoCall.addEventListener('click', () => openCallModal(true));
  const callVideo = document.getElementById('call-video');
  if (callVideo) {
    callVideo.addEventListener('click', () => {
      const link = document.getElementById('call-wa-link');
      if (link) window.open(link.href, '_blank', 'noopener');
      chatToast('WhatsApp no permite iniciar videollamadas desde el panel: toca 🎥 dentro del chat.', 'error');
    });
  }
  const callCopy = document.getElementById('call-copy');
  if (callCopy) {
    callCopy.addEventListener('click', async () => {
      const phone = chatDigits(document.getElementById('call-phone').textContent);
      try {
        await navigator.clipboard.writeText(`+${phone}`);
        chatToast('Numero copiado ✅');
      } catch (err) {
        chatToast('No se pudo copiar el numero', 'error');
      }
    });
  }

  // Menu de 3 puntos.
  const btnMore = document.getElementById('btn-chat-more');
  if (btnMore) {
    btnMore.addEventListener('click', (e) => {
      e.stopPropagation();
      syncMuteLabel();
      toggleChatMenu('chat-more-menu');
    });
  }
  const moreMenu = document.getElementById('chat-more-menu');
  if (moreMenu) {
    moreMenu.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-more]');
      if (!btn) return;
      closeChatMenus();
      const conv = chatConv();
      const action = btn.dataset.more;
      if (action === 'ficha') {
        if (!conv) return chatToast('Elige una conversacion primero', 'error');
        const tab = document.querySelector('.tab-btn[data-tab="tab-customers"]');
        if (tab) tab.click();
        const search = document.getElementById('cust-search');
        if (search) {
          search.value = conv.customer_phone || chatNombre(conv);
          search.dispatchEvent(new Event('input', { bubbles: true }));
        }
      } else if (action === 'buscar') {
        findInChat();
      } else if (action === 'silenciar') {
        toggleChatMuted();
      } else if (action === 'exportar') {
        exportChat();
      } else if (action === 'cerrar') {
        closeConversation();
      } else if (action === 'bloquear') {
        blockChatCustomer();
      } else if (action === 'vaciar') {
        clearChat();
      }
    });
  }

  // Clic fuera de los menus flotantes / tecla Escape.
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.chat-more-wrap') && !e.target.closest('.chat-attach-wrap')) closeChatMenus();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeChatMenus();
  });

  // Formularios de los modales de contacto/encuesta/evento.
  const formContact = document.getElementById('form-chat-contact');
  if (formContact) formContact.addEventListener('submit', submitChatContact);
  const formPoll = document.getElementById('form-chat-poll');
  if (formPoll) formPoll.addEventListener('submit', submitChatPoll);
  const formEvent = document.getElementById('form-chat-event');
  if (formEvent) formEvent.addEventListener('submit', submitChatEvent);
}

// Eventos del chat (una sola vez: los elementos son fijos, no se re-crean).
(function initChatEvents() {
  const search = document.getElementById('chat-search');
  if (search) {
    // Busqueda en el servidor con debounce (300 ms) para no disparar una
    // peticion por cada tecla.
    let searchTimer = null;
    search.addEventListener('input', () => {
      chatState.filter = search.value;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => loadChatList(), 300);
    });
  }
  const btnOlder = document.getElementById('chat-load-older');
  if (btnOlder) btnOlder.addEventListener('click', loadOlderMessages);
  const form = document.getElementById('chat-form');
  if (form) {
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const text = document.getElementById('chat-input').value.trim();
      if (text) sendPanelMessage(text);
    });
  }
  const mode = document.getElementById('chat-mode');
  if (mode) mode.addEventListener('change', () => changeChatMode(mode.value));
  const stage = document.getElementById('chat-stage');
  if (stage) {
    stage.addEventListener('change', () => {
      const conv = chatConv();
      if (conv) setCustomerStage(conv.customer_id, stage.value);
    });
  }
  const btnPin = document.getElementById('btn-pin');
  if (btnPin) btnPin.addEventListener('click', togglePin);
  const btnSuggest = document.getElementById('btn-suggest');
  if (btnSuggest) btnSuggest.addEventListener('click', requestSuggestion);
  const btnSummary = document.getElementById('btn-summary');
  if (btnSummary) btnSummary.addEventListener('click', requestSummary);
  bindChatExtras();
})();

// Cargar el chat al abrir la pestaña, y refrescarlo mientras esté visible.
document.querySelectorAll('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    // Al abrir la pestaña solo se consultan chats si hay una sesion conectada.
    if (btn.dataset.tab === 'tab-chat' && waConnected) {
      ensureNotificationPermission();
      loadChatList();
      loadQuickReplies();
      refreshChatMessages();
    }
  });
});

setInterval(() => {
  const tab = document.getElementById('tab-chat');
  if (!tab || tab.classList.contains('hidden')) return;
  // Estado de conexion de WhatsApp reflejado en la barra del chat.
  updateChatConnUi();
  // Sin sesion activa no se consulta lista, mensajes ni ticks.
  if (!waConnected) return;
  chatState.tick += 1;
  if (chatState.tick % 2 === 1) loadChatList();
  refreshChatMessages();
  // Ticks (enviado/entregado/leido): se actualizan sin recargar el historial.
  refreshChatStatuses();
}, 5000);

// ---------------------------------------------------------------------
// Suite de ventas (inspirado en los CRM tipo Kanban, hecho en el panel
// propio): embudo de etapas, tarjeta CRM del chat (notas + pausa de IA +
// seguimientos), respuestas rapidas en 1 clic y conversaciones ancladas.
// ---------------------------------------------------------------------
const FUNNEL_STAGES = ['NUEVO', 'NEGOCIANDO', 'CERRADO'];
const STAGE_LABEL = { NUEVO: '🆕 Nuevo', NEGOCIANDO: '🤝 Negociando', CERRADO: '🏆 Cerrado' };

// Cambia la etapa de un cliente (desde la tabla, la tarjeta o el embudo).
async function setCustomerStage(customerId, stage) {
  if (!FUNNEL_STAGES.includes(stage)) return;
  try {
    await apiFetch(`/api/customers/${customerId}`, {
      method: 'PUT',
      body: JSON.stringify({ funnel_stage: stage }),
    });
    const conv = chatState.conversations.find((c) => c.customer_id === customerId);
    if (conv) conv.customer_funnel_stage = stage;
    if (chatState.activeConv && Number(chatState.activeConv.customer_id) === Number(customerId)) {
      chatState.activeConv.customer_funnel_stage = stage;
    }
    const cached = funnelCache.customers.find((c) => c.id === customerId);
    if (cached) cached.funnel_stage = stage;
    syncChatExtras();
    renderFunnelBoardFromCache();
  } catch (err) {
    alert(`No se pudo cambiar la etapa: ${err.message}`);
    loadCustomers();
  }
}

// Tabla con etapas por cliente (fuente: la ultima carga de contactos).
const funnelCache = { customers: [] };

async function setCustomerStageAndReload(customerId, stage) {
  await setCustomerStage(customerId, stage);
  const c = funnelCache.customers.find((x) => x.id === customerId);
  if (c) c.funnel_stage = stage;
  renderFunnelBoard(funnelCache.customers);
}

function renderFunnelBoard(customers) {
  funnelCache.customers = customers || funnelCache.customers;
  renderFunnelBoardFromCache();
}

function renderFunnelBoardFromCache() {
  const board = document.getElementById('funnel-board');
  if (!board) return;
  const cols = FUNNEL_STAGES.map((stage) => {
    const list = funnelCache.customers.filter((c) => (c.funnel_stage || 'NUEVO') === stage);
    const cards = list
      .map(
        (c) => `<div class="funnel-card">
          <div class="funnel-card-name">${esc(c.name || c.phone)}</div>
          <div class="funnel-card-sub mono">${esc(c.phone)}</div>
          <select class="stage-mini" data-funnel-move="${esc(c.id)}" title="Cambiar etapa">
            ${FUNNEL_STAGES.map((s) => `<option value="${s}"${(c.funnel_stage || 'NUEVO') === s ? ' selected' : ''}>${STAGE_LABEL[s]}</option>`).join('')}
          </select>
        </div>`
      )
      .join('');
    return `<div class="funnel-col funnel-col-${stage.toLowerCase()}">
      <div class="funnel-col-head"><span>${STAGE_LABEL[stage]}</span><span class="funnel-count mono">${list.length}</span></div>
      <div class="funnel-col-body">${cards || '<p class="chat-empty">—</p>'}</div>
    </div>`;
  });
  board.innerHTML = `<div class="funnel-grid">${cols.join('')}</div>`;
  board.querySelectorAll('[data-funnel-move]').forEach((sel) => {
    sel.addEventListener('change', () => {
      setCustomerStageAndReload(Number(sel.dataset.funnelMove), sel.value);
    });
  });
}

// Toast liviano del embudo (usa el toast global de pro.js si existe).
function toastFunnel(msg) {
  const t = document.getElementById('toast');
  if (!t || t.classList.contains('hidden')) return;
  t.textContent = msg;
}

// ---------------------------------------------------------------------
// Tarjeta CRM del chat: etapa, pausa de IA, notas y seguimientos del
// cliente de la conversacion abierta. Vive en la columna del asistente.
// ---------------------------------------------------------------------
let crmCustomerId = null;

function syncChatExtras() {
  const conv = chatConv();
  const stageSel = document.getElementById('chat-stage');
  const btnPin = document.getElementById('btn-pin');
  if (stageSel) {
    stageSel.disabled = !conv;
    stageSel.value = (conv && conv.customer_funnel_stage) || 'NUEVO';
  }
  if (btnPin) {
    btnPin.disabled = !conv;
    btnPin.textContent = conv && conv.pinned ? '📍' : '📌';
    btnPin.title = conv && conv.pinned ? 'Quitar anclaje' : 'Anclar arriba en la bandeja';
  }
  renderCrmCard(conv);
  syncChatMode();
}

function crmDefaultWhen() {
  const d = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function renderCrmCard(conv) {
  const card = document.getElementById('chat-crm-card');
  if (!card) return;
  if (!conv) {
    crmCustomerId = null;
    card.innerHTML = '<p class="chat-empty">Elige una conversacion.</p>';
    return;
  }
  crmCustomerId = conv.customer_id;
  const paused = conv.customer_ai_paused === true;
  card.innerHTML = `
    <div class="crm-title">👤 CRM del cliente</div>
    <label class="crm-label">Etapa</label>
    <select id="crm-stage" class="stage-mini">
      ${FUNNEL_STAGES.map((s) => `<option value="${s}"${(conv.customer_funnel_stage || 'NUEVO') === s ? ' selected' : ''}>${STAGE_LABEL[s]}</option>`).join('')}
    </select>
    <label class="crm-check"><input type="checkbox" id="crm-ai-paused"${paused ? ' checked' : ''} /> Pausar IA para este cliente (atención 100% humana)</label>
    <label class="crm-label">Notas</label>
    <textarea id="crm-notes" rows="3" maxlength="4000" placeholder="Notas del cliente (lo que pide, presupuesto...)">${esc(conv.customer_notes || '')}</textarea>
    <button id="crm-notes-save" class="btn btn-secondary crm-btn">💾 Guardar notas</button>
    <div class="crm-sep"></div>
    <label class="crm-label">⏰ Seguimiento</label>
    <input type="datetime-local" id="crm-fu-when" value="${crmDefaultWhen()}" />
    <input type="text" id="crm-fu-note" placeholder="ej. Llamarle a las 10am" maxlength="200" />
    <button id="crm-fu-add" class="btn btn-primary crm-btn">＋ Crear recordatorio</button>
    <div id="crm-fu-list"><p class="chat-empty">Cargando seguimientos...</p></div>`;

  card.querySelector('#crm-stage').addEventListener('change', (e) => {
    setCustomerStage(crmCustomerId, e.target.value);
  });
  card.querySelector('#crm-ai-paused').addEventListener('change', (e) => {
    setCustomerAiMode(crmCustomerId, e.target.checked === true);
  });
  card.querySelector('#crm-notes-save').addEventListener('click', async () => {
    const val = card.querySelector('#crm-notes').value;
    try {
      await apiFetch(`/api/customers/${crmCustomerId}`, {
        method: 'PUT',
        body: JSON.stringify({ notes: val }),
      });
      conv.customer_notes = val;
      loadChatList();
    } catch (err) {
      alert(`No se pudieron guardar las notas: ${err.message}`);
    }
  });
  card.querySelector('#crm-fu-add').addEventListener('click', async () => {
    const when = card.querySelector('#crm-fu-when').value;
    const note = card.querySelector('#crm-fu-note').value.trim();
    if (!when) return alert('Elige fecha y hora del recordatorio');
    try {
      await apiFetch('/api/follow-ups', {
        method: 'POST',
        body: JSON.stringify({
          customerId: crmCustomerId,
          conversationId: conv.id,
          remindAt: when,
          note: note || null,
        }),
      });
      card.querySelector('#crm-fu-note').value = '';
      loadFollowUps(crmCustomerId);
    } catch (err) {
      alert(`No se pudo crear el seguimiento: ${err.message}`);
    }
  });
  loadFollowUps(crmCustomerId);
}

async function loadFollowUps(customerId) {
  const listEl = document.getElementById('crm-fu-list');
  if (!listEl || crmCustomerId !== customerId) return;
  try {
    const items = await apiFetch(`/api/follow-ups?customer_id=${customerId}`);
    const pend = (items || []).filter((f) => !f.done);
    if (!pend.length) {
      listEl.innerHTML = '<p class="chat-empty">Sin seguimientos pendientes.</p>';
      return;
    }
    const vencido = (f) => new Date(f.remind_at).getTime() < Date.now();
    listEl.innerHTML = pend
      .map(
        (f) => `<div class="crm-fu${vencido(f) ? ' overdue' : ''}">
          <div class="crm-fu-text"><strong class="mono">${esc(fmtDate(f.remind_at))}</strong>${vencido(f) ? ' <span class="crm-fu-flag">vencido</span>' : ''}${f.note ? `<span>${esc(f.note)}</span>` : ''}</div>
          <div class="crm-fu-actions">
            <button class="crm-fu-btn" data-fu-done="${esc(f.id)}" title="Marcar hecho">✔️</button>
            <button class="crm-fu-btn" data-fu-del="${esc(f.id)}" title="Eliminar">🗑️</button>
          </div>
        </div>`
      )
      .join('');
    listEl.querySelectorAll('[data-fu-done]').forEach((b) =>
      b.addEventListener('click', async () => {
        await apiFetch(`/api/follow-ups/${b.dataset.fuDone}/done`, { method: 'PATCH' });
        loadFollowUps(customerId);
      })
    );
    listEl.querySelectorAll('[data-fu-del]').forEach((b) =>
      b.addEventListener('click', async () => {
        await apiFetch(`/api/follow-ups/${b.dataset.fuDel}`, { method: 'DELETE' });
        loadFollowUps(customerId);
      })
    );
  } catch (err) {
    listEl.innerHTML = `<p class="chat-empty">Error: ${esc(err.message)}</p>`;
  }
}

// ---------------------------------------------------------------------
// Respuestas rapidas en 1 clic (usa las plantillas existentes). Chip ->
// inserta el texto en el input con {{nombre}} ya reemplazado; el dueño
// revisa y envia. Nada se envia solo.
// ---------------------------------------------------------------------
let quickRepliesLoaded = false;

async function loadQuickReplies() {
  const bar = document.getElementById('quick-replies');
  if (!bar || quickRepliesLoaded) return;
  try {
    const templates = await apiFetch('/api/templates');
    const usable = (templates || []).filter((t) => t.body && String(t.body).trim());
    if (!usable.length) {
      bar.hidden = true;
      return;
    }
    bar.hidden = false;
    bar.innerHTML = usable
      .slice(0, 12)
      .map(
        (t, i) =>
          `<button type="button" class="qr-chip" data-qr="${i}" title="${esc(t.body)}">${esc(t.title || t.name)}</button>`
      )
      .join('');
    bar.dataset.bodies = JSON.stringify(usable.slice(0, 12).map((t) => t.body));
    bar.querySelectorAll('[data-qr]').forEach((chip) => {
      chip.addEventListener('click', () => {
        const bodies = JSON.parse(bar.dataset.bodies || '[]');
        const raw = bodies[Number(chip.dataset.qr)] || '';
        const conv = chatConv();
        const nombre = String((conv && conv.customer_name) || '').split(/\s+/)[0] || '';
        const input = document.getElementById('chat-input');
        input.value = raw.replace(/\{\{\s*nombre\s*\}\}/gi, nombre);
        input.focus();
      });
    });
    quickRepliesLoaded = true;
  } catch (err) {
    bar.hidden = true;
  }
}

// ---------------------------------------------------------------------
// Anclar / desanclar la conversacion abierta (queda primera en bandeja).
// ---------------------------------------------------------------------
async function togglePin() {
  const conv = chatConv();
  if (!conv) return;
  try {
    await apiFetch(`/api/conversations/${conv.id}`, {
      method: 'PUT',
      body: JSON.stringify({ pinned: !conv.pinned }),
    });
    conv.pinned = !conv.pinned;
    loadChatList();
    syncChatExtras();
  } catch (err) {
    alert(`No se pudo anclar: ${err.message}`);
  }
}

// ---------------------------------------------------------------------
// Catalogo de productos (pestaña Catálogo): CRUD real contra la tabla
// `products`, la misma que la IA consulta para responder precios/stock.
// ---------------------------------------------------------------------
const productsState = {
  items: [],
  editingId: null,
  filter: '',
  imageDraft: null,
  page: 1,
  pageSize: 10,
  total: 0,
  totalPages: 1,
};

// Convierte un archivo de imagen en una miniatura JPEG liviana (data URL)
// para guardarla dentro del catalogo sin depender de un servicio externo.
function readImageAsDataUrl(file, maxSide = 640, quality = 0.72) {
  return new Promise((resolve, reject) => {
    if (!file || !String(file.type || '').startsWith('image/')) {
      return reject(new Error('El archivo seleccionado no es una imagen'));
    }
    if (file.size > 10 * 1024 * 1024) {
      return reject(new Error('La imagen supera los 10 MB'));
    }
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('No se pudo leer la imagen'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('No se pudo procesar la imagen'));
      img.onload = () => {
        const scale = Math.min(1, maxSide / Math.max(img.width || 1, img.height || 1));
        const w = Math.max(1, Math.round((img.width || 1) * scale));
        const h = Math.max(1, Math.round((img.height || 1) * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);
        resolve(canvas.toDataURL('image/jpeg', quality));
      };
      img.src = String(reader.result || '');
    };
    reader.readAsDataURL(file);
  });
}

function setProductImagePreview(src) {
  const box = document.getElementById('prod-img-preview');
  productsState.imageDraft = src || null;
  if (!box) return;
  if (src) {
    box.innerHTML = `<img src="${esc(src)}" alt="Miniatura del producto" />`;
    box.classList.add('has-img');
  } else {
    box.innerHTML = '<span class="prod-img-empty">Sin imagen</span>';
    box.classList.remove('has-img');
  }
}

async function loadProducts() {
  const tbody = document.querySelector('#table-products tbody');
  if (!tbody) return;
  tbody.innerHTML = '<tr><td colspan="9">Cargando...</td></tr>';
  try {
    // Paginacion real: la API devuelve solo la pagina pedida y el total.
    const params = new URLSearchParams({
      limit: String(productsState.pageSize),
      offset: String((productsState.page - 1) * productsState.pageSize),
    });
    const term = productsState.filter.trim();
    if (term) params.set('search', term);

    const data = await apiFetch(`/api/products?${params.toString()}`);
    const items = Array.isArray(data) ? data : (data && data.items) || [];
    const total = Array.isArray(data) ? data.length : Number(data && data.total) || 0;
    const totalPages = Math.max(
      1,
      Array.isArray(data)
        ? 1
        : Number(data && data.totalPages) || Math.ceil(total / productsState.pageSize) || 1
    );

    productsState.items = items;
    productsState.total = total;
    productsState.totalPages = totalPages;

    // Tras borrar lo ultimo de la pagina, retrocede a la ultima pagina valida.
    if (productsState.page > totalPages) {
      productsState.page = totalPages;
      return loadProducts();
    }

    renderProducts();
    updateProductsPager();
    const badge = document.getElementById('products-count-badge');
    if (badge && !term) {
      // En el sidebar se muestra el total del catalogo, no el de la busqueda.
      badge.textContent = String(total);
      badge.hidden = total === 0;
    }
    // El borrado masivo es exclusivo del administrador (el backend lo valida).
    const btnDeleteAll = document.getElementById('btn-prod-delete-all');
    if (btnDeleteAll) btnDeleteAll.hidden = getAuthRole() !== 'ADMIN';
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="9">Error: ${esc(err.message)}</td></tr>`;
  }
}

function updateProductsPager() {
  const info = document.getElementById('prod-pager-info');
  const label = document.getElementById('prod-page-label');
  const prev = document.getElementById('prod-prev');
  const next = document.getElementById('prod-next');
  const size = document.getElementById('prod-page-size');
  const total = productsState.total;
  const from = total === 0 ? 0 : (productsState.page - 1) * productsState.pageSize + 1;
  const to = Math.min(productsState.page * productsState.pageSize, total);
  if (info) info.textContent = `Mostrando ${from}-${to} de ${total} producto${total === 1 ? '' : 's'}`;
  if (label) label.textContent = `Página ${productsState.page} de ${productsState.totalPages}`;
  if (prev) prev.disabled = productsState.page <= 1;
  if (next) next.disabled = productsState.page >= productsState.totalPages;
  if (size) size.value = String(productsState.pageSize);
}

function renderProducts() {
  const tbody = document.querySelector('#table-products tbody');
  if (!tbody) return;
  // La API ya devolvio solo la pagina actual (y encontro las coincidencias en
  // todo el catalogo), asi que aqui se pinta tal cual, sin filtrar de nuevo.
  const visibles = productsState.items;
  tbody.innerHTML =
    visibles
      .map(
        (p) => `<tr>
          <td class="mono prod-id">${esc(p.code || `#${p.id}`)}</td>
          <td>${
            p.image_url
              ? `<img class="prod-thumb" src="${esc(p.image_url)}" alt="${esc(p.name)}" loading="lazy" />`
              : `<button type="button" class="prod-thumb prod-thumb-add" data-prod-img="${esc(p.id)}" title="Agregar imagen a ${esc(p.name)}"><span class="prod-thumb-plus">＋</span><span>Agregar imagen</span></button>`
          }</td>
          <td><strong>${esc(p.name)}</strong></td>
          <td class="mono">${esc(p.cost || '—')}</td>
          <td class="mono">${esc(p.price || '—')}</td>
          <td class="mono">${esc(p.stock || '—')}</td>
          <td>${esc(String(p.description || '').slice(0, 80))}${String(p.description || '').length > 80 ? '…' : ''}</td>
          <td>${p.active
            ? `<button type="button" class="badge-state on" data-prod-toggle="${esc(p.id)}" title="Pausar: la IA deja de mencionarlo" aria-pressed="true">ACTIVO</button>`
            : `<button type="button" class="badge-state off" data-prod-toggle="${esc(p.id)}" title="Activar: la IA vuelve a mencionarlo" aria-pressed="false">PAUSADO</button>`}</td>
          <td>
            <div class="btn-row">
              <button class="btn btn-secondary" data-prod-edit="${esc(p.id)}">Editar</button>
              <button class="btn btn-danger" data-prod-del="${esc(p.id)}">Eliminar</button>
            </div>
          </td>
        </tr>`
      )
      .join('') ||
    `<tr><td colspan="9">${
      productsState.filter.trim()
        ? 'No hay productos que coincidan con la búsqueda.'
        : 'Sin productos todavía. Agrega el primero con "＋ Nuevo producto".'
    }</td></tr>`;

  tbody.querySelectorAll('[data-prod-img]').forEach((btn) =>
    btn.addEventListener('click', () => openProductModal(Number(btn.dataset.prodImg)))
  );
  tbody.querySelectorAll('[data-prod-edit]').forEach((btn) =>
    btn.addEventListener('click', () => openProductModal(Number(btn.dataset.prodEdit)))
  );
  tbody.querySelectorAll('[data-prod-del]').forEach((btn) =>
    btn.addEventListener('click', async () => {
      if (!window.confirm('¿Eliminar este producto del catálogo?')) return;
      try {
        await apiFetch(`/api/products/${btn.dataset.prodDel}`, { method: 'DELETE' });
        loadProducts();
      } catch (err) {
        alert(err.message);
      }
    })
  );
  tbody.querySelectorAll('[data-prod-toggle]').forEach((btn) =>
    btn.addEventListener('click', async () => {
      const p = productsState.items.find((x) => x.id === Number(btn.dataset.prodToggle));
      if (!p || btn.disabled) return;
      btn.disabled = true;
      try {
        await apiFetch(`/api/products/${p.id}`, {
          method: 'PUT',
          body: JSON.stringify({ active: !p.active }),
        });
        loadProducts();
      } catch (err) {
        btn.disabled = false;
        alert(err.message);
      }
    })
  );
}

function openProductModal(id = null) {
  productsState.editingId = id;
  const p = id ? productsState.items.find((x) => x.id === id) : null;
  document.getElementById('prod-modal-title').textContent = p ? `✏️ Editar: ${p.name}` : '＋ Nuevo producto';
  document.getElementById('prod-name').value = p ? p.name || '' : '';
  document.getElementById('prod-code').value = p ? p.code || '' : '';
  document.getElementById('prod-measure').value = p ? p.unit_measure || '' : '';
  document.getElementById('prod-cost').value = p ? p.cost || '' : '';
  document.getElementById('prod-price').value = p ? p.price || '' : '';
  document.getElementById('prod-box-price').value = p ? p.box_price || '' : '';
  document.getElementById('prod-units-box').value = p ? p.units_per_box || '' : '';
  document.getElementById('prod-stock').value = p ? p.stock || '' : '';
  document.getElementById('prod-desc').value = p ? p.description || '' : '';
  document.getElementById('prod-active').checked = p ? p.active === true : true;
  const file = document.getElementById('prod-image-file');
  if (file) file.value = '';
  setProductImagePreview(p ? p.image_url || null : null);
  document.getElementById('modal-product').classList.remove('hidden');
  setTimeout(() => document.getElementById('prod-name').focus(), 50);
}

async function saveProduct() {
  const body = {
    name: document.getElementById('prod-name').value.trim(),
    code: document.getElementById('prod-code').value.trim(),
    unit_measure: document.getElementById('prod-measure').value.trim(),
    cost: document.getElementById('prod-cost').value.trim(),
    price: document.getElementById('prod-price').value.trim(),
    box_price: document.getElementById('prod-box-price').value.trim(),
    units_per_box: document.getElementById('prod-units-box').value.trim(),
    stock: document.getElementById('prod-stock').value.trim(),
    description: document.getElementById('prod-desc').value.trim(),
    active: document.getElementById('prod-active').checked,
    image_url: productsState.imageDraft || null,
  };
  if (!body.name) return alert('El nombre del producto es obligatorio');
  const btn = document.getElementById('prod-save');
  btn.disabled = true;
  try {
    if (productsState.editingId) {
      await apiFetch(`/api/products/${productsState.editingId}`, { method: 'PUT', body: JSON.stringify(body) });
    } else {
      await apiFetch('/api/products', { method: 'POST', body: JSON.stringify(body) });
    }
    document.getElementById('modal-product').classList.add('hidden');
    loadProducts();
  } catch (err) {
    alert(`No se pudo guardar: ${err.message}`);
  } finally {
    btn.disabled = false;
  }
}

// ---------------------------------------------------------------------
// Importar / exportar el catalogo con la plantilla de Excel:
//   ID_Unico | producto | Descripcion | PRECIO COSTO | CANTIDAD/unitario |
//   precio venta/uni | precio venta/Caja | cantida/dCaja | Und.Medida | imagen
// Las imagenes no se exportan y, al importar, las fotos existentes se
// conservan porque nunca se envia image_url (la columna imagen no se toca).
// ---------------------------------------------------------------------
const PRODUCT_TABLE_COLUMNS = [
  { key: 'code', labels: ['id unico', 'id', 'codigo', 'codigo de producto', 'sku', 'cod'] },
  // "producto" es la columna corta de la plantilla: puede venir vacia.
  { key: 'producto', labels: ['producto'] },
  { key: 'name', labels: ['nombre', 'nombre del producto', 'name'] },
  { key: 'description', labels: ['descripcion', 'description', 'detalle', 'notas'] },
  { key: 'cost', labels: ['precio costo', 'precio de costo', 'costo', 'cost', 'precio compra'] },
  { key: 'stock', labels: ['cantidad unitario', 'cantidad', 'stock', 'existencias', 'unidades'] },
  {
    key: 'price',
    labels: ['precio venta uni', 'precio venta', 'precio de venta', 'venta', 'precio', 'price', 'pvp'],
  },
  {
    key: 'box_price',
    labels: ['precio venta caja', 'precio caja', 'precio de venta por caja', 'precio venta por caja'],
  },
  {
    key: 'units_per_box',
    labels: ['cantida dcaja', 'cantidad caja', 'cantidad por caja', 'unidades por caja', 'unidades caja'],
  },
  {
    key: 'unit_measure',
    labels: ['und medida', 'unidad de medida', 'unidad medida', 'medida', 'unidad', 'um'],
  },
  { key: 'active', labels: ['estado', 'activo', 'active', 'habilitado'] },
];

function csvHeaderKey(v) {
  return String(v || '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function csvCell(value) {
  const s = String(value === undefined || value === null ? '' : value);
  return /[";\n\r]|^\s|\s$/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function detectCsvDelimiter(line) {
  const counts = { ';': 0, ',': 0, '\t': 0 };
  let quoted = false;
  for (const ch of String(line || '')) {
    if (ch === '"') quoted = !quoted;
    else if (!quoted && Object.prototype.hasOwnProperty.call(counts, ch)) counts[ch] += 1;
  }
  return Object.keys(counts).sort((a, b) => counts[b] - counts[a])[0] || ';';
}

// Parser CSV real: respeta comillas, separadores y saltos de linea dentro
// de una descripcion (Excel los escribe asi cuando el texto es largo).
function parseCsvRows(text, delimiter) {
  const src = String(text || '').replace(/^\ufeff/, '');
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') { cell += '"'; i += 1; }
        else quoted = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === delimiter) {
      row.push(cell);
      cell = '';
    } else if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else if (ch !== '\r') {
      cell += ch;
    }
  }
  if (cell.length || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => String(c).trim() !== ''));
}

function xlsxColumnIndex(ref) {
  const letters = String(ref).replace(/[^A-Za-z]/g, '').toUpperCase();
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return Math.max(0, n - 1);
}

// Lee un .xlsx sin librerias externas: descomprime el ZIP con el navegador
// (DecompressionStream) y extrae las filas de la primera hoja.
async function readXlsxRows(buffer) {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  let eocd = -1;
  const limit = Math.max(0, bytes.length - 66000);
  for (let i = bytes.length - 22; i >= limit; i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('El archivo no es un Excel válido (.xlsx)');
  const total = view.getUint16(eocd + 10, true);
  let offset = view.getUint32(eocd + 16, true);
  const entries = new Map();
  for (let i = 0; i < total; i += 1) {
    if (view.getUint32(offset, true) !== 0x02014b50) break;
    const method = view.getUint16(offset + 10, true);
    const compSize = view.getUint32(offset + 20, true);
    const nameLen = view.getUint16(offset + 28, true);
    const extraLen = view.getUint16(offset + 30, true);
    const commentLen = view.getUint16(offset + 32, true);
    const localOffset = view.getUint32(offset + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(offset + 46, offset + 46 + nameLen));
    entries.set(name, { method, compSize, localOffset });
    offset += 46 + nameLen + extraLen + commentLen;
  }
  const decoder = new TextDecoder();
  const readEntry = async (name) => {
    const entry = entries.get(name);
    if (!entry) return '';
    const nameLen = view.getUint16(entry.localOffset + 26, true);
    const extraLen = view.getUint16(entry.localOffset + 28, true);
    const start = entry.localOffset + 30 + nameLen + extraLen;
    const data = bytes.subarray(start, start + entry.compSize);
    if (entry.method === 0) return decoder.decode(data);
    const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return new Response(stream).text();
  };

  const sheetName =
    [...entries.keys()].find((k) => /^xl\/worksheets\/sheet1\.xml$/i.test(k)) ||
    [...entries.keys()].find((k) => /^xl\/worksheets\/.*\.xml$/i.test(k));
  if (!sheetName) throw new Error('El Excel no contiene una hoja de cálculo');
  const [sheetXml, sharedXml] = await Promise.all([
    readEntry(sheetName),
    readEntry('xl/sharedStrings.xml'),
  ]);

  const strings = [];
  if (sharedXml) {
    const sharedDoc = new DOMParser().parseFromString(sharedXml, 'application/xml');
    for (const si of sharedDoc.getElementsByTagName('si')) {
      strings.push([...si.getElementsByTagName('t')].map((t) => t.textContent || '').join(''));
    }
  }

  const sheet = new DOMParser().parseFromString(sheetXml, 'application/xml');
  const rows = [];
  for (const rowEl of sheet.getElementsByTagName('row')) {
    const cells = [];
    for (const cellEl of rowEl.getElementsByTagName('c')) {
      const ref = cellEl.getAttribute('r') || '';
      const idx = ref ? xlsxColumnIndex(ref) : cells.length;
      const type = cellEl.getAttribute('t');
      let value = '';
      if (type === 'inlineStr') {
        value = [...cellEl.getElementsByTagName('t')].map((t) => t.textContent || '').join('');
      } else {
        const v = cellEl.getElementsByTagName('v')[0];
        value = v ? v.textContent || '' : '';
        if (type === 's') value = strings[Number(value)] || '';
      }
      cells[idx] = value;
    }
    const fila = Array.from(cells, (v) => (v === undefined || v === null ? '' : String(v)));
    if (fila.some((v) => v.trim() !== '')) rows.push(fila);
  }
  return rows;
}

async function readProductRowsFromFile(file) {
  const nombre = String(file.name || '').toLowerCase();
  const esXlsx = /\.xlsx$/i.test(nombre) || /spreadsheetml/i.test(file.type || '');
  if (!esXlsx) {
    const text = await file.text();
    const firstLine = text.replace(/^\ufeff/, '').split(/\r?\n/)[0] || '';
    return parseCsvRows(text, detectCsvDelimiter(firstLine));
  }
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('Este navegador no puede leer .xlsx. Guarda el archivo como CSV UTF-8 e inténtalo de nuevo.');
  }
  return readXlsxRows(await file.arrayBuffer());
}

function csvActiveValue(value, fallback) {
  const s = csvHeaderKey(value);
  if (!s) return fallback;
  if (['activo', 'active', 'si', 'true', '1', 'habilitado', 'yes', 'disponible'].includes(s)) return true;
  if (['pausado', 'inactivo', 'inactive', 'no', 'false', '0', 'deshabilitado', 'agotado'].includes(s)) return false;
  return fallback;
}

function mapProductTableRows(rows) {
  if (!rows.length) return [];
  const header = rows[0].map(csvHeaderKey);
  const hasHeader = header.some((h) =>
    PRODUCT_TABLE_COLUMNS.some((col) => col.labels.includes(h))
  );
  const index = {};
  if (hasHeader) {
    PRODUCT_TABLE_COLUMNS.forEach((col) => {
      const i = header.findIndex((h) => col.labels.includes(h));
      if (i >= 0) index[col.key] = i;
    });
  } else {
    // Orden de la plantilla, sin la columna imagen.
    ['code', 'producto', 'description', 'cost', 'stock', 'price', 'box_price', 'units_per_box', 'unit_measure']
      .forEach((k, i) => {
        index[k] = i;
      });
  }
  const dataRows = hasHeader ? rows.slice(1) : rows;
  return dataRows
    .map((cells, n) => {
      const get = (k) =>
        index[k] === undefined ? '' : String(cells[index[k]] === undefined ? '' : cells[index[k]]).trim();
      // Columna "producto": en la plantilla del usuario va vacia y se llena a
      // mano; si viene con texto, ese es el nombre visible del producto.
      const rawProducto = get('producto') || get('name');
      const rawDescription = get('description');
      let name = rawProducto;
      let description = '';
      if (rawProducto) {
        description = rawDescription;
      } else {
        // Sin "producto": la Descripcion hace de nombre. Si trae varias lineas,
        // la primera es el nombre y el resto los detalles para la IA.
        const corte = rawDescription.indexOf('\n');
        name = (corte >= 0 ? rawDescription.slice(0, corte) : rawDescription).trim();
        description = corte >= 0 ? rawDescription.slice(corte + 1).trim() : '';
      }
      if (!name) return null;
      const rawCode = get('code');
      const interno = /^#\d+$/.test(rawCode) ? Number(rawCode.slice(1)) : null;
      return {
        line: n + (hasHeader ? 2 : 1),
        interno,
        code: interno ? '' : rawCode.slice(0, 50),
        producto: rawProducto.slice(0, 150),
        name: name.slice(0, 150),
        description,
        cost: get('cost'),
        stock: get('stock'),
        price: get('price'),
        box_price: get('box_price'),
        units_per_box: get('units_per_box'),
        unit_measure: get('unit_measure'),
        active: get('active'),
      };
    })
    .filter(Boolean);
}

// Trae el catalogo completo UNA sola vez para importar/exportar. La tabla usa
// paginacion, pero Excel necesita ver todos los productos, no solo la pagina.
async function loadAllProductsForIO() {
  const data = await apiFetch('/api/products/all');
  return Array.isArray(data) ? data : (data && data.items) || [];
}

function findProductForTableRow(row, items = productsState.items) {
  if (row.interno) {
    const byId = items.find((p) => Number(p.id) === row.interno);
    if (byId) return byId;
  }
  const code = csvHeaderKey(row.code);
  if (code) {
    const byCode = items.find((p) => csvHeaderKey(p.code) === code);
    if (byCode) return byCode;
  }
  const producto = csvHeaderKey(row.producto);
  if (producto) {
    const byProducto = items.find((p) => csvHeaderKey(p.producto) === producto);
    if (byProducto) return byProducto;
  }
  const name = csvHeaderKey(row.name);
  return items.find((p) => csvHeaderKey(p.name) === name) || null;
}

async function exportProductsCsv() {
  const header = [
    'ID_Unico',
    'producto',
    'Descripcion',
    'PRECIO COSTO',
    'CANTIDAD/unitario',
    'precio venta/uni',
    'precio venta/Caja',
    'cantida/dCaja',
    'Und.Medida',
    'imagen',
  ];
  const lines = [header.map(csvCell).join(';')];
  const todos = await loadAllProductsForIO();
  [...todos]
    .sort((a, b) => Number(a.id) - Number(b.id))
    .forEach((p) => {
      // La columna "producto" queda tal cual la maneja el usuario (vacia si el
      // no la ha llenado). El nombre va en "Descripcion"; si hay detalles, se
      // agregan en una segunda linea para no perderlos al reimportar.
      const producto = p.producto || '';
      const detalles = String(p.description || '').trim();
      const descripcion = producto
        ? detalles
        : [String(p.name || '').trim(), detalles].filter(Boolean).join('\n');
      lines.push(
        [
          p.code || `#${p.id}`,
          producto,
          descripcion,
          p.cost || '',
          p.stock || '',
          p.price || '',
          p.box_price || '',
          p.units_per_box || '',
          p.unit_measure || '',
          /^https?:\/\//i.test(String(p.image_url || '')) ? p.image_url : '',
        ]
          .map(csvCell)
          .join(';')
      );
    });
  const hoy = new Date();
  const fecha = `${hoy.getFullYear()}-${String(hoy.getMonth() + 1).padStart(2, '0')}-${String(hoy.getDate()).padStart(2, '0')}`;
  const blob = new Blob(['\ufeff' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `catalogo-${fecha}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  return todos.length;
}

async function importProductsFile(file, options = {}) {
  const status = options.status || document.getElementById('prod-import-status');
  const rows = mapProductTableRows(await readProductRowsFromFile(file));
  if (!rows.length) {
    throw new Error('No se encontraron productos. El archivo debe tener la columna "producto" o "Descripcion".');
  }

  // Se compara contra TODO el catalogo (una sola consulta), no solo la pagina
  // visible, para actualizar los productos existentes en vez de duplicarlos.
  const existentes = await loadAllProductsForIO();
  const items = rows.map((row) => {
    const existente = findProductForTableRow(row, existentes);
    const body = {
      producto: row.producto,
      name: row.name,
      description: row.description,
      cost: row.cost,
      stock: row.stock,
      price: row.price,
      box_price: row.box_price,
      units_per_box: row.units_per_box,
      unit_measure: row.unit_measure,
    };
    if (row.code || !existente) body.code = row.code;
    body.active = csvActiveValue(row.active, existente ? existente.active === true : true);
    if (existente) body.id = existente.id;
    if (row.line !== undefined) body.line = row.line;
    return body;
  });

  // Envio por lotes al endpoint de importacion (hasta 100 por lote en el
  // backend; aqui 50 para mantener cada peticion ligera y evitar timeouts).
  const BATCH_SIZE = 50;
  const resumen = { creados: 0, actualizados: 0, omitidos: 0, errores: [] };
  for (let start = 0; start < items.length; start += BATCH_SIZE) {
    const batch = items.slice(start, start + BATCH_SIZE);
    if (status) {
      status.classList.remove('hidden');
      status.innerHTML = `⏳ Importando ${Math.min(start + BATCH_SIZE, items.length)} de ${items.length}... (✅ ${resumen.creados} nuevos · ♻️ ${resumen.actualizados} actualizados)`;
    }
    try {
      const r = await apiFetch('/api/products/import', {
        method: 'POST',
        body: JSON.stringify({ items: batch }),
      });
      resumen.creados += Number(r && r.created) || 0;
      resumen.actualizados += Number(r && r.updated) || 0;
      resumen.omitidos += Number(r && r.skipped) || 0;
      const erroresLote = (r && Array.isArray(r.errors) && r.errors) || [];
      erroresLote.forEach((e) => {
        resumen.omitidos += 1;
        if (resumen.errores.length < 5) {
          const ref = e.line
            ? `Línea ${e.line}`
            : `Fila ${start + (Number(e.index) || 0) + 1}`;
          resumen.errores.push(`${ref}: ${e.error || 'Error al guardar'}`);
        }
      });
    } catch (err) {
      // Si falla el lote completo (red, limite de peticiones), esas filas se
      // informan como omitidas sin abortar los lotes siguientes.
      resumen.omitidos += batch.length;
      if (resumen.errores.length < 5) {
        resumen.errores.push(`Lote ${start + 1}-${start + batch.length}: ${err.message}`);
      }
    }
  }
  return resumen;
}
// Eventos del catalogo (elementos fijos, se enganchan una sola vez).
(function initProductsEvents() {
  const search = document.getElementById('prod-search');
  if (search) {
    let timer = null;
    search.addEventListener('input', () => {
      productsState.filter = search.value;
      productsState.page = 1;
      // Pequeno retardo para no consultar en cada tecla.
      clearTimeout(timer);
      timer = setTimeout(loadProducts, 300);
    });
  }

  const pageSize = document.getElementById('prod-page-size');
  if (pageSize) {
    pageSize.addEventListener('change', () => {
      productsState.pageSize = Number(pageSize.value) === 20 ? 20 : 10;
      productsState.page = 1;
      loadProducts();
    });
  }
  const btnPrev = document.getElementById('prod-prev');
  if (btnPrev) {
    btnPrev.addEventListener('click', () => {
      if (productsState.page <= 1) return;
      productsState.page -= 1;
      loadProducts();
    });
  }
  const btnNext = document.getElementById('prod-next');
  if (btnNext) {
    btnNext.addEventListener('click', () => {
      if (productsState.page >= productsState.totalPages) return;
      productsState.page += 1;
      loadProducts();
    });
  }

  const btnNew = document.getElementById('btn-prod-new');
  if (btnNew) btnNew.addEventListener('click', () => openProductModal(null));
  const btnReload = document.getElementById('btn-prod-reload');
  if (btnReload) btnReload.addEventListener('click', loadProducts);
  const btnSave = document.getElementById('prod-save');
  if (btnSave) btnSave.addEventListener('click', saveProduct);
  const btnImgPick = document.getElementById('prod-image-pick');
  const imgFile = document.getElementById('prod-image-file');
  if (btnImgPick && imgFile) {
    btnImgPick.addEventListener('click', () => imgFile.click());
    imgFile.addEventListener('change', async () => {
      const file = imgFile.files && imgFile.files[0];
      if (!file) return;
      btnImgPick.disabled = true;
      const original = btnImgPick.textContent;
      btnImgPick.textContent = 'Procesando...';
      try {
        setProductImagePreview(await readImageAsDataUrl(file));
      } catch (err) {
        alert(err.message || 'No se pudo cargar la imagen');
        imgFile.value = '';
      } finally {
        btnImgPick.disabled = false;
        btnImgPick.textContent = original;
      }
    });
  }
  const btnImgClear = document.getElementById('prod-image-clear');
  if (btnImgClear) btnImgClear.addEventListener('click', () => {
    if (imgFile) imgFile.value = '';
    setProductImagePreview(null);
  });

  const btnExport = document.getElementById('btn-prod-export');
  if (btnExport) btnExport.addEventListener('click', async () => {
    const status = document.getElementById('prod-import-status');
    const original = btnExport.textContent;
    btnExport.disabled = true;
    btnExport.textContent = 'Exportando...';
    try {
      const total = await exportProductsCsv();
      if (status) {
        status.classList.remove('hidden');
        status.innerHTML = `✅ Catálogo exportado: ${total} producto${total === 1 ? '' : 's'} (sin imágenes) en un archivo que Excel abre directamente.`;
      }
    } catch (err) {
      if (status) {
        status.classList.remove('hidden');
        status.innerHTML = `⚠️ ${esc(err.message)}`;
      } else {
        alert(err.message);
      }
    } finally {
      btnExport.disabled = false;
      btnExport.textContent = original;
    }
  });

  const btnDeleteAll = document.getElementById('btn-prod-delete-all');
  if (btnDeleteAll) {
    btnDeleteAll.addEventListener('click', async () => {
      if (getAuthRole() !== 'ADMIN') {
        alert('Solo el administrador autorizado puede eliminar todo el catálogo.');
        return;
      }
      const status = document.getElementById('prod-import-status');
      btnDeleteAll.disabled = true;
      try {
        // Se consulta el total real (sin filtros) para avisar con exactitud.
        const { total } = await apiFetch('/api/products/count');
        if (!total) {
          alert('El catálogo ya está vacío.');
          return;
        }
        const plural = total === 1 ? '' : 's';
        const primera = window.confirm(
          `Se eliminarán TODOS los ${total} producto${plural} del catálogo.\n\n` +
            'No se borrarán clientes, pedidos, ventas, garantías ni otros registros del CRM.\n\n' +
            '¿Deseas continuar?'
        );
        if (!primera) return;
        const segunda = window.confirm(
          `Última confirmación: ¿borrar definitivamente ${total} producto${plural}?\n\n` +
            'Esta acción no se puede deshacer.'
        );
        if (!segunda) return;

        if (status) {
          status.classList.remove('hidden');
          status.innerHTML = '⏳ Eliminando todo el catálogo...';
        }
        const r = await apiFetch('/api/products', { method: 'DELETE' });
        productsState.page = 1;
        productsState.filter = '';
        const searchEl = document.getElementById('prod-search');
        if (searchEl) searchEl.value = '';
        await loadProducts();
        const borrados = r && r.deleted != null ? r.deleted : total;
        if (status) {
          status.innerHTML = `✅ Catálogo vaciado: se eliminaron ${borrados} producto${borrados === 1 ? '' : 's'}. Los clientes, pedidos, ventas y demás registros del CRM quedaron intactos.`;
        }
      } catch (err) {
        if (status) {
          status.classList.remove('hidden');
          status.innerHTML = `⚠️ ${esc(err.message)}`;
        } else {
          alert(err.message);
        }
      } finally {
        btnDeleteAll.disabled = false;
      }
    });
  }

  const btnImport = document.getElementById('btn-prod-import');
  const importFile = document.getElementById('prod-import-file');
  if (btnImport && importFile) {
    btnImport.addEventListener('click', () => importFile.click());
    importFile.addEventListener('change', async () => {
      const file = importFile.files && importFile.files[0];
      const status = document.getElementById('prod-import-status');
      if (!file) return;
      const original = btnImport.textContent;
      btnImport.disabled = true;
      btnImport.textContent = 'Importando...';
      if (status) {
        status.classList.remove('hidden');
        status.innerHTML = '⏳ Leyendo el archivo...';
      }
      try {
        const r = await importProductsFile(file, { status });
        await loadProducts();
        const detalle = [
          `${r.creados} nuevo${r.creados === 1 ? '' : 's'}`,
          `${r.actualizados} actualizado${r.actualizados === 1 ? '' : 's'}`,
          r.omitidos ? `${r.omitidos} omitido${r.omitidos === 1 ? '' : 's'}` : '',
        ]
          .filter(Boolean)
          .join(' · ');
        if (status) {
          status.innerHTML =
            `✅ Importación terminada: ${detalle}.` +
            (r.errores.length
              ? `<br><span class="prod-io-errors">${r.errores.map((e) => esc(e)).join('<br>')}</span>`
              : '');
        }
      } catch (err) {
        if (status) status.innerHTML = `⚠️ ${esc(err.message)}`;
      } finally {
        importFile.value = '';
        btnImport.disabled = false;
        btnImport.textContent = original;
      }
    });
  }
})();

// ---------------------------------------------------------------------
// Orquestacion
// ---------------------------------------------------------------------
function refreshAll() {
  fetchHealth();
  fetchAutomationStatus();
  loadCustomers();
  loadConversations();
  loadQueue();
  loadScheduled();
  loadLogs();
  loadProducts();
}

if (getAuthToken()) {
  showApp();
} else {
  showLogin();
}

setInterval(() => {
  if (!document.hidden && getAuthToken()) fetchHealth();
}, 10000);
// Al volver a la pestaña se refresca el estado de inmediato (si hay sesion).
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && getAuthToken()) fetchHealth();
});