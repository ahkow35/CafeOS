-- Leave entitlement, 1 January reset and carry-forward (PR C), step 1 of 2: SCHEMA ONLY.
--
-- Adds structure and writes NO balances:
--   cafes             default annual / medical entitlement (14 / 14) and carry-forward months (0 = off), with bounds
--   cafe_memberships  start_date, annual_entitlement and medical_entitlement overrides, created_after_cutover
--   leave_requests    counted_year (empty = a request made by the old code = counts to 2026) and carried_days
--   leave_years       one record per membership, year and kind (cascade delete, café-match trigger)
--   leave_cutover     the (still empty) cut-over record, and leave_entitlement(), the entitlement rule in SQL
--
-- Additive and safe for the app that is live today: it never names any of the new columns, and every new
-- column is nullable or has a default. Safe to re-run: every step is guarded or replaces itself, and nothing
-- is written. One transaction: all or nothing.
--
-- ORDER (read db/migrations/2026-12-20-leave-cutover.sql too): apply THIS file first, then, at a quiet time,
-- the cut-over file, then merge the pull request straight away. Nothing here changes what people see.
--
-- Rollback (only before the cut-over file has been applied; afterwards see that file's header):
--   DROP TABLE public.leave_years; DROP TABLE public.leave_cutover; DROP FUNCTION public.leave_cutover_write_once();
--   DROP FUNCTION public.leave_entitlement(TEXT, TEXT, DATE, INTEGER, INTEGER, INTEGER);
--   ALTER TABLE public.leave_requests DROP COLUMN counted_year, DROP COLUMN carried_days;
--   ALTER TABLE public.cafe_memberships DROP COLUMN start_date, DROP COLUMN annual_entitlement,
--     DROP COLUMN medical_entitlement, DROP COLUMN created_after_cutover;
--   ALTER TABLE public.cafes DROP COLUMN default_annual_entitlement, DROP COLUMN default_medical_entitlement,
--     DROP COLUMN carry_forward_months;

BEGIN;

-- Live tables: give up after 5 seconds instead of queueing every request behind a long-running query while
-- waiting for a lock. If it times out, nothing was written: run the file again.
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.cafes
    ADD COLUMN IF NOT EXISTS default_annual_entitlement INTEGER NOT NULL DEFAULT 14
        CONSTRAINT cafes_default_annual_entitlement_range CHECK (default_annual_entitlement BETWEEN 0 AND 365),
    ADD COLUMN IF NOT EXISTS default_medical_entitlement INTEGER NOT NULL DEFAULT 14
        CONSTRAINT cafes_default_medical_entitlement_range CHECK (default_medical_entitlement BETWEEN 0 AND 365),
    ADD COLUMN IF NOT EXISTS carry_forward_months INTEGER NOT NULL DEFAULT 0
        CONSTRAINT cafes_carry_forward_months_range CHECK (carry_forward_months BETWEEN 0 AND 12);

ALTER TABLE public.cafe_memberships
    ADD COLUMN IF NOT EXISTS start_date DATE
        CONSTRAINT cafe_memberships_start_date_range CHECK (start_date BETWEEN DATE '2000-01-01' AND DATE '2100-12-31'),
    ADD COLUMN IF NOT EXISTS annual_entitlement INTEGER
        CONSTRAINT cafe_memberships_annual_entitlement_range CHECK (annual_entitlement BETWEEN 0 AND 365),
    ADD COLUMN IF NOT EXISTS medical_entitlement INTEGER
        CONSTRAINT cafe_memberships_medical_entitlement_range CHECK (medical_entitlement BETWEEN 0 AND 365),
    ADD COLUMN IF NOT EXISTS created_after_cutover BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE public.leave_requests
    ADD COLUMN IF NOT EXISTS counted_year INTEGER
        CONSTRAINT leave_requests_counted_year_range CHECK (counted_year BETWEEN 2026 AND 2100),
    ADD COLUMN IF NOT EXISTS carried_days INTEGER NOT NULL DEFAULT 0
        CONSTRAINT leave_requests_carried_days_range
        CHECK (carried_days >= 0 AND carried_days <= days_requested AND (carried_days = 0 OR leave_type NOT IN ('medical', 'special')));

-- The one SQL copy of the entitlement rule (the app has its own TypeScript copy in src/lib/leaveRules.ts;
-- tests/db/leave-entitlement-rule.test.ts checks the two agree). Full-timers on the café default are
-- pro-rated in their joining year (full months from the joining month if they join on the 1st, else from
-- the next month, divided by 12, rounded half up); a typed override is used as typed; a part-timer with
-- no override has no annual leave; medical leave is never pro-rated; 0 before the start year.
CREATE OR REPLACE FUNCTION public.leave_entitlement(
    p_kind TEXT, p_role TEXT, p_start DATE, p_override INTEGER, p_default INTEGER, p_year INTEGER)
RETURNS INTEGER LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE
        WHEN p_start IS NOT NULL AND EXTRACT(YEAR FROM p_start)::int > p_year THEN 0
        WHEN p_override IS NOT NULL THEN p_override
        WHEN p_kind = 'medical' THEN p_default
        WHEN p_role = 'part_timer' THEN 0
        WHEN p_start IS NOT NULL AND EXTRACT(YEAR FROM p_start)::int = p_year THEN
            (p_default * (CASE WHEN EXTRACT(DAY FROM p_start)::int = 1
                               THEN 13 - EXTRACT(MONTH FROM p_start)::int
                               ELSE 12 - EXTRACT(MONTH FROM p_start)::int END) + 6) / 12
        ELSE p_default
    END
$$;

-- One record per person, per leave year, per kind. Remaining is derived (entitlement + adjustment - days
-- taken), never stored. The person key points at the café membership (café and person together), so a
-- record cannot exist for someone who is not a member of that café, and it goes when the membership goes.
CREATE TABLE IF NOT EXISTS public.leave_years (
    cafe_id     UUID NOT NULL,
    user_id     UUID NOT NULL,
    year        INTEGER NOT NULL CONSTRAINT leave_years_year_range CHECK (year BETWEEN 2026 AND 2100),
    kind        TEXT NOT NULL CONSTRAINT leave_years_kind_check CHECK (kind IN ('annual', 'medical')),
    entitlement INTEGER NOT NULL CONSTRAINT leave_years_entitlement_range CHECK (entitlement BETWEEN 0 AND 365),
    adjustment  INTEGER NOT NULL DEFAULT 0,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT leave_years_pkey PRIMARY KEY (cafe_id, user_id, year, kind),
    CONSTRAINT leave_years_membership_fk FOREIGN KEY (cafe_id, user_id)
        REFERENCES public.cafe_memberships (cafe_id, user_id) ON DELETE CASCADE
);

-- The cut-over record: exists once the leave balances have moved to leave_years. Single row, write-once.
-- New code refuses leave writes while it is missing. Created by db/migrations/2026-12-20-leave-cutover.sql
-- on a live database, and by the end of this file on a fresh one.
CREATE TABLE IF NOT EXISTS public.leave_cutover (
    id          BOOLEAN PRIMARY KEY DEFAULT TRUE CONSTRAINT leave_cutover_single_row CHECK (id),
    cut_over_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE OR REPLACE FUNCTION public.leave_cutover_write_once()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'leave_cutover is write-once';
END;
$$;

DROP TRIGGER IF EXISTS trg_leave_cutover_write_once ON public.leave_cutover;
CREATE TRIGGER trg_leave_cutover_write_once
    BEFORE UPDATE ON public.leave_cutover
    FOR EACH ROW EXECUTE FUNCTION public.leave_cutover_write_once();

DROP TRIGGER IF EXISTS trg_assert_cafe_match ON public.leave_years;
CREATE TRIGGER trg_assert_cafe_match
    BEFORE INSERT OR UPDATE ON public.leave_years
    FOR EACH ROW EXECUTE FUNCTION public.assert_cafe_match();

COMMIT;
