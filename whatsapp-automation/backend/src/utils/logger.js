// Logger central del sistema (Seccion 30 - Logs).
// Todos los modulos deben loguear a traves de aqui, nunca con console.log,
// para mantener logs estructurados y consistentes.

const pino = require('pino');
const env = require('../config/env');

// pino-pretty (colores) solo en desarrollo: en Vercel los logs deben ser JSON.
const isDev = env.NODE_ENV !== 'production';

const logger = pino({
  level: process.env.LOG_LEVEL || 'info',
  // Defensa en profundidad: cualquier log estructurado que incluya un objeto
  // con estos campos se guarda redactado, aunque el llamador lo haya pasado
  // por descuido (ademas de la redaccion de pino-http en app.js).
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      'req.headers["x-webhook-token"]',
      'authorization',
      'token',
      'password',
      'apiKey',
      'api_key',
      'secret',
      'password_hash',
      'err.config.headers.authorization',
      'err.config.headers.Authorization',
    ],
    censor: '[Redacted]',
  },
  transport: isDev
    ? {
        target: 'pino-pretty',
        options: { colorize: true, translateTime: 'SYS:standard' },
      }
    : undefined,
});

module.exports = logger;
