-- =====================================================================
-- whatsapp-automation - attention-mode.sql  (PostgreSQL / Supabase)
--
-- Migracion ADITIVA e IDEMPOTENTE del modo de atencion por contacto.
--
-- Fuente unica de verdad: customers.ai_paused
--   FALSE -> AUTOMATICO (la IA responde)
--   TRUE  -> HUMANO     (la IA no responde; atiende el operador)
--
-- Convierte el estado legado conversations.status = 'HUMAN' al modo del
-- cliente y normaliza esas conversaciones a 'OPEN' (ciclo de vida). No
-- borra datos ni columnas; se puede ejecutar varias veces sin error.
--
-- Como usarla: Supabase Dashboard -> SQL Editor -> New query ->
-- pega TODO este archivo -> Run. (Tambien vale en una BD creada con
-- database/schema.sql.)
-- =====================================================================

ALTER TABLE customers
  ADD COLUMN IF NOT EXISTS ai_paused BOOLEAN NOT NULL DEFAULT FALSE;

-- 1) Si una conversacion estaba en modo legado HUMAN, el cliente pasa a
--    atencion humana (solo si aun no estaba marcado como pausado).
UPDATE customers c
   SET ai_paused = TRUE
 WHERE c.ai_paused = FALSE
   AND EXISTS (
     SELECT 1
       FROM conversations conv
      WHERE conv.customer_id = c.id
        AND conv.status = 'HUMAN'
   );

-- 2) El modo ya no vive en conversations.status: HUMAN -> OPEN.
--    (OPEN/PENDING/CLOSED siguen siendo estados de ciclo de vida.)
UPDATE conversations
   SET status = 'OPEN'
 WHERE status = 'HUMAN';
