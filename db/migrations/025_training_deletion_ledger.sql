BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS public.training_deletion_ledger (
  marker bigint PRIMARY KEY,
  tenant uuid,
  session_id uuid NOT NULL,
  scope text NOT NULL CHECK (scope = 'training-turn'),
  target uuid NOT NULL
);
CREATE TABLE IF NOT EXISTS public.training_deletion_cursor (
  singleton boolean PRIMARY KEY CHECK (singleton),
  marker bigint NOT NULL,
  oldest_required bigint NOT NULL DEFAULT 1 CHECK (oldest_required BETWEEN 1 AND marker + 1)
);
INSERT INTO public.training_deletion_cursor(singleton, marker)
SELECT true, COALESCE(max(marker), 0) FROM public.training_deletion_ledger ON CONFLICT DO NOTHING;
REVOKE ALL ON public.training_deletion_cursor, public.training_deletion_ledger FROM PUBLIC;

CREATE TABLE IF NOT EXISTS public.training_backup_eligibility (
  backup_id text PRIMARY KEY,
  snapshot_marker bigint NOT NULL CHECK (snapshot_marker >= 0),
  eligible_from timestamptz NOT NULL,
  eligible_until timestamptz NOT NULL CHECK (eligible_until > eligible_from)
);
REVOKE ALL ON public.training_backup_eligibility FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.training_required_floor() RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE cursor_marker bigint; retained_floor bigint; required_floor bigint; latest bigint;
BEGIN
  SELECT marker, oldest_required INTO STRICT cursor_marker, retained_floor
    FROM public.training_deletion_cursor WHERE singleton FOR UPDATE;
  SELECT min(snapshot_marker)+1, max(snapshot_marker) INTO required_floor, latest
    FROM public.training_backup_eligibility
    WHERE statement_timestamp() >= eligible_from AND statement_timestamp() < eligible_until;
  IF required_floor IS NULL OR required_floor < retained_floor OR latest > cursor_marker THEN
    RAISE EXCEPTION 'backup eligibility is missing or incompatible with retained history' USING ERRCODE = '0A000';
  END IF;
  RETURN required_floor;
END;
$$;
REVOKE ALL ON FUNCTION public.training_required_floor() FROM PUBLIC;

CREATE TABLE IF NOT EXISTS public.training_deletion_scope (
  session_id uuid PRIMARY KEY,
  tenant uuid NOT NULL
);
REVOKE ALL ON public.training_deletion_scope FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.remember_training_deletion_scope() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  INSERT INTO public.training_deletion_scope VALUES (NEW.session_id, NEW.tenant)
    ON CONFLICT (session_id) DO UPDATE SET tenant = EXCLUDED.tenant;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.remember_training_deletion_scope() FROM PUBLIC;
CREATE OR REPLACE FUNCTION public.wire_training_deletion_scope() RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  CREATE OR REPLACE TRIGGER remember_training_deletion_scope AFTER INSERT OR UPDATE OF tenant, session_id
    ON public.coach_assignment FOR EACH ROW EXECUTE FUNCTION public.remember_training_deletion_scope();
  INSERT INTO public.training_deletion_scope SELECT session_id, tenant FROM public.coach_assignment
    ON CONFLICT (session_id) DO UPDATE SET tenant = EXCLUDED.tenant;
END;
$$;
REVOKE ALL ON FUNCTION public.wire_training_deletion_scope() FROM PUBLIC;
DO $$ BEGIN
  IF pg_catalog.to_regclass('public.coach_assignment') IS NOT NULL THEN
    PERFORM public.wire_training_deletion_scope();
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.protect_training_deletion_scope() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    RAISE EXCEPTION 'scope history cannot be truncated' USING ERRCODE = '0A000';
  END IF;
  IF EXISTS (SELECT FROM public.sessions WHERE id = OLD.session_id)
    OR EXISTS (SELECT FROM public.training_session_messages WHERE session_id = OLD.session_id)
    OR EXISTS (SELECT FROM public.training_deletion_ledger WHERE session_id = OLD.session_id) THEN
    RAISE EXCEPTION 'scope history is still in use' USING ERRCODE = '0A000';
  END IF;
  RETURN OLD;
END;
$$;
REVOKE ALL ON FUNCTION public.protect_training_deletion_scope() FROM PUBLIC;
CREATE OR REPLACE TRIGGER protect_training_deletion_scope BEFORE DELETE ON public.training_deletion_scope
  FOR EACH ROW EXECUTE FUNCTION public.protect_training_deletion_scope();
CREATE OR REPLACE TRIGGER reject_training_deletion_scope_truncate BEFORE TRUNCATE ON public.training_deletion_scope
  FOR EACH STATEMENT EXECUTE FUNCTION public.protect_training_deletion_scope();

CREATE OR REPLACE FUNCTION public.protect_training_deletion_history() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE floor_marker bigint;
BEGIN
  IF TG_OP <> 'DELETE' THEN
    RAISE EXCEPTION 'deletion history cannot be rewritten' USING ERRCODE = '0A000';
  END IF;
  floor_marker := public.training_required_floor();
  IF floor_marker <> (SELECT oldest_required FROM public.training_deletion_cursor WHERE singleton) THEN
    RAISE EXCEPTION 'retention floor does not match eligible backups' USING ERRCODE = '0A000';
  END IF;
  IF OLD.marker >= floor_marker THEN
    RAISE EXCEPTION 'marker belongs to the protected replay range' USING ERRCODE = '0A000';
  END IF;
  RETURN OLD;
END;
$$;
REVOKE ALL ON FUNCTION public.protect_training_deletion_history() FROM PUBLIC;
CREATE OR REPLACE TRIGGER protect_training_deletion_history BEFORE UPDATE OR DELETE
  ON public.training_deletion_ledger FOR EACH ROW EXECUTE FUNCTION public.protect_training_deletion_history();
CREATE OR REPLACE TRIGGER reject_training_deletion_ledger_truncate BEFORE TRUNCATE
  ON public.training_deletion_ledger FOR EACH STATEMENT EXECUTE FUNCTION public.protect_training_deletion_history();

CREATE OR REPLACE FUNCTION public.capture_training_turn_deletion() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  next_marker bigint;
  assigned_tenant uuid;
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    RAISE EXCEPTION 'training messages must be deleted with row-level capture' USING ERRCODE = '0A000';
  END IF;
  SELECT tenant INTO assigned_tenant FROM public.training_deletion_scope WHERE session_id = OLD.session_id;
  UPDATE public.training_deletion_cursor SET marker = marker + 1
    WHERE singleton RETURNING marker INTO STRICT next_marker;
  INSERT INTO public.training_deletion_ledger(marker, tenant, session_id, scope, target)
    VALUES (next_marker, assigned_tenant, OLD.session_id, 'training-turn', OLD.id);
  RETURN OLD;
END;
$$;
REVOKE ALL ON FUNCTION public.capture_training_turn_deletion() FROM PUBLIC;
CREATE OR REPLACE TRIGGER capture_training_turn_deletion BEFORE DELETE ON public.training_session_messages
  FOR EACH ROW EXECUTE FUNCTION public.capture_training_turn_deletion();
ALTER TABLE public.training_session_messages ENABLE ALWAYS TRIGGER capture_training_turn_deletion;
CREATE OR REPLACE TRIGGER reject_training_message_truncate BEFORE TRUNCATE ON public.training_session_messages
  FOR EACH STATEMENT EXECUTE FUNCTION public.capture_training_turn_deletion();
ALTER TABLE public.training_session_messages ENABLE ALWAYS TRIGGER reject_training_message_truncate;
COMMIT;
