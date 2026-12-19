-- Leave entitlement, 1 January reset and carry-forward (PR C), step 2 of 2: FREEZE AND SNAPSHOT.
--
-- Run db/migrations/2026-12-20-leave-entitlement-schema.sql FIRST. Apply THIS file by hand at a quiet time,
-- with Nyan's OK, and merge the pull request STRAIGHT AFTER it (until the new app is live, the old app
-- cannot change a balance or a role: see below).
--
-- ONE transaction, all or nothing, and safe to re-run: it does nothing at all if the cut-over record already
-- exists. In order:
--   (a) (only if the cut-over record is not there yet) locks cafe_memberships and leave_requests against writes (SHARE ROW EXCLUSIVE, reads still work), so any
--       in-flight old-app write finishes first or waits; the lock gives up after 5 seconds. IF THE FILE ABORTS
--       (lock timeout, or a deadlock with a live leave write) NOTHING WAS WRITTEN: simply run it again.
--   (b) installs the freeze trigger on cafe_memberships. The new app marks every transaction it opens with the
--       transaction-local setting cafeos.cutover = 'on'; the old app cannot. Without the mark the trigger refuses
--       any UPDATE that CHANGES annual_leave_balance, medical_leave_balance or role (an update that names them with
--       unchanged values, like the owner's hourly-rate save, still passes). On INSERT it sets a blank start_date
--       to today (Singapore) so an old-app hire is never treated as "joined before 2026", and sets
--       created_after_cutover = TRUE (a column the rollback never clears).
--   (c) for EVERY membership (any status) writes its 2026 annual and medical records from the frozen legacy
--       balance: entitlement by the normal rule (leave_entitlement(), values as they are now), adjustment =
--       legacy balance - (entitlement - days of its active requests that count to 2026). So Remaining 2026 equals
--       the legacy balance for everyone.
--   RE-RUN AFTER A ROLLBACK: if anyone was hired between the first freeze and the rollback (their membership is
--       flagged created_after_cutover), this file STOPS with an error that lists them and writes nothing. Their
--       legacy balance may be an unused default or a real figure the owner set, and the file cannot tell which,
--       so it does not guess. With Nyan, set each listed person's legacy annual_leave_balance and
--       medical_leave_balance to the figure they should start 2026 with, then clear the flag
--       (UPDATE public.cafe_memberships SET created_after_cutover = FALSE WHERE id IN (...)), then run this file again.
--   (d) writes the one cut-over record (write-once; time = the moment of the write, just before commit).
--
-- Old app after the freeze (the gap before the new app is live, and old previews): leave balance changes and
-- role changes fail with an error; hourly-rate, disable and new-hire inserts still work. The new app refuses
-- leave writes while the cut-over record is missing.
--
-- ROLLBACK (failed deploy after the freeze). Run this, in this order, as one transaction. It stops the freeze,
-- and removes the cut-over record and the snapshot records so a later re-run of this file starts clean.
-- Owner adjustments written by the new app are lost with the records: only roll back if the new app did not
-- go live. It can be run twice safely. The first statement alone is the "one line" that lets the old app write
-- balances again, but then re-running this file would do nothing: always run all of it.
--
-- ROLLBACK-BEGIN
-- BEGIN;
-- SET LOCAL lock_timeout = '5s';
-- DROP TRIGGER IF EXISTS trg_leave_cutover_freeze ON public.cafe_memberships;
-- DROP FUNCTION IF EXISTS public.leave_cutover_freeze();
-- DELETE FROM public.leave_years;
-- DELETE FROM public.leave_cutover;
-- COMMIT;
-- ROLLBACK-END

BEGIN;

SET LOCAL lock_timeout = '5s';

DO $mig$
BEGIN
    -- A finished cut-over is a no-op that never waits for a lock (checked before locking, so a re-run to confirm
    -- completion cannot be blocked by, or time out behind, a live write).
    IF EXISTS (SELECT 1 FROM public.leave_cutover) THEN
        RAISE NOTICE 'leave cut-over record exists: nothing to do';
        RETURN;
    END IF;

    -- (a)
    LOCK TABLE public.cafe_memberships, public.leave_requests IN SHARE ROW EXCLUSIVE MODE;

    -- Checked again under the locks: a cut-over that committed while we waited for them must not run twice.
    IF EXISTS (SELECT 1 FROM public.leave_cutover) THEN
        RAISE NOTICE 'leave cut-over record exists: nothing to do';
        RETURN;
    END IF;

    -- A re-run after a rollback with people hired in between: stop and name them, never guess their balance.
    DECLARE
        hired text;
    BEGIN
        SELECT string_agg(format('%s / %s (%s, membership %s)', c.slug, p.full_name, m.role, m.id), E'\n' ORDER BY c.slug, p.full_name)
          INTO hired
          FROM public.cafe_memberships m
          JOIN public.cafes c ON c.id = m.cafe_id
          JOIN public.profiles p ON p.id = m.user_id
         WHERE m.created_after_cutover;
        IF hired IS NOT NULL THEN
            RAISE EXCEPTION 'Leave cut-over stopped, nothing was written: these people were hired between an earlier cut-over and its rollback. Set their starting balances by hand and clear their created_after_cutover flag (see the file header), then run this file again.%', E'\n' || hired;
        END IF;
    END;

    -- (b)
    EXECUTE $fn$
        CREATE OR REPLACE FUNCTION public.leave_cutover_freeze()
        RETURNS TRIGGER LANGUAGE plpgsql AS $body$
        BEGIN
            IF TG_OP = 'INSERT' THEN
                NEW.start_date := COALESCE(NEW.start_date, (clock_timestamp() AT TIME ZONE 'Asia/Singapore')::date);
                NEW.created_after_cutover := TRUE;
                RETURN NEW;
            END IF;
            IF COALESCE(current_setting('cafeos.cutover', true), '') = 'on' THEN
                RETURN NEW;
            END IF;
            IF NEW.annual_leave_balance IS DISTINCT FROM OLD.annual_leave_balance
               OR NEW.medical_leave_balance IS DISTINCT FROM OLD.medical_leave_balance
               OR NEW.role IS DISTINCT FROM OLD.role THEN
                RAISE EXCEPTION 'Leave balances and roles can no longer be changed by this version of the app. Reload the page to get the new version.';
            END IF;
            RETURN NEW;
        END;
        $body$
    $fn$;

    DROP TRIGGER IF EXISTS trg_leave_cutover_freeze ON public.cafe_memberships;
    CREATE TRIGGER trg_leave_cutover_freeze
        BEFORE INSERT OR UPDATE ON public.cafe_memberships
        FOR EACH ROW EXECUTE FUNCTION public.leave_cutover_freeze();

    -- (c)
    INSERT INTO public.leave_years (cafe_id, user_id, year, kind, entitlement, adjustment)
    SELECT m.cafe_id, m.user_id, 2026, k.kind, ent.v,
           (CASE k.kind WHEN 'annual' THEN m.annual_leave_balance ELSE m.medical_leave_balance END)
               - (ent.v - tk.days)
      FROM public.cafe_memberships m
      JOIN public.cafes c ON c.id = m.cafe_id
     CROSS JOIN (VALUES ('annual'), ('medical')) AS k(kind)
     CROSS JOIN LATERAL (
         SELECT public.leave_entitlement(
                    k.kind, m.role, m.start_date,
                    CASE k.kind WHEN 'annual' THEN m.annual_entitlement ELSE m.medical_entitlement END,
                    CASE k.kind WHEN 'annual' THEN c.default_annual_entitlement ELSE c.default_medical_entitlement END,
                    2026) AS v) AS ent
     CROSS JOIN LATERAL (
         SELECT COALESCE(SUM(lr.days_requested), 0)::int AS days
           FROM public.leave_requests lr
          WHERE lr.cafe_id = m.cafe_id AND lr.user_id = m.user_id
            AND lr.leave_type = k.kind
            AND lr.status IN ('pending_manager', 'pending_owner', 'approved')
            AND COALESCE(lr.counted_year, 2026) = 2026) AS tk
    ON CONFLICT DO NOTHING;

    -- (d)
    INSERT INTO public.leave_cutover (id, cut_over_at) VALUES (TRUE, clock_timestamp());
END
$mig$;

COMMIT;
