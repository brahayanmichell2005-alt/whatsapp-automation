-- =====================================================================
-- whatsapp-automation - chat-sync.sql  (PostgreSQL / Supabase)
--
-- Migracion ADITIVA e IDEMPOTENTE de la sincronizacion del Chat en Vivo
-- con el historial real de WhatsApp (Evolution API / Baileys).
--
--   * whatsapp_sessions guarda el estado y el cursor de la sincronizacion
--     (sync_status, sync_cursor JSONB, marcas de tiempo y contadores).
--   * customers.avatar_url guarda la foto de perfil publica del contacto
--     cuando el proveedor la expone.
--   * Un indice por (conversation_id, created_at DESC, id DESC) acelera
--     la paginacion del historial y la vista previa del ultimo mensaje.
--
-- No borra datos ni columnas; se puede ejecutar varias veces sin error.
-- Como usarla: Supabase Dashboard -> SQL Editor -> New query -> pega TODO
-- este archivo -> Run. (Tambien vale sobre una BD creada con schema.sql.)
-- =====================================================================

-- ---------------------------------------------------------------------
-- whatsapp_sessions: estado/cursor de la sincronizacion con WhatsApp
-- ---------------------------------------------------------------------
ALTER TABLE whatsapp_sessions
  ADD COLUMN IF NOT EXISTS sync_status TEXT NOT NULL DEFAULT 'IDLE';
ALTER TABLE whatsapp_sessions
  ADD COLUMN IF NOT EXISTS sync_error TEXT;
ALTER TABLE whatsapp_sessions
  ADD COLUMN IF NOT EXISTS initial_sync_at TIMESTAMPTZ;
ALTER TABLE whatsapp_sessions
  ADD COLUMN IF NOT EXISTS last_sync_at TIMESTAMPTZ;
ALTER TABLE whatsapp_sessions
  ADD COLUMN IF NOT EXISTS sync_started_at TIMESTAMPTZ;
ALTER TABLE whatsapp_sessions
  ADD COLUMN IF NOT EXISTS sync_finished_at TIMESTAMPTZ;
ALTER TABLE whatsapp_sessions
  ADD COLUMN IF NOT EXISTS sync_cursor JSONB;
ALTER TABLE whatsapp_sessions
  ADD COLUMN IF NOT EXISTS sync_total_chats INTEGER NOT NULL DEFAULT 0;
ALTER TABLE whatsapp_sessions
  ADD COLUMN IF NOT EXISTS sync_done_chats INTEGER NOT NULL DEFAULT 0;

-- ---------------------------------------------------------------------
-- customers: foto de perfil publica de WhatsApp (si el proveedor la da)
-- ---------------------------------------------------------------------
ALTER TABLE customers
  ADD COLUMN IF NOT EXISTS avatar_url TEXT;

-- ---------------------------------------------------------------------
-- messages: historial paginado y vista previa del ultimo mensaje
-- ---------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_messages_conversation_created
  ON messages (conversation_id, created_at DESC, id DESC);

-- RLS (Supabase), igual que en whatsapp-session.sql: no-op si ya estaba.
ALTER TABLE whatsapp_sessions ENABLE ROW LEVEL SECURITY;
