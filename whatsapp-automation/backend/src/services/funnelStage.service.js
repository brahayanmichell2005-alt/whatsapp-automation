// Etapa automatica del embudo de ventas.
//
// El interes (PRODUCTO / SERVICIO / INDECISO) ya se clasificaba solo, pero la
// etapa (NUEVO -> NEGOCIANDO -> CERRADO) solo cambiaba a mano. Este servicio
// la avanza con lo que escribe el cliente:
//   - CERRADO   : confirma compra o pago ("lo compro", "ya pague").
//   - NEGOCIANDO: pregunta precio/stock, pide cotizacion, muestra interes.
// Nunca retrocede: la actualizacion SQL solo aplica si la etapa destino es
// mayor que la actual, y una etapa puesta a mano se respeta.

const customerModel = require('../models/customer.model');
const rulesService = require('./rules.service');
const logger = require('../utils/logger');

const STAGE_ORDER = { NUEVO: 1, NEGOCIANDO: 2, CERRADO: 3 };

function normalize(text) {
  return (text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

// Frases que indican que el cliente ya cerro la compra o realizo el pago.
// "Lo quiero" se acepta solo si no va seguido de "ver / pensar / consultar":
// "lo quiero ver" es interes, no una venta.
const PURCHASE_PATTERNS = [
  /\b(ya\s+)?(lo|la|los|las)\s+(compro|compre|comprare|compraria)\b/,
  /\b(me\s+lo|me\s+la|me\s+los|me\s+las)\s+llevo\b/,
  /\b(lo|la|los|las)\s+tomo\b/,
  /\b(lo|la)\s+quiero\b(?!\s+(ver|revisar|pensar|consultar|saber|averiguar|comprar|cotizar))/,
  /\b(ya\s+)?(pague|pagado|realice\s+el\s+pago|hice\s+el\s+pago)\b/,
  /\b(ya\s+)?(transferi|deposite|yapee|te\s+yape|hice\s+(un\s+)?yape)\b/,
  /\b(te|le)\s+(mando|envio|adjunto)\s+(el\s+)?(comprobante|voucher|captura)\b/,
  /\b(confirmo|confirmado|confirmamos)\s+(el\s+|mi\s+|su\s+)?(pedido|pago|compra|orden)\b/,
  /\b(cerramos|trato\s+hecho|venta\s+concretada|vendido)\b/,
  /\b(i\s*(?:'ll| will)?\s*take\s+it|i\s+paid|sold)\b/,
];

// Señales de que la conversacion ya es comercial (aun sin cerrar).
const NEGOTIATION_PATTERNS = [
  /\b(precio|precios|cuanto\s+(cuesta|vale|sale|es|seria|por|esta)|a\s+cuanto|a\s+como|costo|valor)\b/,
  /\b(stock|disponib\w*|existencia|hay\s+(stock|disponible|unidades))\b/,
  /\b(cotiza\w*|presupuesto|lista\s+de\s+precios)\b/,
  /\b(catalogo|producto|productos|modelo|marca|garantia)\b/,
  /\b(me\s+interesa|me\s+interesan|estoy\s+interesad\w*)\b/,
  /\b(necesito|busco|quiero\s+(saber|comprar|uno|una|dos|tres|cotizar))\b/,
  /\b(informacion|informes|detalles|caracteristicas|especificaciones)\b/,
  /\b(envio|delivery|mayorista|por\s+(caja|docena|unidad)|cuantas\s+unidades)\b/,
  /\b(quiero|necesito|dame|mandame|env[ií]ame)\s+\d+/,
  /\b(lo|la)\s+quiero\s+(ver|revisar)\b/,
];

// Un "no" explicito no debe mover la etapa (ni cerrar ni negociar).
const NEGATIVE_PATTERNS = [
  /\bno\s+(me\s+interesa|gracias)\b/,
  /\bno\s+(lo|la|los|las)\s+(quiero|compro|comprar|lleve|llevo)\b/,
  /\bno\s+(pague|compre|transferi|deposite)\b/,
];

function matches(patterns, text) {
  return patterns.some((re) => re.test(text));
}

function isPurchaseConfirmation(text) {
  return matches(PURCHASE_PATTERNS, normalize(text));
}

function isNegotiationSignal(text, classification) {
  const normalized = normalize(text);
  if (matches(NEGOTIATION_PATTERNS, normalized)) return true;
  if (!classification) return false;
  // El clasificador de reglas ya detecto interes comercial explicito.
  return (
    (classification.interestType === 'PRODUCTO' || classification.interestType === 'SERVICIO') &&
    (classification.interestLevel === 'ALTO' || classification.interestLevel === 'MEDIO')
  );
}

// Devuelve la etapa a la que hay que avanzar, o null si no corresponde.
// Es una funcion pura para poder probarla sin base de datos.
function detectTargetStage({ text, currentStage = 'NUEVO', classification = null }) {
  const normalized = normalize(text);
  if (!normalized.trim()) return null;

  const current = STAGE_ORDER[currentStage] ? currentStage : 'NUEVO';
  if (current === 'CERRADO') return null;
  if (matches(NEGATIVE_PATTERNS, normalized)) return null;

  if (isPurchaseConfirmation(normalized)) return 'CERRADO';
  if (current === 'NUEVO' && isNegotiationSignal(normalized, classification)) return 'NEGOCIANDO';
  return null;
}

// Aplica el avance sobre el cliente. No lanza: un fallo del embudo no debe
// romper la recepcion del mensaje ni la respuesta automatica.
async function advanceFromMessage(customer, text) {
  if (!customer || !customer.id) return null;
  if (customer.status === 'BLOCKED' || customer.status === 'ARCHIVED') return null;

  const clean = String(text || '').trim();
  if (!clean) return null;

  const classification = rulesService.classify(clean);
  const target = detectTargetStage({
    text: clean,
    currentStage: customer.funnel_stage || 'NUEVO',
    classification,
  });
  if (!target) return null;

  try {
    const updated = await customerModel.advanceFunnelStage(customer.id, target);
    if (updated) {
      logger.info(
        { customerId: customer.id, from: customer.funnel_stage || 'NUEVO', to: target },
        'Etapa del embudo actualizada automaticamente'
      );
    }
    return updated ? target : null;
  } catch (err) {
    logger.error({ err: err.message, customerId: customer.id }, 'No se pudo avanzar la etapa del embudo');
    return null;
  }
}

module.exports = {
  detectTargetStage,
  isPurchaseConfirmation,
  isNegotiationSignal,
  advanceFromMessage,
  STAGE_ORDER,
};
