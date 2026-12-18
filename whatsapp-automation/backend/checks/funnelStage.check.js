// Verifica el avance automatico de la etapa del embudo (NUEVO -> NEGOCIANDO
// -> CERRADO) a partir de lo que escribe el cliente:
//   - preguntas de precio/stock/interes avanzan a NEGOCIANDO;
//   - confirmaciones de compra/pago avanzan a CERRADO;
//   - nunca retrocede ni pisa una etapa manual superior;
//   - un "no" explicito no mueve nada.
//
// Ejecutar:  npm run check

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { load, fakePg, setEnv } = require('./_harness');

// El modelo usa la configuracion de PostgreSQL; el pool real esta interceptado
// por el harness, pero la configuracion exige que DATABASE_URL exista.
setEnv({
  DATABASE_URL: 'postgresql://check:check@127.0.0.1:5432/check',
  NODE_ENV: 'test',
});

const funnel = load('services/funnelStage.service');
const customerModel = load('models/customer.model');

const stageFor = (text, currentStage = 'NUEVO', classification = null) =>
  funnel.detectTargetStage({ text, currentStage, classification });

describe('Embudo automatico: senales de negociacion', () => {
  test('un saludo no mueve la etapa', () => {
    assert.equal(stageFor('Hola, buenas tardes'), null);
  });

  test('preguntar precio pasa a NEGOCIANDO', () => {
    assert.equal(stageFor('¿Cuánto cuesta el arroz de 5 kg?'), 'NEGOCIANDO');
  });

  test('preguntar stock pasa a NEGOCIANDO', () => {
    assert.equal(stageFor('¿Tienen stock de aceite?'), 'NEGOCIANDO');
  });

  test('pedir cotizacion o catalogo pasa a NEGOCIANDO', () => {
    assert.equal(stageFor('Me pasas una cotización por caja'), 'NEGOCIANDO');
    assert.equal(stageFor('Envíame el catálogo, por favor'), 'NEGOCIANDO');
  });

  test('mostrar interes explicito pasa a NEGOCIANDO', () => {
    assert.equal(stageFor('Me interesa el producto'), 'NEGOCIANDO');
  });

  test('la clasificacion de reglas tambien cuenta', () => {
    const classification = { interestType: 'SERVICIO', interestLevel: 'ALTO' };
    assert.equal(stageFor('necesito mantenimiento', 'NUEVO', classification), 'NEGOCIANDO');
  });

  test('pedir una cantidad pasa a NEGOCIANDO', () => {
    assert.equal(stageFor('quiero 2 cajas'), 'NEGOCIANDO');
  });
});

describe('Embudo automatico: cierre de compra', () => {
  test('"lo compro" cierra la etapa', () => {
    assert.equal(stageFor('Listo, lo compro'), 'CERRADO');
  });

  test('"lo quiero" cierra la etapa', () => {
    assert.equal(stageFor('Sí, lo quiero'), 'CERRADO');
  });

  test('"lo quiero ver" solo negocia, no cierra', () => {
    assert.equal(stageFor('Lo quiero ver primero'), 'NEGOCIANDO');
  });

  test('confirmar pago o transferencia cierra la etapa', () => {
    assert.equal(stageFor('Ya pagué, te mando el voucher'), 'CERRADO');
    assert.equal(stageFor('Ya transferí el monto'), 'CERRADO');
  });

  test('confirmar el pedido cierra la etapa', () => {
    assert.equal(stageFor('Confirmo el pedido'), 'CERRADO');
  });

  test('un pago en ingles tambien cierra', () => {
    assert.equal(stageFor("I'll take it"), 'CERRADO');
    assert.equal(stageFor('I paid already'), 'CERRADO');
  });
});

describe('Embudo automatico: sin falsos positivos ni retrocesos', () => {
  test('un "no" explicito no mueve la etapa', () => {
    assert.equal(stageFor('No lo quiero, gracias'), null);
    assert.equal(stageFor('No me interesa'), null);
  });

  test('preguntar si aceptan Yape no cierra la venta', () => {
    assert.equal(stageFor('¿Aceptan Yape?'), null);
  });

  test('"aprecio" no se confunde con "precio"', () => {
    assert.equal(stageFor('Te aprecio mucho'), null);
  });

  test('CERRADO no retrocede ni se vuelve a tocar', () => {
    assert.equal(stageFor('Hola, ¿precio?', 'CERRADO'), null);
    assert.equal(stageFor('Lo compro', 'CERRADO'), null);
  });

  test('NEGOCIANDO no vuelve a NUEVO', () => {
    assert.equal(stageFor('Hola', 'NEGOCIANDO'), null);
  });

  test('el opt-out no mueve la etapa', () => {
    assert.equal(stageFor('BAJA', 'NUEVO'), null);
  });
});

describe('Embudo automatico: SQL solo avanza', () => {
  test('advanceFunnelStage envia el orden de etapas y solo avanza', async () => {
    fakePg.reset();
    fakePg.handler = async () => ({ rows: [{ id: 5, funnel_stage: 'NEGOCIANDO' }], rowCount: 1 });

    const row = await customerModel.advanceFunnelStage(5, 'NEGOCIANDO');
    const call = fakePg.calls.find(
      (c) => c.text.includes('UPDATE customers') && c.text.includes('funnel_stage')
    );

    assert.ok(call, 'debe ejecutar el UPDATE de funnel_stage');
    assert.match(call.text, /CASE funnel_stage WHEN 'NUEVO' THEN 1/);
    assert.match(call.text, /< \$3/);
    assert.deepEqual(call.params, [5, 'NEGOCIANDO', 2]);
    assert.equal(row.funnel_stage, 'NEGOCIANDO');
  });

  test('una etapa invalida no consulta la base', async () => {
    fakePg.reset();
    const row = await customerModel.advanceFunnelStage(5, 'PERDIDO');
    assert.equal(row, null);
    assert.equal(fakePg.calls.length, 0);
  });
});

describe('Embudo automatico: advanceFromMessage', () => {
  test('avanza y devuelve la etapa aplicada', async () => {
    const original = customerModel.advanceFunnelStage;
    let received = null;
    customerModel.advanceFunnelStage = async (id, stage) => {
      received = { id, stage };
      return { id, funnel_stage: stage };
    };
    try {
      const applied = await funnel.advanceFromMessage(
        { id: 9, funnel_stage: 'NUEVO', status: 'ACTIVE' },
        '¿Cuánto está la caja?'
      );
      assert.equal(applied, 'NEGOCIANDO');
      assert.deepEqual(received, { id: 9, stage: 'NEGOCIANDO' });
    } finally {
      customerModel.advanceFunnelStage = original;
    }
  });

  test('no toca clientes bloqueados ni mensajes sin senal', async () => {
    const original = customerModel.advanceFunnelStage;
    let called = false;
    customerModel.advanceFunnelStage = async () => {
      called = true;
      return { id: 1 };
    };
    try {
      assert.equal(
        await funnel.advanceFromMessage({ id: 1, status: 'BLOCKED', funnel_stage: 'NUEVO' }, '¿precio?'),
        null
      );
      assert.equal(await funnel.advanceFromMessage({ id: 2, status: 'ACTIVE', funnel_stage: 'NUEVO' }, 'Hola'), null);
      assert.equal(called, false);
    } finally {
      customerModel.advanceFunnelStage = original;
    }
  });
});
