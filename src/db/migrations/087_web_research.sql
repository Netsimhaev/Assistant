-- 087_web_research.sql
--
-- Isolated browser, part 1: web research storage. One run per question the
-- owner asked the assistant to look up on the open web, the screenshots it
-- kept, and the live-view frame/command channel used when a human must help.
-- Every table carries business_id with the standard RLS policy.

CREATE TABLE web_research_runs (
    business_id        text        NOT NULL,
    run_id             text        NOT NULL,
    job_id             text        NOT NULL,
    question           text        NOT NULL,
    constraints        text,
    max_sites          integer     NOT NULL CHECK (max_sites > 0),
    send_screenshot_to text,
    state              text        NOT NULL DEFAULT 'queued'
        CHECK (state IN ('queued', 'running', 'awaiting_human', 'done', 'interrupted', 'failed')),
    findings           jsonb,
    reason             text,
    searches           integer     NOT NULL DEFAULT 0,
    pages              integer     NOT NULL DEFAULT 0,
    lease_owner        text,
    lease_until        timestamptz,
    human_until        timestamptz,
    screenshot_job_id  text,
    created_at         timestamptz NOT NULL DEFAULT now(),
    finished_at        timestamptz,
    delivered_at       timestamptz,
    PRIMARY KEY (business_id, run_id)
);
CREATE INDEX web_research_runs_state ON web_research_runs (business_id, state);
CREATE INDEX web_research_runs_created ON web_research_runs (business_id, created_at);

CREATE TABLE web_screenshots (
    business_id text        NOT NULL,
    shot_id     text        NOT NULL,
    run_id      text        NOT NULL,
    url         text        NOT NULL,
    title       text        NOT NULL DEFAULT '',
    stored_path text        NOT NULL,
    sha256      text        NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    created_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (business_id, shot_id)
);
CREATE INDEX web_screenshots_run ON web_screenshots (business_id, run_id);

CREATE TABLE web_live_frames (
    business_id text        NOT NULL,
    run_id      text        NOT NULL,
    frame       bytea       NOT NULL,
    width       integer     NOT NULL,
    height      integer     NOT NULL,
    updated_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (business_id, run_id)
);

CREATE TABLE web_live_commands (
    business_id text        NOT NULL,
    command_id  text        NOT NULL,
    run_id      text        NOT NULL,
    kind        text        NOT NULL CHECK (kind IN ('click', 'scroll', 'done', 'skip')),
    x           integer,
    y           integer,
    dy          integer,
    created_at  timestamptz NOT NULL DEFAULT now(),
    consumed_at timestamptz,
    PRIMARY KEY (business_id, command_id)
);
CREATE INDEX web_live_commands_run ON web_live_commands (business_id, run_id, created_at);

ALTER TABLE web_research_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE web_research_runs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON web_research_runs
    USING (business_id = app_business_id()) WITH CHECK (business_id = app_business_id());

ALTER TABLE web_screenshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE web_screenshots FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON web_screenshots
    USING (business_id = app_business_id()) WITH CHECK (business_id = app_business_id());

ALTER TABLE web_live_frames ENABLE ROW LEVEL SECURITY;
ALTER TABLE web_live_frames FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON web_live_frames
    USING (business_id = app_business_id()) WITH CHECK (business_id = app_business_id());

ALTER TABLE web_live_commands ENABLE ROW LEVEL SECURITY;
ALTER TABLE web_live_commands FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON web_live_commands
    USING (business_id = app_business_id()) WITH CHECK (business_id = app_business_id());

ALTER TABLE business_runtime_settings ADD COLUMN web_research_per_day integer;
ALTER TABLE business_runtime_settings ADD COLUMN web_searches_per_day integer;
