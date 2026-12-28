-- GeoLoop: let territories with capture history be deleted
--
-- Run once in the Supabase SQL editor. Safe to rerun; changes no existing rows.
--
-- territory_ownership_log.territory_id referenced territories with no ON DELETE
-- rule, so record_room_loop() failed (23503) and rolled back whenever it had to
-- delete a territory that was in the log: capturing all of someone's territory,
-- or merging your own territories after one had been partly captured.
--
-- Deleting a territory now keeps its log rows with territory_id = NULL, so
-- capture counts (which count log rows per new_owner_id) stay correct.

BEGIN;

ALTER TABLE public.territory_ownership_log ALTER COLUMN territory_id DROP NOT NULL;

-- Drop the existing foreign key whatever it is called
DO $$
DECLARE
  v_name TEXT;
BEGIN
  FOR v_name IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
    WHERE c.contype = 'f'
      AND c.conrelid = 'public.territory_ownership_log'::regclass
      AND a.attname = 'territory_id'
  LOOP
    EXECUTE format('ALTER TABLE public.territory_ownership_log DROP CONSTRAINT %I', v_name);
  END LOOP;
END $$;

ALTER TABLE public.territory_ownership_log
  ADD CONSTRAINT territory_ownership_log_territory_id_fkey
  FOREIGN KEY (territory_id) REFERENCES public.territories (id) ON DELETE SET NULL;

COMMIT;
