// Verifica el modo de atencion por contacto (AUTOMATICO / HUMANO):
//   - fuente unica de verdad: customers.ai_paused;
//   - servicio central: persiste, cancela respuestas IA pendientes y audita;
//   - ningun evento/temporizador cambia el modo solo;
//   - controladores, worker, frontend, esquema y migracion alineados.
//
// Ejecutar:  npm run check

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setEnv, load, inject, SRC } = require('./_harness');

const REPO = path.resolve(SRC, '..', '..');
const readSource = (rel) => fs.readFileSync(path.join(REPO, rel), 'utf8');

const ENV = {
  DATABASE_URL: 'postgresql://check:check@127.0.0.1:5432/check',
  NODE_ENV: 'test',
};

// Prepara el servicio real de modo de atencion con modelos en memoria.
function setup(overrides = {}) {
  // Limpia la cache de src/ para recargar el servicio con los dobles nuevos.
  setEnv(ENV);
  const calls = { update: [], cancel: [], log: [], errors: [] };
  const baseCustomer = { id: '7', phone: '51999000111', ai_paused: false };
  const state = {
    customer:
      overrides.customer === null
        ? null
        : { ...baseCustomer, ...(overrides.customer || {}) },
  };

  inject('models/customer.model.js', {
    findById: async (id) =>
      state.customer && String(state.customer.id) === String(id)
        ? { ...state.customer }
        : null,
    update: async (id, fields) => {
      calls.update.push({ id, fields });
      if (overrides.updateFails) throw new Error('update boom');
      state.customer = { ...state.customer, ...fields };
      return { ...state.customer };
    },
  });
  inject('models/messageQueue.model.js', {
    cancelPendingAiRepliesByCustomer: async (customerId) => {
      calls.cancel.push(customerId);
      if (overrides.cancelFails) throw new Error('cancel boom');
      return overrides.cancelled === undefined ? 2 : overrides.cancelled;
    },
  });
  inject('models/automationLog.model.js', {
    record: async (entry) => {
      calls.log.push(entry);
      if (overrides.logFails) throw new Error('log boom');
      return entry;
    },
  });
  inject('utils/logger.js', {
    info: () => {},
    warn: () => {},
    error: (obj, msg) => calls.errors.push({ obj, msg }),
  });

  const service = load('services/attentionMode.service.js');
  return { calls, state, service };
}

