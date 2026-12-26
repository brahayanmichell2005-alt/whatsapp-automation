// Diagnostico manual de la tabla `messages` (restricciones CHECK e indices).
// Uso local, con las mismas variables de entorno que el backend (.env o
// variables del sistema):
//   node backend/src/database/diag-check.js
//
// La cadena de conexion se lee de DATABASE_URL (o DIRECT_URL). No se guardan
// credenciales ni rutas absolutas en este archivo.
const path = require('path');

require('dotenv').config({ path: path.join(__dirname, '../../../.env') });
require('dotenv').config({ path: path.join(__dirname, '../../.env') });

const { Client } = require('pg');

const connectionString = process.env.DATABASE_URL || process.env.DIRECT_URL;

(async () => {
  if (!connectionString) {
    console.error('Falta DATABASE_URL (o DIRECT_URL) en el entorno o en .env');
    process.exit(1);
  }

  const client = new Client({ connectionString, ssl: { rejectUnauthorized: false } });
  await client.connect();
  const chk = await client.query(
    `SELECT conname, pg_get_constraintdef(oid) AS def
     FROM pg_constraint
     WHERE conrelid = 'messages'::regclass AND contype = 'c'`
  );
  console.log('CHECKs messages:', JSON.stringify(chk.rows, null, 1));
  const idx = await client.query(`SELECT indexname FROM pg_indexes WHERE tablename = 'messages'`);
  console.log('indices:', idx.rows.map((r) => r.indexname).join(', '));
  await client.end();
})().catch((e) => {
  console.error('ERR', e.message);
  process.exit(1);
});
