-- Client Onboarding Control Plane - PostgreSQL 16 Schema
-- Multi-tenant config isolation, step-level idempotent state machine,
-- persistent dead-letter queue (DLQ), HITL asset gate, and append-only audit log.

CREATE TABLE IF NOT EXISTS tenant_config (
  tenant_id            TEXT PRIMARY KEY,
  agency_name          TEXT NOT NULL,
  slack_channel_ops    TEXT NOT NULL,
  hubspot_pipeline_id  TEXT NOT NULL,
  hubspot_stage_ready  TEXT NOT NULL,
  hubspot_stage_active TEXT NOT NULL,
  airtable_base_id     TEXT NOT NULL,
  airtable_table_name  TEXT NOT NULL DEFAULT 'Client Portals',
  required_assets_json JSONB NOT NULL DEFAULT '["brand_guidelines","crm_access","billing_contact"]'::jsonb,
  max_retries          INTEGER NOT NULL DEFAULT 3 CHECK (max_retries BETWEEN 1 AND 10),
  active               BOOLEAN NOT NULL DEFAULT TRUE,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS onboarding_runs (
  run_id               TEXT PRIMARY KEY,
  tenant_id            TEXT NOT NULL REFERENCES tenant_config(tenant_id),
  stripe_event_id      TEXT NOT NULL,
  deal_id              TEXT NOT NULL,
  client_name          TEXT NOT NULL,
  client_email         TEXT NOT NULL,
  amount_cents         INTEGER NOT NULL CHECK (amount_cents >= 0),
  currency             TEXT NOT NULL DEFAULT 'usd',
  status               TEXT NOT NULL CHECK (
    status IN ('in_progress', 'awaiting_assets', 'degraded_dlq', 'completed')
  ),
  assets_received_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, stripe_event_id),
  UNIQUE (tenant_id, deal_id)
);

-- One row per (tenant, deal, step). Guarantees replay never re-runs finished steps.
CREATE TABLE IF NOT EXISTS step_ledger (
  idempotency_key      TEXT PRIMARY KEY,
  run_id               TEXT NOT NULL REFERENCES onboarding_runs(run_id) ON DELETE CASCADE,
  tenant_id            TEXT NOT NULL REFERENCES tenant_config(tenant_id),
  deal_id              TEXT NOT NULL,
  step_name            TEXT NOT NULL CHECK (
    step_name IN (
      'slack_channel_create',
      'airtable_portal_upsert',
      'hubspot_deal_stage_sync',
      'slack_asset_gate_open',
      'hubspot_kickoff_activate'
    )
  ),
  step_order           INTEGER NOT NULL,
  status               TEXT NOT NULL CHECK (
    status IN ('pending', 'running', 'done', 'failed', 'waiting_hitl')
  ),
  attempts             INTEGER NOT NULL DEFAULT 0,
  external_ref_id      TEXT,
  last_http_status     INTEGER,
  last_error           TEXT,
  payload_snapshot     JSONB NOT NULL,
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, deal_id, step_name)
);

CREATE INDEX IF NOT EXISTS idx_step_ledger_run_order
  ON step_ledger (run_id, step_order);

-- Persistent dead-letter queue. Holds only failed steps for targeted 1-click replay.
CREATE TABLE IF NOT EXISTS dlq_events (
  dlq_id               TEXT PRIMARY KEY,
  run_id               TEXT NOT NULL REFERENCES onboarding_runs(run_id) ON DELETE CASCADE,
  tenant_id            TEXT NOT NULL REFERENCES tenant_config(tenant_id),
  idempotency_key      TEXT NOT NULL REFERENCES step_ledger(idempotency_key),
  step_name            TEXT NOT NULL,
  http_status          INTEGER,
  error_reason         TEXT NOT NULL,
  retry_after_seconds  INTEGER,
  payload_json         JSONB NOT NULL,
  status               TEXT NOT NULL CHECK (status IN ('open', 'replayed', 'resolved', 'dismissed')),
  replay_count         INTEGER NOT NULL DEFAULT 0,
  resolved_by          TEXT,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at          TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_dlq_open_by_tenant
  ON dlq_events (tenant_id, status, created_at DESC);

-- Signed human-in-the-loop (HITL) approval tokens for asset-readiness gating and DLQ replay.
CREATE TABLE IF NOT EXISTS hitl_approvals (
  approval_id          TEXT PRIMARY KEY,
  run_id               TEXT NOT NULL REFERENCES onboarding_runs(run_id) ON DELETE CASCADE,
  tenant_id            TEXT NOT NULL REFERENCES tenant_config(tenant_id),
  approval_type        TEXT NOT NULL CHECK (approval_type IN ('assets_received', 'dlq_replay')),
  action_token_hash    TEXT NOT NULL UNIQUE,
  status               TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'expired')),
  approver_id          TEXT,
  note                 TEXT,
  expires_at           TIMESTAMPTZ NOT NULL,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  decided_at           TIMESTAMPTZ
);

-- Append-only audit log. No UPDATE or DELETE grants should be given to app roles.
CREATE TABLE IF NOT EXISTS workflow_audit_log (
  audit_id             BIGSERIAL PRIMARY KEY,
  tenant_id            TEXT NOT NULL,
  run_id               TEXT,
  execution_id         TEXT NOT NULL,
  step_name            TEXT,
  event_type           TEXT NOT NULL,
  http_status          INTEGER,
  attempts             INTEGER,
  actor_id             TEXT,
  detail_json          JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_audit_tenant_run
  ON workflow_audit_log (tenant_id, run_id, created_at ASC);

-- Guardrail: prevent accidental UPDATE/DELETE on workflow_audit_log in Postgres.
CREATE OR REPLACE FUNCTION prevent_audit_log_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'workflow_audit_log is append-only';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_audit_no_update ON workflow_audit_log;
CREATE TRIGGER trg_audit_no_update
  BEFORE UPDATE OR DELETE ON workflow_audit_log
  FOR EACH ROW EXECUTE FUNCTION prevent_audit_log_mutation();