describe('attentionMode.service - cambio de modo por contacto', () => {
  test('normalizePaused acepta booleanos y texto', () => {
    const { service } = setup();
    assert.equal(service.normalizePaused(true), true);
    assert.equal(service.normalizePaused('true'), true);
    assert.equal(service.normalizePaused(false), false);
    assert.equal(service.normalizePaused('false'), false);
    assert.equal(service.normalizePaused(undefined), false);
    assert.equal(service.normalizePaused(null), false);
  });

  test('pausar (AUTOMATICO -> HUMANO) persiste, cancela respuestas IA y audita', async () => {
    const { calls, state, service } = setup();

    const updated = await service.setCustomerAttentionMode('7', true, {
      source: 'customer_update',
      actorId: 5,
    });

    assert.equal(state.customer.ai_paused, true);
    assert.equal(updated.ai_paused, true);
    assert.deepEqual(calls.update, [{ id: '7', fields: { ai_paused: true } }]);
    assert.deepEqual(calls.cancel, ['7']);
    assert.equal(calls.log.length, 1);
    const entry = calls.log[0];
    assert.equal(entry.eventType, 'attention_mode_changed');
    assert.equal(entry.metadata.customerId, 7);
    assert.equal(entry.metadata.previousAiPaused, false);
    assert.equal(entry.metadata.aiPaused, true);
    assert.equal(entry.metadata.source, 'customer_update');
    assert.equal(entry.metadata.actorId, 5);
    assert.equal(entry.metadata.cancelledPendingReplies, 2);
  });

  test('reactivar (HUMANO -> AUTOMATICO) persiste y no cancela nada', async () => {
    const { calls, state, service } = setup({ customer: { ai_paused: true } });

    const updated = await service.setCustomerAttentionMode('7', false);

    assert.equal(state.customer.ai_paused, false);
    assert.equal(updated.ai_paused, false);
    assert.deepEqual(calls.update, [{ id: '7', fields: { ai_paused: false } }]);
    assert.equal(calls.cancel.length, 0);
    assert.equal(calls.log.length, 1);
    assert.equal(calls.log[0].metadata.previousAiPaused, true);
    assert.equal(calls.log[0].metadata.aiPaused, false);
    assert.equal(calls.log[0].metadata.cancelledPendingReplies, 0);
    assert.equal(calls.log[0].metadata.source, 'panel');
  });

  test('mismo estado (AUTOMATICO -> AUTOMATICO) no actualiza ni audita', async () => {
    const { calls, service } = setup({ customer: { ai_paused: false } });

    const updated = await service.setCustomerAttentionMode('7', false);

    assert.equal(updated.ai_paused, false);
    assert.equal(calls.update.length, 0);
    assert.equal(calls.cancel.length, 0);
    assert.equal(calls.log.length, 0);
  });

  test('mismo estado HUMANO no duplica update/log pero limpia cola IA pendiente', async () => {
    const { calls, service } = setup({ customer: { ai_paused: true } });

    const updated = await service.setCustomerAttentionMode('7', true);

    assert.equal(updated.ai_paused, true);
    assert.equal(calls.update.length, 0);
    assert.equal(calls.log.length, 0);
    assert.equal(calls.cancel.length, 1);
  });

  test('cliente inexistente devuelve null sin tocar nada', async () => {
    const { calls, service } = setup({ customer: null });

    const updated = await service.setCustomerAttentionMode('404', true);

    assert.equal(updated, null);
    assert.equal(calls.update.length, 0);
    assert.equal(calls.cancel.length, 0);
    assert.equal(calls.log.length, 0);
  });

  test('si falla la cancelacion en cola, el modo igual queda persistido y auditado', async () => {
    const { calls, state, service } = setup({ cancelFails: true });

    const updated = await service.setCustomerAttentionMode('7', true);

    assert.equal(updated.ai_paused, true);
    assert.equal(state.customer.ai_paused, true);
    assert.equal(calls.log.length, 1);
    assert.equal(calls.log[0].metadata.cancelledPendingReplies, 0);
    assert.equal(calls.errors.length, 1);
  });

  test('si falla la bitacora, el modo igual queda persistido', async () => {
    const { calls, state, service } = setup({ logFails: true });

    const updated = await service.setCustomerAttentionMode('7', true);

    assert.equal(updated.ai_paused, true);
    assert.equal(state.customer.ai_paused, true);
    assert.equal(calls.errors.length, 1);
  });
});

