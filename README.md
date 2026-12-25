# Client Onboarding Control Plane

Multi-tenant signed-deal onboarding and provisioning system built for small HubSpot/RevOps, Airtable/Softr, and non-PHI Legal-Ops agencies.

Walkthrough video: https://youtu.be/QWtp4zEpcDw  
Live portfolio: https://valerian-automation-portfolio.vercel.app

Most onboarding automations break halfway through. Step 1 creates a Slack channel, Step 2 builds the Airtable portal, and Step 3 hits a HubSpot `429` rate limit. A basic builder clicks retry and ends up with duplicate Slack channels and duplicate records. This control plane tracks every step in Postgres, parks only the failed step in a dead-letter queue (DLQ), and gives the ops lead a signed 1-click button in Slack to replay **only** Step 3.

## Architecture

```mermaid
flowchart LR
    S["Stripe invoice.paid Webhook"] --> V["Verify Stripe-Signature HMAC + Replay Window"]
    V -->|Invalid| R1["401/422 + Audit Log"]
    V -->|Valid| T["Load tenant_config (Postgres)"]
    T --> D{"onboarding_runs Exists?"}
    D -->|Yes| R2["200 Deduplicated"]
    D -->|No| S1["Step 1: Slack Channel (cursor lookup + create)"]
    S1 --> S2["Step 2: Airtable Portal (cursor lookup + upsert)"]
    S2 --> S3["Step 3: HubSpot Deal PATCH + v4 Associations"]
    S3 -->|429/5xx after 3 retries| DLQ["Persist Failed Step in dlq_events + Slack Replay Card (202)"]
    S3 -->|200 OK| HITL["Step 4: Slack Asset-Readiness Gate (HITL)"]
    DLQ -->|Signed 1-Click Replay| S3
    HITL -->|All required assets confirmed| S5["Step 5: HubSpot active_delivery + Audit Log"]
```

## What is actually implemented here

- **Cryptographic webhook verification (`src/security.ts`):** Real `Stripe-Signature` HMAC-SHA256 verification with `crypto.timingSafeEqual` and a 5-minute replay tolerance window.
- **Multi-tenant config isolation (`db/schema.sql`, `src/store.ts`):** Every query, idempotency key, DLQ event, HITL token, and audit entry is scoped by `tenant_id`. Identical `deal_id` values across two agencies never collide.
- **Step-level state machine (`src/engine.ts`):** One row per `(tenant_id, deal_id, step_name)` in `step_ledger`. Replay skips every `done` step and resumes only the failed one.
- **Real SaaS HTTP adapters (`src/adapters.ts`):** Native Node `fetch` adapters for HubSpot v3/v4 deal associations, Airtable multi-page cursor pagination and upsert (`PATCH` vs `POST`), Slack `conversations.list` cursor lookup and Block Kit interactive cards, and `Retry-After` header parsing.
- **Persistent DLQ & signed HITL gate:** Failed steps land in `dlq_events` with a single-use HMAC-signed replay token. Deal kickoff (`active_delivery`) stays blocked until required assets are confirmed by a human approver.
- **Append-only audit trail:** Postgres trigger `prevent_audit_log_mutation()` blocks `UPDATE` and `DELETE` on `workflow_audit_log`.
- **Importable n8n workflows (`n8n/`):** Three JSON files ready to import into self-hosted n8n (queue mode via `infra/docker-compose.yml`).
- **Zero LLM calls:** Fully deterministic backend rules. No client data or PII is sent to an AI model.

## Run locally (zero dependencies)

Requires Node.js 22+ (uses native TypeScript execution and `node:test`, no `npm install` needed):

```bash
# Run the full automated test suite
node --test tests/control-plane.test.ts

# Run the failure-injection demo (HubSpot 429 -> DLQ -> 1-click replay -> HITL gate)
node scripts/run-failure-injection-demo.ts
```

## Repo layout

- `db/schema.sql` - PostgreSQL 16 schema (`tenant_config`, `onboarding_runs`, `step_ledger`, `dlq_events`, `hitl_approvals`, `workflow_audit_log`)
- `db/seed.sql` - synthetic multi-tenant config data (zero real client data)
- `src/types.ts` - shared TypeScript contracts
- `src/security.ts` - Stripe HMAC-SHA256 verification, deterministic idempotency keys, signed HITL action tokens
- `src/store.ts` - in-memory mirror of the Postgres schema enforcing isolation, uniqueness, and append-only audit logs
- `src/adapters.ts` - production HTTP adapters (HubSpot, Airtable, Slack) plus deterministic sandbox provider for tests and demos
- `src/engine.ts` - step-level orchestration engine, retry/backoff respecting `Retry-After`, DLQ replay, and HITL asset gate
- `n8n/01_signed_deal_onboarding_control_plane.json` - main signed-deal provisioning workflow
- `n8n/02_dlq_replay_and_asset_gate_handler.json` - Slack button webhook for DLQ replay and asset approval
- `n8n/03_global_error_handler.json` - `Error Trigger` workflow appending errors to Postgres and alerting Slack
- `infra/docker-compose.yml` - Postgres 16 + Redis 7 + n8n main/worker (queue mode)
- `infra/.env.example` - sandbox environment variables template
- `docs/RUNBOOK_AND_LOOM_SCRIPT.md` - free sandbox setup guide, recovery runbook, and 90-second Loom script
- `scripts/run-failure-injection-demo.ts` - runnable end-to-end demo script
- `tests/control-plane.test.ts` - unit, isolation, failure-injection, HTTP adapter, and static artifact tests
