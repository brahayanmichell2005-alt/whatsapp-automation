// Utilidades para que la bitacora HTTP nunca guarde secretos en claro.
//
// El panel abre archivos multimedia con /api/messages/:id/media?token=<JWT>
// (el <img>/<a> del navegador no puede mandar cabecera Authorization). El
// serializador por defecto de pino-http registra req.url completa, asi que ese
// JWT terminaria en los logs de Vercel. Aqui se reemplazan los valores de los
// parametros sensibles antes de registrar la peticion.

const SECRET_QUERY_PARAMS = [
  'token',
  'access_token',
  'refresh_token',
  'api_key',
  'apikey',
  'key',
  'secret',
  'password',
  'auth',
  'authorization',
];

function isSecretParam(name) {
  return SECRET_QUERY_PARAMS.includes(String(name || '').toLowerCase());
}

function decodeKey(rawKey) {
  try {
    return decodeURIComponent(rawKey);
  } catch (err) {
    return rawKey;
  }
}

// Reemplaza solo el valor de los parametros sensibles de la query string,
// conservando el resto de la URL (ruta, otros parametros, hash).
function redactUrl(url) {
  if (typeof url !== 'string' || !url) return url;
  const queryIndex = url.indexOf('?');
  if (queryIndex === -1) return url;

  const base = url.slice(0, queryIndex);
  const afterQuery = url.slice(queryIndex + 1);
  const hashIndex = afterQuery.indexOf('#');
  const query = hashIndex === -1 ? afterQuery : afterQuery.slice(0, hashIndex);
  const hash = hashIndex === -1 ? '' : afterQuery.slice(hashIndex);

  const cleanQuery = query
    .split('&')
    .map((pair) => {
      if (!pair) return pair;
      const eq = pair.indexOf('=');
      const rawKey = eq === -1 ? pair : pair.slice(0, eq);
      if (!isSecretParam(decodeKey(rawKey))) return pair;
      return `${rawKey}=[Redacted]`;
    })
    .join('&');

  return `${base}?${cleanQuery}${hash}`;
}

// Version para el objeto req.query ya parseado por Express.
function redactQuery(query) {
  if (!query || typeof query !== 'object') return query;
  const clean = {};
  for (const [key, value] of Object.entries(query)) {
    clean[key] = isSecretParam(key) ? '[Redacted]' : value;
  }
  return clean;
}

// Serializador de peticiones para pino-http: solo datos utiles para depurar
// y sin cabeceras (que pino-http ya redacta con su opcion `redact`).
function serializeRequest(req) {
  if (!req) return req;
  return {
    id: req.id,
    method: req.method,
    url: redactUrl(req.url),
    query: redactQuery(req.query),
    remoteAddress: req.remoteAddress,
    remotePort: req.remotePort,
  };
}

module.exports = { SECRET_QUERY_PARAMS, redactUrl, redactQuery, serializeRequest };
