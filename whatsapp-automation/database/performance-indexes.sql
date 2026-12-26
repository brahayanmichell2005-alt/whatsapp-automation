-- =====================================================================
-- whatsapp-automation - performance-indexes.sql  (PostgreSQL / Supabase)
--
-- Migracion ADITIVA e IDEMPOTENTE de la Fase 3: indices que acompanan a
-- las consultas paginadas/filtradas del panel, a la cola de envio y a
-- las campanas masivas. No borra datos ni columnas; se puede ejecutar
-- varias veces sin error.
--
-- Como usarlo: Supabase Dashboard -> SQL Editor -> New query ->
-- pega TODO este archivo -> Run. (Tambien vale en una BD creada con
-- database/schema.sql.)
--
-- Nota: en produccion estas columnas y la tabla campaigns ya existen;
-- los ADD COLUMN IF NOT EXISTS y el bloque DO son no-op alli.
-- =====================================================================

-- ---------------------------------------------------------------------
-- campaigns: necesaria para la FK de message_queue.campaign_id.
-- Misma definicion que backend/src/database/pro-suite.sql.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS campaigns (
  id            SERIAL PRIMARY KEY,
  name          TEXT NOT NULL,
  message       TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'DRAFT'
                CHECK (status IN ('DRAFT', 'SENDING', 'COMPLETED')),
  audience      JSONB NOT NULL DEFAULT '{}'::jsonb,
  total         INTEGER NOT NULL DEFAULT 0,
  sent          INTEGER NOT NULL DEFAULT 0,
  failed        INTEGER NOT NULL DEFAULT 0,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at  TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_campaigns_created ON campaigns (created_at DESC);
ALTER TABLE campaigns ENABLE ROW LEVEL SECURITY;

-- ---------------------------------------------------------------------
-- Columnas adicionales de message_queue usadas por campanas y por la
-- cola (solo se agregan si faltan; no se toca ninguna existente).
-- ---------------------------------------------------------------------
ALTER TABLE message_queue ADD COLUMN IF NOT EXISTS campaign_id INTEGER;
ALTER TABLE message_queue ADD COLUMN IF NOT EXISTS idempotency_key VARCHAR(200);
ALTER TABLE message_queue ADD COLUMN IF NOT EXISTS response_job_id INTEGER;
ALTER TABLE message_queue ADD COLUMN IF NOT EXISTS response_generation INTEGER;
ALTER TABLE message_queue ADD COLUMN IF NOT EXISTS uncertain_at TIMESTAMPTZ;

-- FK de campanas con el nombre que usa PostgreSQL por defecto.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_constraint
     WHERE conname = 'message_queue_campaign_id_fkey'
       AND conrelid = 'message_queue'::regclass
  ) THEN
    ALTER TABLE message_queue
      ADD CONSTRAINT message_queue_campaign_id_fkey
      FOREIGN KEY (campaign_id) REFERENCES campaigns(id);
  END IF;
END $$;

-- El estado UNCERTAIN (envio con resultado desconocido) debe estar
-- permitido por el CHECK. Si la restriccion ya lo incluye, no se toca.
DO $$
DECLARE
  def TEXT;
BEGIN
  SELECT pg_get_constraintdef(oid) INTO def
    FROM pg_constraint
   WHERE conname = 'message_queue_status_check'
     AND conrelid = 'message_queue'::regclass;

  IF def IS NULL OR def NOT LIKE '%UNCERTAIN%' THEN
    ALTER TABLE message_queue DROP CONSTRAINT IF EXISTS message_queue_status_check;
    ALTER TABLE message_queue
      ADD CONSTRAINT message_queue_status_check
      CHECK (status IN ('PENDING', 'PROCESSING', 'SENT', 'FAILED', 'CANCELLED', 'PAUSED', 'UNCERTAIN'));
  END IF;
END $$;

-- ---------------------------------------------------------------------
-- Columnas adicionales de products que el panel ya usa (catalogo).
-- ---------------------------------------------------------------------
ALTER TABLE products ADD COLUMN IF NOT EXISTS code TEXT;
ALTER TABLE products ADD COLUMN IF NOT EXISTS cost TEXT;
ALTER TABLE products ADD COLUMN IF NOT EXISTS box_price TEXT;
ALTER TABLE products ADD COLUMN IF NOT EXISTS units_per_box TEXT;
ALTER TABLE products ADD COLUMN IF NOT EXISTS unit_measure TEXT;
ALTER TABLE products ADD COLUMN IF NOT EXISTS producto TEXT;
ALTER TABLE products ADD COLUMN IF NOT EXISTS image_url TEXT;

-- ---------------------------------------------------------------------
-- Indices de rendimiento (todos idempotentes)
-- ---------------------------------------------------------------------

-- Historial de un chat: mensajes de una conversacion ordenados por id DESC
-- (listStatuses) y salto por id (listSince).
CREATE INDEX IF NOT EXISTS idx_messages_conversation_id_desc
  ON messages (conversation_id, id DESC);

-- Worker: siguiente lote PENDING ordenado por id y conteos por estado.
CREATE INDEX IF NOT EXISTS idx_queue_status_id
  ON message_queue (status, id);

-- Progreso de campanas por estado (progressFor / progress).
CREATE INDEX IF NOT EXISTS idx_queue_campaign_status
  ON message_queue (campaign_id, status);

-- Lista de clientes paginada: ORDER BY updated_at DESC, id DESC.
CREATE INDEX IF NOT EXISTS idx_customers_updated_id
  ON customers (updated_at DESC, id DESC);

-- Idempotencia de encolados (campanas y respuestas): una clave no nula
-- no puede repetirse. El indice parcial permite multiples NULL.
CREATE UNIQUE INDEX IF NOT EXISTS uq_message_queue_idempotency_key
  ON message_queue (idempotency_key)
  WHERE idempotency_key IS NOT NULL;