describe('Modo de atencion: sin cambios automaticos ni estados duplicados', () => {
  test('messageIntake.service ya no bloquea por conversation.status HUMAN ni cambia el modo con [ASESOR]', () => {
    const src = readSource('backend/src/services/messageIntake.service.js');
    assert.doesNotMatch(src, /conversation\.status\s*===\s*['"]HUMAN['"]/);
    assert.doesNotMatch(src, /updateStatus\([^)]*['"]HUMAN['"]/);
    assert.match(src, /customer\.ai_paused === true/);
    assert.match(src, /advisor_suggested/);
    assert.match(src, /auto_reply_skipped/);
    // El marcador se limpia del texto que se encola.
    assert.match(src, /replyText = split\.text/);
  });

  test('el worker cancela respuestas IA pausadas sin tocar campanas ni programados', () => {
    const src = readSource('backend/src/workers/message.worker.js');
    assert.match(src, /const isAiReply = !item\.campaign_id && !item\.scheduled_message_id/);
    assert.match(src, /cancelPausedAiItem/);
    assert.match(src, /queue_cancelled_ai_paused/);
    assert.match(src, /customer\.ai_paused === true/);
    assert.doesNotMatch(src, /attentionMode\.service/);
    assert.doesNotMatch(src, /conversationModel\.updateStatus/);
  });

  test('solo el operador cambia el modo: attentionMode.service no programa temporizadores', () => {
    const src = readSource('backend/src/services/attentionMode.service.js');
    assert.doesNotMatch(src, /setInterval|setTimeout/);
    assert.match(src, /module\.exports = \{ setCustomerAttentionMode, normalizePaused \}/);
  });

  test('scheduler y botFlow no tocan el modo de atencion', () => {
    for (const rel of [
      'backend/src/services/scheduler.service.js',
      'backend/src/services/botFlow.service.js',
    ]) {
      const src = readSource(rel);
      assert.doesNotMatch(src, /ai_paused/);
      assert.doesNotMatch(src, /['"]HUMAN['"]/);
    }
  });

  test('conversation.controller: OPEN/HUMAN actuan como alias del modo y normalizan a OPEN', () => {
    const src = readSource('backend/src/controllers/conversation.controller.js');
    assert.match(src, /rawStatus === 'OPEN' \|\| rawStatus === 'HUMAN'/);
    assert.match(
      src,
      /attentionModeService\.setCustomerAttentionMode\(existing\.customer_id, wantPaused/
    );
    assert.match(src, /source: 'conversation_update'/);
    assert.match(src, /lifecycleStatus = 'OPEN'/);
    assert.match(src, /customer_ai_paused: attention\.ai_paused === true/);
  });

  test('customer.controller: valida ai_paused y delega en el servicio central', () => {
    const src = readSource('backend/src/controllers/customer.controller.js');
    assert.match(src, /ai_paused debe ser booleano/);
    assert.match(src, /const suiteKeys = \['funnel_stage', 'notes'\]/);
    assert.match(
      src,
      /attentionModeService\.setCustomerAttentionMode\(req\.params\.id, body\.ai_paused/
    );
    assert.match(src, /source: 'customer_update'/);
  });

  test('el prompt de la IA ya no promete transferencia automatica', () => {
    const src = readSource('backend/src/services/ai.service.js');
    assert.match(src, /el modo del chat NO cambia automáticamente/);
  });

  test('listForChat expone customer_ai_paused y updateStatus limpia closed_at al reabrir', () => {
    const src = readSource('backend/src/models/conversation.model.js');
    assert.match(src, /c\.ai_paused AS customer_ai_paused/);
    assert.match(src, /else if \(status === 'OPEN'\) \{[\s\S]*?closed_at = NULL/);
  });

  test('index.html: selector de modo solo AUTO/HUMAN (sin CLOSED)', () => {
    const html = readSource('public/index.html');
    const select = html.match(/<select id="chat-mode"[\s\S]*?<\/select>/);
    assert.ok(select, 'debe existir #chat-mode');
    assert.match(select[0], /<option value="AUTO">/);
    assert.match(select[0], /<option value="HUMAN">/);
    assert.doesNotMatch(select[0], /value="CLOSED"/);
    assert.doesNotMatch(select[0], /value="OPEN"/);
  });

  test('app.js: selector y CRM escriben customers.ai_paused y la lista usa customer_ai_paused', () => {
    const src = readSource('public/js/app.js');
    assert.match(src, /customer_ai_paused === true \? '🙋'/);
    assert.match(src, /function applyAttentionModeOverrides/);
    assert.match(src, /modeOverrides/);
    assert.match(src, /async function setCustomerAiMode/);
    assert.match(
      src,
      /apiFetch\(`\/api\/customers\/\$\{customerId\}`, \{[\s\S]*?method: 'PUT',[\s\S]*?body: JSON\.stringify\(\{ ai_paused: wantPaused \}\)/
    );
    assert.match(src, /sel\.value = paused \? 'HUMAN' : 'AUTO'/);
    assert.match(src, /async function closeConversation/);
    assert.doesNotMatch(src, /changeChatMode\('CLOSED'\)/);
    assert.doesNotMatch(src, /c\.status === 'HUMAN'/);
    assert.match(
      src,
      /#crm-ai-paused'\)\.addEventListener\('change', \(e\) => \{\s*setCustomerAiMode\(crmCustomerId, e\.target\.checked === true\);/
    );
  });

  test('schema.sql y migracion declaran customers.ai_paused y migran el legado HUMAN', () => {
    const schema = readSource('database/schema.sql');
    assert.match(schema, /ai_paused BOOLEAN NOT NULL DEFAULT FALSE/);
    assert.match(
      schema,
      /ALTER TABLE customers ADD COLUMN IF NOT EXISTS ai_paused BOOLEAN NOT NULL DEFAULT FALSE/
    );

    const mig = readSource('database/attention-mode.sql');
    assert.match(mig, /ADD COLUMN IF NOT EXISTS ai_paused BOOLEAN NOT NULL DEFAULT FALSE/);
    assert.match(mig, /UPDATE customers c\s+SET ai_paused = TRUE/);
    assert.match(mig, /FROM conversations conv/);
    assert.match(mig, /conv\.status = 'HUMAN'/);
    assert.match(mig, /UPDATE conversations\s+SET status = 'OPEN'\s+WHERE status = 'HUMAN'/);
  });
});
