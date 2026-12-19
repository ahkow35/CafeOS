-- CafeOS schema for Neon (Vercel Postgres)
-- Replaces the Supabase migrations/ chain. Auth is now phone+PIN, app-layer authz, no RLS.
-- Run once on a fresh database. Re-runs are no-op for tables (IF NOT EXISTS) and replace
-- functions/triggers in place.

CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- ─────────────────────────────────────────────────────────────────────────────
-- PROFILES (auth + profile in one table)
-- ─────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.profiles (
    id                    UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    phone_e164            TEXT UNIQUE NOT NULL,
    full_name             TEXT NOT NULL,
    job_title             TEXT,
    role                  TEXT NOT NULL DEFAULT 'staff'
                              CHECK (role IN ('staff', 'manager', 'owner', 'part_timer')),
    -- ↑ legacy single-tenant role; superseded by cafe_memberships.role.
    --   Kept until Phase H drops it (after ≥1 week prod soak).
    pin_hash              TEXT NOT NULL,
    failed_attempts       INTEGER NOT NULL DEFAULT 0,
    locked_until          TIMESTAMPTZ,
    -- ↓ DEPRECATED: café-scoped employment data moved to cafe_memberships
    --   (Option A). Kept until a later phase drops them after prod soak.
    annual_leave_balance  INTEGER NOT NULL DEFAULT 14,
    medical_leave_balance INTEGER NOT NULL DEFAULT 14,
    hourly_rate           NUMERIC(10,2),
    -- is_active remains the GLOBAL account flag (not deprecated).
    is_active             BOOLEAN NOT NULL DEFAULT TRUE,
    -- Set the first (and only the first) time a real PIN is issued for this
    -- profile (super-admin approval or /api/admin/users creation). NULL means
    -- this row still carries the /api/start placeholder PIN and has never been
    -- active — see 2026-09-23-suspend-and-pin-provenance.sql.
    pin_set_at             TIMESTAMPTZ,
    -- Bumped on PIN reset / global disable to invalidate older JWTs immediately.
    token_version         INTEGER NOT NULL DEFAULT 0,
    email                 TEXT, -- legacy display only; not used for auth
    telegram_chat_id      TEXT UNIQUE, -- bound via /api/telegram/webhook /link command
    is_super_admin        BOOLEAN NOT NULL DEFAULT FALSE,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_profiles_phone ON public.profiles(phone_e164);
-- idx_profiles_role intentionally omitted: role lookups go through cafe_memberships now.

-- ─────────────────────────────────────────────────────────────────────────────
-- CAFES (tenants)
-- ─────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.cafes (
    id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    slug        TEXT UNIQUE NOT NULL,
    name        TEXT NOT NULL,
    logo_url    TEXT,
    status      TEXT NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'active', 'suspended')),
    created_by  UUID REFERENCES public.profiles(id),
    approved_by UUID REFERENCES public.profiles(id),
    approved_at TIMESTAMPTZ,
    -- Set by POST /api/super/cafes/[id]/suspend. While set, the Stripe webhook
    -- (syncSubscription) never writes `status` — only a human clears this.
    -- See 2026-09-23-suspend-and-pin-provenance.sql.
    admin_suspended_at TIMESTAMPTZ,
    -- Stripe billing (SGD 49/mo per cafe, 14-day trial). See 2026-05-09-billing.sql.
    stripe_customer_id     TEXT UNIQUE,
    stripe_subscription_id TEXT UNIQUE,
    trial_ends_at          TIMESTAMPTZ,
    subscription_status    TEXT,
    -- Leave rules (owner-only settings). Mirrors db/migrations/2026-12-20-leave-entitlement-schema.sql.
    default_annual_entitlement  INTEGER NOT NULL DEFAULT 14
        CONSTRAINT cafes_default_annual_entitlement_range CHECK (default_annual_entitlement BETWEEN 0 AND 365),
    default_medical_entitlement INTEGER NOT NULL DEFAULT 14
        CONSTRAINT cafes_default_medical_entitlement_range CHECK (default_medical_entitlement BETWEEN 0 AND 365),
    carry_forward_months        INTEGER NOT NULL DEFAULT 0
        CONSTRAINT cafes_carry_forward_months_range CHECK (carry_forward_months BETWEEN 0 AND 12),
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT cafes_slug_format
      CHECK (slug ~ '^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$'),
    CONSTRAINT cafes_slug_reserved
      CHECK (slug NOT IN (
        'super', 'api', 'c', 'login', 'start', 'admin',
        '_next', 'public', 'manifest', 'favicon', 'icons'
      ))
);

