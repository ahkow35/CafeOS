-- Special Leave with café-defined types (PR B).
--
-- Adds special_leave_types (café-scoped, owner-managed list; retired types stay readable on old
-- requests), lets leave_requests.leave_type be 'special', and adds leave_requests.special_leave_type_id
-- (set if and only if leave_type = 'special', and tied to the SAME café by a composite foreign key).
-- Seeds 'Compassionate' and 'Hospitalisation' for every café that has no types yet.
--
-- Additive and safe for old code: the app that is live today only writes 'annual' / 'medical' with a
-- NULL type id, which every new constraint accepts. Safe to re-run: every step is guarded, and the seed
-- only touches cafés with no rows at all in special_leave_types (so a renamed or retired type is never
-- brought back). One transaction: all or nothing.
--
-- Also widens the audit trigger so a deleted special request is not logged as "refunded": special leave
-- never touches a balance. The only change to log_leave_change() is that one expression.
--
-- Rollback (forward-fix preferred; only if NO special request exists):
--   ALTER TABLE public.leave_requests DROP CONSTRAINT leave_requests_special_type_fk,
--     DROP CONSTRAINT leave_requests_special_type_consistent, DROP CONSTRAINT leave_requests_leave_type_check,
--     DROP COLUMN special_leave_type_id;
--   ALTER TABLE public.leave_requests ADD CONSTRAINT leave_requests_leave_type_check
--     CHECK (leave_type IN ('annual', 'medical'));
--   DROP TABLE public.special_leave_types;

BEGIN;

-- Live table: give up after 5 seconds instead of queueing every leave request behind a long-running
-- query while waiting for the lock. If it times out, nothing was written: run the file again.
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS public.special_leave_types (
    id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    cafe_id     UUID NOT NULL REFERENCES public.cafes(id) ON DELETE CASCADE,
    name        TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 60),
    active      BOOLEAN NOT NULL DEFAULT TRUE,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT special_leave_types_cafe_id_id_key UNIQUE (cafe_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS special_leave_types_active_name_key
    ON public.special_leave_types (cafe_id, lower(btrim(name))) WHERE active;

DROP TRIGGER IF EXISTS trg_assert_cafe_match ON public.special_leave_types;
CREATE TRIGGER trg_assert_cafe_match
    BEFORE INSERT OR UPDATE ON public.special_leave_types
    FOR EACH ROW EXECUTE FUNCTION public.assert_cafe_match();

ALTER TABLE public.leave_requests ADD COLUMN IF NOT EXISTS special_leave_type_id UUID;

-- Replace the old leave_type check (it only allows annual and medical). Found by what it says, not by
-- name, because the name it was given on production may differ from a fresh database's.
DO $$
DECLARE
    c RECORD;
BEGIN
    FOR c IN
        SELECT conname FROM pg_constraint
         WHERE conrelid = 'public.leave_requests'::regclass
           AND contype = 'c'
           AND pg_get_constraintdef(oid) LIKE '%leave_type%'
           AND pg_get_constraintdef(oid) NOT LIKE '%special%'
    LOOP
        EXECUTE format('ALTER TABLE public.leave_requests DROP CONSTRAINT %I', c.conname);
    END LOOP;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                    WHERE conrelid = 'public.leave_requests'::regclass
                      AND conname = 'leave_requests_leave_type_check') THEN
        ALTER TABLE public.leave_requests ADD CONSTRAINT leave_requests_leave_type_check
            CHECK (leave_type IN ('annual', 'medical', 'special'));
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                    WHERE conrelid = 'public.leave_requests'::regclass
                      AND conname = 'leave_requests_special_type_consistent') THEN
        ALTER TABLE public.leave_requests ADD CONSTRAINT leave_requests_special_type_consistent
            CHECK ((leave_type = 'special') = (special_leave_type_id IS NOT NULL));
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                    WHERE conrelid = 'public.leave_requests'::regclass
                      AND conname = 'leave_requests_special_type_fk') THEN
        ALTER TABLE public.leave_requests ADD CONSTRAINT leave_requests_special_type_fk
            FOREIGN KEY (cafe_id, special_leave_type_id)
            REFERENCES public.special_leave_types (cafe_id, id);
    END IF;
END $$;

INSERT INTO public.special_leave_types (cafe_id, name)
SELECT c.id, n.name
  FROM public.cafes c
 CROSS JOIN (VALUES ('Compassionate'), ('Hospitalisation')) AS n(name)
 WHERE NOT EXISTS (SELECT 1 FROM public.special_leave_types t WHERE t.cafe_id = c.id);

CREATE OR REPLACE FUNCTION public.log_leave_change()
RETURNS TRIGGER AS $$
DECLARE
    actor UUID := public.current_actor_id();
BEGIN
    IF actor IS NULL THEN
        RETURN COALESCE(NEW, OLD);
    END IF;

    IF TG_OP = 'INSERT' THEN
        -- Only owners can insert an already-approved row (self-approval); anything
        -- else starts pending and gets its first audit row from the UPDATE branch.
        IF NEW.status = 'approved' THEN
            INSERT INTO public.audit_log (actor_id, impersonator_id, cafe_id, action, entity, entity_id, diff)
            VALUES (
                actor,
                public.current_impersonator_id(),
                NEW.cafe_id,
                'approve',
                'leave_request',
                NEW.id,
                jsonb_build_object(
                    'status', jsonb_build_array(NULL, 'approved'),
                    'days_requested', NEW.days_requested,
                    'leave_type', NEW.leave_type,
                    'self_approved', true
                )
            );
        END IF;
        RETURN NEW;

    ELSIF TG_OP = 'DELETE' THEN
        INSERT INTO public.audit_log (actor_id, impersonator_id, cafe_id, action, entity, entity_id, diff)
        VALUES (
            actor,
            public.current_impersonator_id(),
            OLD.cafe_id,
            'delete',
            'leave_request',
            OLD.id,
            jsonb_build_object(
                'status', jsonb_build_array(OLD.status, NULL),
                'days_requested', OLD.days_requested,
                'leave_type', OLD.leave_type,
                'refunded', (OLD.status IN ('pending_manager', 'pending_owner', 'approved') AND OLD.leave_type <> 'special')
            )
        );
        RETURN OLD;

    ELSE -- TG_OP = 'UPDATE'
        IF OLD.status IS DISTINCT FROM NEW.status THEN
            INSERT INTO public.audit_log (actor_id, impersonator_id, cafe_id, action, entity, entity_id, diff)
            VALUES (
                actor,
                public.current_impersonator_id(),
                NEW.cafe_id,
                CASE NEW.status
                    WHEN 'approved' THEN 'approve'
                    WHEN 'rejected' THEN 'reject'
                    ELSE 'update'
                END,
                'leave_request',
                NEW.id,
                jsonb_build_object('status', jsonb_build_array(OLD.status, NEW.status))
            );
        END IF;
        RETURN NEW;
    END IF;
END;
$$ LANGUAGE plpgsql;

COMMIT;
