// Script administrativo local para crear o restablecer un usuario ADMIN.
//
// Uso (los valores SIEMPRE se pasan por variables de entorno; nunca por
// argumentos de linea de comandos ni dentro del codigo):
//   PowerShell:
//     $env:DATABASE_URL="postgresql://..."; $env:ADMIN_EMAIL="admin@dominio.com"; $env:ADMIN_PASSWORD="<nueva contrasena larga>"; npm run reset:admin
//
// Que hace:
//   - Si el correo ya existe: actualiza el hash de la contrasena, deja el rol
//     en ADMIN y reactiva la cuenta (active = true).
//   - Si no existe: crea el usuario ADMIN activo.
//
// No imprime la contrasena, el hash ni la URL de la base. Al terminar cierra
// el pool para que el proceso devuelva el control.

const env = require('../src/config/env');
const { pool } = require('../src/config/database');
const authService = require('../src/services/auth.service');

const MIN_PASSWORD_LENGTH = 12;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function redact(text) {
  return String(text || '').replace(/postgres(?:ql)?:\/\/\S+/gi, '[url-redactada]');
}

async function run() {
  const email = String(process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD || '';

  if (!env.DATABASE_URL) {
    throw new Error('Falta DATABASE_URL en el entorno.');
  }
  if (!EMAIL_RE.test(email)) {
    throw new Error('Define ADMIN_EMAIL con un correo valido.');
  }
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`ADMIN_PASSWORD debe tener al menos ${MIN_PASSWORD_LENGTH} caracteres.`);
  }

  const passwordHash = await authService.hashPassword(password);
  const existing = await pool.query('SELECT id FROM users WHERE lower(email) = $1 LIMIT 1', [email]);

  let action;
  let row;
  if (existing.rows[0]) {
    const updated = await pool.query(
      `UPDATE users
       SET password_hash = $1, role = 'ADMIN', active = true
       WHERE id = $2
       RETURNING id, email, role, active`,
      [passwordHash, existing.rows[0].id]
    );
    action = 'actualizado';
    row = updated.rows[0];
  } else {
    const created = await pool.query(
      `INSERT INTO users (name, email, password_hash, role, active)
       VALUES ('Administrador', $1, $2, 'ADMIN', true)
       RETURNING id, email, role, active`,
      [email, passwordHash]
    );
    action = 'creado';
    row = created.rows[0];
  }

  console.log(
    `Administrador ${action}: id=${row.id} email=${row.email} rol=${row.role} activo=${row.active}`
  );
}

if (require.main === module) {
  run()
    .catch((err) => {
      console.error('No se pudo crear/restablecer el administrador:', redact(err && err.message ? err.message : err));
      process.exitCode = 1;
    })
    .finally(async () => {
      try {
        await pool.end();
      } catch (err) {
        // El pool pudo no haberse creado (p. ej. falto DATABASE_URL).
      }
    });
}

module.exports = { run, MIN_PASSWORD_LENGTH };