-- ─────────────────────────────────────────────────────────────────────────────
-- CAFE_MEMBERSHIPS (one phone = one profile = many cafes, role per cafe)
-- ─────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.cafe_memberships (
    id                    UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    cafe_id               UUID NOT NULL REFERENCES public.cafes(id) ON DELETE CASCADE,
    user_id               UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    role                  TEXT NOT NULL CHECK (role IN ('staff', 'manager', 'owner', 'part_timer')),
    status                TEXT NOT NULL DEFAULT 'active'
                            CHECK (status IN ('pending', 'active', 'suspended')),
    -- Café-scoped employment data (Option A). Lives here, not on profiles, so a
    -- café owner can only edit a person's employment terms in THEIR café.
    job_title             TEXT,
    annual_leave_balance  INTEGER NOT NULL DEFAULT 14,
    medical_leave_balance INTEGER NOT NULL DEFAULT 14,
    medical_claim_balance NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (medical_claim_balance >= 0 AND medical_claim_balance <= 99999.99),
    hourly_rate           NUMERIC(10,2),
    -- Per-café employment switch (distinct from `status` and profiles.is_active).
    employment_active     BOOLEAN NOT NULL DEFAULT TRUE,
    -- Leave entitlement terms (see db/migrations/2026-12-20-leave-entitlement-schema.sql).
    -- annual_leave_balance / medical_leave_balance above are LEGACY: frozen at the cut-over and no longer
    -- read or written by the app. Empty start_date = joined before 2026 (never pro-rated).
    -- NULL entitlement = use the café default (for a part-timer's annual leave: "Not set", 0 days).
    start_date            DATE
        CONSTRAINT cafe_memberships_start_date_range CHECK (start_date BETWEEN DATE '2000-01-01' AND DATE '2100-12-31'),
    annual_entitlement    INTEGER
        CONSTRAINT cafe_memberships_annual_entitlement_range CHECK (annual_entitlement BETWEEN 0 AND 365),
    medical_entitlement   INTEGER
        CONSTRAINT cafe_memberships_medical_entitlement_range CHECK (medical_entitlement BETWEEN 0 AND 365),
    -- TRUE for a membership created after the leave cut-over: a re-run of the cut-over never snapshots
    -- its unused legacy default as a real balance. Never cleared by the rollback.
    created_after_cutover BOOLEAN NOT NULL DEFAULT FALSE,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (cafe_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_memberships_user ON public.cafe_memberships(user_id);
CREATE INDEX IF NOT EXISTS idx_memberships_cafe ON public.cafe_memberships(cafe_id);

-- ─────────────────────────────────────────────────────────────────────────────
-- TELEGRAM LINK CODES (authenticated, single-use, short-lived)
-- Replaces phone-based linking: a signed-in user mints a code, then sends
-- "/link CODE" from a private Telegram chat to bind their notifications.
-- ─────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.telegram_link_codes (
    code       TEXT PRIMARY KEY,
    user_id    UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    expires_at TIMESTAMPTZ NOT NULL,
    used_at    TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_telegram_link_codes_user ON public.telegram_link_codes(user_id);

-- ─────────────────────────────────────────────────────────────────────────────
-- PIN RESET TOKENS (self-service recovery via linked private Telegram)
-- Codes are HMACed by the app, short-lived, single-use, and attempt-limited.
-- ─────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.pin_reset_tokens (
    id                 UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    user_id            UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    code_hash          TEXT NOT NULL,
    request_ip_hash    TEXT NOT NULL,
    attempts_remaining SMALLINT NOT NULL DEFAULT 5
                           CHECK (attempts_remaining BETWEEN 0 AND 5),
    expires_at         TIMESTAMPTZ NOT NULL,
    used_at            TIMESTAMPTZ,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_pin_reset_tokens_user_created
    ON public.pin_reset_tokens(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_pin_reset_tokens_ip_created
    ON public.pin_reset_tokens(request_ip_hash, created_at DESC);

-- ─────────────────────────────────────────────────────────────────────────────
-- SPECIAL LEAVE TYPES (café-defined: seeded 'Compassionate' and 'Hospitalisation')
-- Retiring a type sets active = FALSE; old requests keep pointing at it.
-- Mirrors db/migrations/2026-12-19-special-leave.sql.
-- ─────────────────────────────────────────────────────────────────────────────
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

-- ─────────────────────────────────────────────────────────────────────────────
-- LEAVE REQUESTS
-- ─────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.leave_requests (
    id                  UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    cafe_id             UUID NOT NULL REFERENCES public.cafes(id),
    user_id             UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    leave_type          TEXT NOT NULL,
    special_leave_type_id UUID, -- set if and only if leave_type = 'special'
    start_date          DATE NOT NULL,
    end_date            DATE NOT NULL,
    days_requested      INTEGER NOT NULL,
    status              TEXT NOT NULL DEFAULT 'pending_manager'
                            CHECK (status IN ('pending_manager', 'pending_owner', 'approved', 'rejected')),
    reason              TEXT,
    attachment_url      TEXT, -- Vercel Blob URL (or null)
    is_retrospective    BOOLEAN NOT NULL DEFAULT FALSE,
    manager_action_by   UUID REFERENCES public.profiles(id),
    manager_action_at   TIMESTAMPTZ,
    owner_action_by     UUID REFERENCES public.profiles(id),
    owner_action_at     TIMESTAMPTZ,
    -- Leave year the request counts to. New code always sets it (the start date's year). EMPTY means a
    -- request made by the old code, which already took its days off the 2026 legacy balance: it counts to 2026.
    counted_year        INTEGER
        CONSTRAINT leave_requests_counted_year_range CHECK (counted_year BETWEEN 2026 AND 2100),
    -- Days of this request taken from the previous year's carried-forward days (annual leave only).
    -- The check names 'special' on purpose: db/migrations/2026-12-19-special-leave.sql drops every leave_type
    -- check that does not, so a re-run of that older file must not take this bound away.
    carried_days        INTEGER NOT NULL DEFAULT 0
        CONSTRAINT leave_requests_carried_days_range
        CHECK (carried_days >= 0 AND carried_days <= days_requested AND (carried_days = 0 OR leave_type NOT IN ('medical', 'special'))),
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT leave_requests_leave_type_check
        CHECK (leave_type IN ('annual', 'medical', 'special')),
    CONSTRAINT leave_requests_special_type_consistent
        CHECK ((leave_type = 'special') = (special_leave_type_id IS NOT NULL)),
    -- A request can only point at a type of its own café.
    CONSTRAINT leave_requests_special_type_fk
        FOREIGN KEY (cafe_id, special_leave_type_id)
        REFERENCES public.special_leave_types (cafe_id, id)
);

CREATE INDEX IF NOT EXISTS idx_leave_requests_user   ON public.leave_requests(user_id);
CREATE INDEX IF NOT EXISTS idx_leave_requests_status ON public.leave_requests(status);
CREATE INDEX IF NOT EXISTS idx_leave_cafe_user       ON public.leave_requests(cafe_id, user_id);
CREATE INDEX IF NOT EXISTS idx_leave_cafe_status     ON public.leave_requests(cafe_id, status);

-- ─────────────────────────────────────────────────────────────────────────────
-- LEAVE ENTITLEMENT, YEARLY RECORDS AND THE CUT-OVER RECORD
-- Mirrors db/migrations/2026-12-20-leave-entitlement-schema.sql.
-- ─────────────────────────────────────────────────────────────────────────────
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

-- ─────────────────────────────────────────────────────────────────────────────
-- MEDICAL CLAIMS
-- Per-employee yearly cap on cafe_memberships.medical_claim_balance, one row
-- per receipt here. Balance is deducted ON APPROVAL only.
-- ─────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.medical_claims (
    id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    cafe_id         UUID NOT NULL REFERENCES public.cafes(id),
    user_id         UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    receipt_date    DATE NOT NULL,
    amount_claimed  NUMERIC(10,2) NOT NULL CHECK (amount_claimed > 0 AND amount_claimed <= 9999.99),
    amount_approved NUMERIC(10,2),
    description     TEXT,
    receipt_url     TEXT NOT NULL,            -- Vercel Blob URL; never sent raw to clients
    status          TEXT NOT NULL DEFAULT 'pending'
                      CHECK (status IN ('pending', 'approved', 'rejected')),
    decided_by      UUID REFERENCES public.profiles(id),
    decided_at      TIMESTAMPTZ,
    decision_note   TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT medical_claims_amount_approved_within_claimed CHECK (
      amount_approved IS NULL OR (amount_approved > 0 AND amount_approved <= amount_claimed)
    ),
    CONSTRAINT medical_claims_decided_consistent CHECK (
      (status = 'pending'  AND amount_approved IS NULL     AND decided_by IS NULL     AND decided_at IS NULL) OR
      (status = 'approved' AND amount_approved IS NOT NULL AND decided_by IS NOT NULL AND decided_at IS NOT NULL) OR
      (status = 'rejected' AND amount_approved IS NULL     AND decided_by IS NOT NULL AND decided_at IS NOT NULL)
    )
);

CREATE INDEX IF NOT EXISTS idx_claims_cafe_user   ON public.medical_claims(cafe_id, user_id);
CREATE INDEX IF NOT EXISTS idx_claims_cafe_status ON public.medical_claims(cafe_id, status);

-- ─────────────────────────────────────────────────────────────────────────────
-- TASKS
-- ─────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.tasks (
    id            UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    cafe_id       UUID NOT NULL REFERENCES public.cafes(id),
    title         TEXT NOT NULL,
    description   TEXT,
    deadline      TIMESTAMPTZ NOT NULL,
    assigned_to   TEXT NOT NULL DEFAULT 'all', -- 'all' (= all in this cafe) or profile UUID as text
    status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done')),
    created_by    UUID NOT NULL REFERENCES public.profiles(id),
    completed_by  UUID REFERENCES public.profiles(id),
    completed_at  TIMESTAMPTZ,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_tasks_assigned       ON public.tasks(assigned_to);
CREATE INDEX IF NOT EXISTS idx_tasks_status         ON public.tasks(status);
CREATE INDEX IF NOT EXISTS idx_tasks_cafe_status    ON public.tasks(cafe_id, status);
CREATE INDEX IF NOT EXISTS idx_tasks_cafe_assigned  ON public.tasks(cafe_id, assigned_to);

-- Per-user completion for 'all' (everyone) tasks. Individual tasks use tasks.status.
CREATE TABLE IF NOT EXISTS public.task_completions (
    task_id      UUID NOT NULL REFERENCES public.tasks(id)    ON DELETE CASCADE,
    user_id      UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    completed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (task_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_task_completions_user ON public.task_completions(user_id);
CREATE INDEX IF NOT EXISTS idx_task_completions_task ON public.task_completions(task_id);

-- ─────────────────────────────────────────────────────────────────────────────
-- TIMESHEETS
-- ─────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.timesheets (
    id                  UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    cafe_id             UUID NOT NULL REFERENCES public.cafes(id),
    user_id             UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    month_year          TEXT NOT NULL, -- 'YYYY-MM'
    status              TEXT NOT NULL DEFAULT 'draft'
                            CHECK (status IN ('draft', 'submitted', 'pending_owner', 'approved', 'rejected')),
    comments            TEXT,
    rejection_reason    TEXT,
    employee_signature  TEXT,
    manager_signature   TEXT,
    manager_action_by   UUID REFERENCES public.profiles(id),
    manager_action_at   TIMESTAMPTZ,
    approved_by         UUID REFERENCES public.profiles(id),
    approved_at         TIMESTAMPTZ,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    -- Per-cafe uniqueness: a multi-cafe user may hold one timesheet per month
    -- in each cafe. (Was UNIQUE(user_id, month_year) — global per user.)
    CONSTRAINT timesheets_cafe_user_month_key UNIQUE (cafe_id, user_id, month_year)
);

CREATE INDEX IF NOT EXISTS idx_timesheets_user        ON public.timesheets(user_id);
CREATE INDEX IF NOT EXISTS idx_timesheets_status      ON public.timesheets(status);
CREATE INDEX IF NOT EXISTS idx_timesheets_cafe_user   ON public.timesheets(cafe_id, user_id);
CREATE INDEX IF NOT EXISTS idx_timesheets_cafe_status ON public.timesheets(cafe_id, status);

CREATE TABLE IF NOT EXISTS public.timesheet_entries (
    id            UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    cafe_id       UUID NOT NULL REFERENCES public.cafes(id),
    timesheet_id  UUID NOT NULL REFERENCES public.timesheets(id) ON DELETE CASCADE,
    entry_date    DATE NOT NULL,
    start_time    TIME,
    end_time      TIME,
    break_hours   NUMERIC(4,2) NOT NULL DEFAULT 0,
    total_hours   NUMERIC(4,2) NOT NULL DEFAULT 0,
    remarks       TEXT,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(timesheet_id, entry_date)
);

CREATE INDEX IF NOT EXISTS idx_timesheet_entries_timesheet ON public.timesheet_entries(timesheet_id);
CREATE INDEX IF NOT EXISTS idx_entries_cafe                ON public.timesheet_entries(cafe_id);

-- ─────────────────────────────────────────────────────────────────────────────
-- AUDIT LOG
-- ─────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.audit_log (
    id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    actor_id        UUID NOT NULL REFERENCES public.profiles(id),
    impersonator_id UUID REFERENCES public.profiles(id),
    -- ↑ if a super admin "viewed as" another user during this action,
    --   their id lands here so audit reads can distinguish real vs impersonated actions.
    cafe_id         UUID REFERENCES public.cafes(id),
    -- ↑ NULLable: super-admin maintenance writes may have no cafe context.
    --   Trigger-driven audit rows always have it (= NEW.cafe_id of the audited row).
    action          TEXT NOT NULL,
    entity          TEXT NOT NULL,
    entity_id       UUID NOT NULL,
    diff            JSONB,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_audit_log_entity  ON public.audit_log(entity, entity_id);
CREATE INDEX IF NOT EXISTS idx_audit_log_actor   ON public.audit_log(actor_id);
CREATE INDEX IF NOT EXISTS idx_audit_log_created ON public.audit_log(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_cafe        ON public.audit_log(cafe_id, created_at DESC);

-- ─────────────────────────────────────────────────────────────────────────────
-- TRIGGERS
-- ─────────────────────────────────────────────────────────────────────────────

-- Generic updated_at touch.
CREATE OR REPLACE FUNCTION public.touch_updated_at()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS profiles_updated_at ON public.profiles;
CREATE TRIGGER profiles_updated_at
    BEFORE UPDATE ON public.profiles
    FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();

DROP TRIGGER IF EXISTS cafes_updated_at ON public.cafes;
CREATE TRIGGER cafes_updated_at
    BEFORE UPDATE ON public.cafes
    FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();

DROP TRIGGER IF EXISTS leave_requests_updated_at ON public.leave_requests;
CREATE TRIGGER leave_requests_updated_at
    BEFORE UPDATE ON public.leave_requests
    FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();

DROP TRIGGER IF EXISTS medical_claims_updated_at ON public.medical_claims;
CREATE TRIGGER medical_claims_updated_at
    BEFORE UPDATE ON public.medical_claims
    FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();

DROP TRIGGER IF EXISTS timesheets_updated_at ON public.timesheets;
CREATE TRIGGER timesheets_updated_at
    BEFORE UPDATE ON public.timesheets
    FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();

-- Reads the actor from a session GUC set by the app layer (`SET LOCAL app.actor_id = '<uuid>'`).
-- Returns NULL if unset; audit triggers below treat NULL as "no actor" and skip the log row
-- rather than violating the NOT NULL constraint.
CREATE OR REPLACE FUNCTION public.current_actor_id()
RETURNS UUID AS $$
DECLARE
    v TEXT;
BEGIN
    v := current_setting('app.actor_id', TRUE);
    IF v IS NULL OR v = '' THEN
        RETURN NULL;
    END IF;
    RETURN v::UUID;
END;
$$ LANGUAGE plpgsql STABLE;

-- current_cafe_id() — set by withTenantTx via SET LOCAL app.cafe_id.
-- Used by the Phase H tripwire triggers as a defense-in-depth check.
CREATE OR REPLACE FUNCTION public.current_cafe_id()
RETURNS UUID AS $$
DECLARE
    v TEXT;
BEGIN
    v := current_setting('app.cafe_id', TRUE);
    IF v IS NULL OR v = '' THEN
        RETURN NULL;
    END IF;
    RETURN v::UUID;
END;
$$ LANGUAGE plpgsql STABLE;

-- current_impersonator_id() — set by withTenantTx when the JWT carries an
-- impersonator_id claim (super admin acting "as" another user).
CREATE OR REPLACE FUNCTION public.current_impersonator_id()
RETURNS UUID AS $$
DECLARE
    v TEXT;
BEGIN
    v := current_setting('app.impersonator_id', TRUE);
    IF v IS NULL OR v = '' THEN
        RETURN NULL;
    END IF;
    RETURN v::UUID;
END;
$$ LANGUAGE plpgsql STABLE;

CREATE OR REPLACE FUNCTION public.log_timesheet_change()
RETURNS TRIGGER AS $$
DECLARE
    actor UUID := public.current_actor_id();
BEGIN
    IF actor IS NULL THEN
        RETURN NEW;
    END IF;
    IF OLD.status IS DISTINCT FROM NEW.status THEN
        INSERT INTO public.audit_log (actor_id, impersonator_id, cafe_id, action, entity, entity_id, diff)
        VALUES (
            actor,
            public.current_impersonator_id(),
            NEW.cafe_id,
            CASE NEW.status
                WHEN 'approved'  THEN 'approve'
                WHEN 'rejected'  THEN 'reject'
                WHEN 'submitted' THEN 'submit'
                ELSE 'update'
            END,
            'timesheet',
            NEW.id,
            jsonb_build_object('status', jsonb_build_array(OLD.status, NEW.status))
        );
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS audit_timesheet_change ON public.timesheets;
CREATE TRIGGER audit_timesheet_change
    AFTER UPDATE ON public.timesheets
    FOR EACH ROW EXECUTE FUNCTION public.log_timesheet_change();

-- Handles UPDATE (status transitions), INSERT (owner self-approval — a leave
-- request an owner submits lands already 'approved' with the balance deducted
-- in the same tx, so it needs its own audit row), and DELETE (owner purging a
-- decided record, or cancelling a pending one — 'refunded' mirrors the DELETE
-- route's refund rule: pending_manager/pending_owner/approved get refunded).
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

DROP TRIGGER IF EXISTS audit_leave_change ON public.leave_requests;
CREATE TRIGGER audit_leave_change
    AFTER INSERT OR UPDATE OR DELETE ON public.leave_requests
    FOR EACH ROW EXECUTE FUNCTION public.log_leave_change();

CREATE OR REPLACE FUNCTION public.log_claim_change()
RETURNS TRIGGER AS $$
DECLARE
    actor UUID := public.current_actor_id();
BEGIN
    IF actor IS NULL THEN
        RETURN COALESCE(NEW, OLD);
    END IF;

    IF TG_OP = 'INSERT' THEN
        -- Only an owner's self-submitted claim arrives already decided; a pending
        -- insert moves no money and is not audited.
        IF NEW.status = 'approved' THEN
            INSERT INTO public.audit_log (actor_id, impersonator_id, cafe_id, action, entity, entity_id, diff)
            VALUES (actor, public.current_impersonator_id(), NEW.cafe_id, 'approve', 'medical_claim', NEW.id,
                    jsonb_build_object('status', jsonb_build_array(NULL, NEW.status),
                                       'amount_approved', NEW.amount_approved,
                                       'self_approved', TRUE));
        END IF;
        RETURN NEW;
    END IF;

    IF TG_OP = 'DELETE' THEN
        INSERT INTO public.audit_log (actor_id, impersonator_id, cafe_id, action, entity, entity_id, diff)
        VALUES (actor, public.current_impersonator_id(), OLD.cafe_id, 'delete', 'medical_claim', OLD.id,
                jsonb_build_object('status', jsonb_build_array(OLD.status, NULL),
                                   'amount_claimed', OLD.amount_claimed,
                                   'amount_approved', OLD.amount_approved,
                                   'refunded', (OLD.status = 'approved')));
        RETURN OLD;
    END IF;

    -- UPDATE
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
            'medical_claim',
            NEW.id,
            jsonb_build_object(
              'status', jsonb_build_array(OLD.status, NEW.status),
              'amount_approved', NEW.amount_approved
            )
        );
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS audit_claim_change ON public.medical_claims;
CREATE TRIGGER audit_claim_change
    AFTER INSERT OR UPDATE OR DELETE ON public.medical_claims
    FOR EACH ROW EXECUTE FUNCTION public.log_claim_change();

-- ─────────────────────────────────────────────────────────────────────────────
-- PHASE H: TENANT TRIPWIRES — defence-in-depth cafe_id isolation
-- Raises a check_violation if a row's cafe_id doesn't match the app.cafe_id GUC
-- set by withTenantTx(). No-ops when app.cafe_id is unset (super-admin/maintenance
-- paths). Mirrors db/migrations/2026-05-04-tripwire-triggers.sql so a database
-- built from this file alone (not migrated forward) still has the guard.
-- ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.assert_cafe_match()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
  guc_cafe text := current_setting('app.cafe_id', true);
BEGIN
  -- GUC not set → super-admin or maintenance path; skip check.
  IF guc_cafe IS NULL OR guc_cafe = '' THEN
    RETURN NEW;
  END IF;

  -- audit_log rows stamped by the system may have NULL cafe_id (e.g. super-admin actions).
  IF NEW.cafe_id IS NULL THEN
    RETURN NEW;
  END IF;

  IF NEW.cafe_id::text <> guc_cafe THEN
    RAISE EXCEPTION 'cafe_id mismatch: row cafe_id=% but app.cafe_id=%',
      NEW.cafe_id, guc_cafe
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_assert_cafe_match ON public.leave_requests;
CREATE TRIGGER trg_assert_cafe_match
    BEFORE INSERT OR UPDATE ON public.leave_requests
    FOR EACH ROW EXECUTE FUNCTION public.assert_cafe_match();

DROP TRIGGER IF EXISTS trg_assert_cafe_match ON public.timesheets;
CREATE TRIGGER trg_assert_cafe_match
    BEFORE INSERT OR UPDATE ON public.timesheets
    FOR EACH ROW EXECUTE FUNCTION public.assert_cafe_match();

DROP TRIGGER IF EXISTS trg_assert_cafe_match ON public.timesheet_entries;
CREATE TRIGGER trg_assert_cafe_match
    BEFORE INSERT OR UPDATE ON public.timesheet_entries
    FOR EACH ROW EXECUTE FUNCTION public.assert_cafe_match();

DROP TRIGGER IF EXISTS trg_assert_cafe_match ON public.tasks;
CREATE TRIGGER trg_assert_cafe_match
    BEFORE INSERT OR UPDATE ON public.tasks
    FOR EACH ROW EXECUTE FUNCTION public.assert_cafe_match();

DROP TRIGGER IF EXISTS trg_assert_cafe_match ON public.audit_log;
CREATE TRIGGER trg_assert_cafe_match
    BEFORE INSERT OR UPDATE ON public.audit_log
    FOR EACH ROW EXECUTE FUNCTION public.assert_cafe_match();

DROP TRIGGER IF EXISTS trg_assert_cafe_match ON public.cafe_memberships;
CREATE TRIGGER trg_assert_cafe_match
    BEFORE INSERT OR UPDATE ON public.cafe_memberships
    FOR EACH ROW EXECUTE FUNCTION public.assert_cafe_match();

DROP TRIGGER IF EXISTS trg_assert_cafe_match ON public.special_leave_types;
CREATE TRIGGER trg_assert_cafe_match
    BEFORE INSERT OR UPDATE ON public.special_leave_types
    FOR EACH ROW EXECUTE FUNCTION public.assert_cafe_match();

DROP TRIGGER IF EXISTS trg_assert_cafe_match ON public.leave_years;
CREATE TRIGGER trg_assert_cafe_match
    BEFORE INSERT OR UPDATE ON public.leave_years
    FOR EACH ROW EXECUTE FUNCTION public.assert_cafe_match();

DROP TRIGGER IF EXISTS trg_assert_cafe_match ON public.medical_claims;
CREATE TRIGGER trg_assert_cafe_match
    BEFORE INSERT OR UPDATE ON public.medical_claims
    FOR EACH ROW EXECUTE FUNCTION public.assert_cafe_match();

-- ─────────────────────────────────────────────────────────────────────────────
-- A FRESH database has nothing to switch over, so it is born cut over. Only when it has no members yet:
-- re-running this file on a live database must never create the record (that is the cut-over migration's job).
-- ─────────────────────────────────────────────────────────────────────────────
INSERT INTO public.leave_cutover (id)
SELECT TRUE
 WHERE NOT EXISTS (SELECT 1 FROM public.cafe_memberships)
ON CONFLICT DO NOTHING;
