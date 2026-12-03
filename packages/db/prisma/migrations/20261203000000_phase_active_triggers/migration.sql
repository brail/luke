-- A retired phase receives no work (#251, owner decision #44 a), whoever writes.
-- Existing rows are neither scanned nor rewritten: a row, event or template item saved on a phase
-- before it was retired stays editable while its phase is left as it is.
-- Apply once through Prisma Migrate; this migration is not idempotent.
--
-- Lock order:
--   rows, events, template items: the written row (held by INSERT/UPDATE), then its phase FOR SHARE.
--   phases: the phase (held by UPDATE); the use checks take no row locks.
-- A retirement and a write naming the same phase therefore serialize on the phase row: whichever
-- commits second sees the first.
--
-- Isolation: the guarantee holds under READ COMMITTED, the PostgreSQL default and the only level
-- Luke uses. Each check reads a fresh snapshot after its lock wait (VOLATILE functions). Under
-- REPEATABLE READ, the retirement check reads its transaction's snapshot and can miss a concurrent
-- write's commit.

CREATE FUNCTION public.phase_is_active(phase_id text)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
AS $$
DECLARE
  active boolean;
BEGIN
  -- By id, never filtered on "isActive": the lock must be taken on a retired phase too.
  SELECT p."isActive"
    INTO active
    FROM public.phases AS p
    WHERE p.id = phase_id
    FOR SHARE;

  -- A missing phase is the existing foreign key's responsibility.
  RETURN active IS NOT FALSE;
END;
$$;

CREATE FUNCTION public.check_row_phase_active()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
AS $$
BEGIN
  IF NEW."phaseId" IS NULL THEN
    RETURN NEW;
  END IF;

  -- Only a new use of the phase: an insert, a move to it, or a reopening on it.
  IF TG_OP = 'UPDATE'
     AND NEW."phaseId" IS NOT DISTINCT FROM OLD."phaseId"
     AND NOT (OLD."completedAt" IS NOT NULL AND NEW."completedAt" IS NULL) THEN
    RETURN NEW;
  END IF;

  IF NOT public.phase_is_active(NEW."phaseId") THEN
    RAISE EXCEPTION USING
      ERRCODE = 'LK002',
      CONSTRAINT = 'phase_active',
      MESSAGE = 'A row cannot be put, or reopened, on a retired phase.';
  END IF;

  RETURN NEW;
END;
$$;

CREATE FUNCTION public.check_event_phase_active()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
AS $$
BEGIN
  IF NEW."phaseId" IS NULL OR NEW."cancelledAt" IS NOT NULL THEN
    RETURN NEW;
  END IF;

  -- Only a new use of the phase: an insert, a move to it, or an uncancel.
  IF TG_OP = 'UPDATE'
     AND NEW."phaseId" IS NOT DISTINCT FROM OLD."phaseId"
     AND OLD."cancelledAt" IS NULL THEN
    RETURN NEW;
  END IF;

  IF NOT public.phase_is_active(NEW."phaseId") THEN
    RAISE EXCEPTION USING
      ERRCODE = 'LK002',
      CONSTRAINT = 'phase_active',
      MESSAGE = 'An active event cannot be put, or restored, on a retired phase.';
  END IF;

  RETURN NEW;
END;
$$;

CREATE FUNCTION public.check_template_item_phase_active()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
AS $$
BEGIN
  IF NEW."phaseId" IS NULL THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' AND NEW."phaseId" IS NOT DISTINCT FROM OLD."phaseId" THEN
    RETURN NEW;
  END IF;

  IF NOT public.phase_is_active(NEW."phaseId") THEN
    RAISE EXCEPTION USING
      ERRCODE = 'LK002',
      CONSTRAINT = 'phase_active',
      MESSAGE = 'A template item cannot be put on a retired phase.';
  END IF;

  RETURN NEW;
END;
$$;

CREATE FUNCTION public.check_phase_retirement()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
AS $$
BEGIN
  -- UPDATE already holds the phase row.
  -- Do not lock rows, events or template items here: that would invert the writers' order.
  IF EXISTS (
    SELECT 1 FROM public.collection_layout_rows AS r
    WHERE r."phaseId" = NEW.id AND r."completedAt" IS NULL
  ) OR EXISTS (
    SELECT 1 FROM public.calendar_events AS e
    WHERE e."phaseId" = NEW.id AND e."cancelledAt" IS NULL
  ) OR EXISTS (
    SELECT 1 FROM public.milestone_template_items AS i
    WHERE i."phaseId" = NEW.id
  ) THEN
    RAISE EXCEPTION USING
      ERRCODE = 'LK002',
      CONSTRAINT = 'phase_active',
      MESSAGE = 'A phase used by open rows, active events or template items cannot be retired.';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER collection_layout_row_phase_active
BEFORE INSERT OR UPDATE OF "phaseId", "completedAt"
ON public.collection_layout_rows
FOR EACH ROW
EXECUTE FUNCTION public.check_row_phase_active();

CREATE TRIGGER calendar_event_phase_active
BEFORE INSERT OR UPDATE OF "phaseId", "cancelledAt"
ON public.calendar_events
FOR EACH ROW
EXECUTE FUNCTION public.check_event_phase_active();

CREATE TRIGGER milestone_template_item_phase_active
BEFORE INSERT OR UPDATE OF "phaseId"
ON public.milestone_template_items
FOR EACH ROW
EXECUTE FUNCTION public.check_template_item_phase_active();

CREATE TRIGGER phase_retirement_unused
BEFORE UPDATE OF "isActive"
ON public.phases
FOR EACH ROW
WHEN (
  OLD."isActive" IS TRUE
  AND NEW."isActive" IS FALSE
)
EXECUTE FUNCTION public.check_phase_retirement();
