# Sandbox Setup, Recovery Runbook & 90-Second Loom Script

## 1. Free Sandbox Setup (Zero Spend)

Use free developer tiers only. Never commit `.env` or real tokens.

1. **Stripe Test Mode:** Create a test webhook pointing to `POST /webhook/onboarding-signed-deal` for `invoice.paid`, and copy `STRIPE_WEBHOOK_SECRET`.
2. **HubSpot Free Developer Sandbox:** Create a Private App with scopes `crm.objects.deals.read`, `crm.objects.deals.write`, `crm.objects.contacts.read`, `crm.objects.companies.read`. Add custom deal property `onboarding_portal_ref` (single-line text).
3. **Airtable Free Base:** Create table `Client Portals` with fields `deal_id`, `tenant_id`, `client_name`, `client_email`, `amount_cents`, `currency`, `slack_channel_id`. Create a personal access token scoped only to that base.
4. **Slack Free Workspace:** Create a Slack app with scopes `channels:read`, `groups:read`, `groups:write`, `chat:write`. Enable Interactivity and point the Request URL to `POST /webhook/onboarding-hitl-action`.
5. **Local Self-Hosted Stack:**
   ```bash
   cd infra
   cp .env.example .env
   # Fill N8N_ENCRYPTION_KEY (openssl rand -hex 32) and sandbox secrets
   docker compose up -d
   ```
   Postgres auto-loads `db/schema.sql` and `db/seed.sql` on first start. Import the three JSON files inside `n8n/`.

## 2. Operations & Failure Recovery Runbook

### When an onboarding run lands in `degraded_dlq`
1. Open the Slack alert card (`Onboarding Paused in DLQ`) in the tenant's ops channel.
2. Check the HTTP status and error reason (`429 rate_limit_exceeded` means upstream throttle; `401/403` means an expired or revoked sandbox token).
3. Fix the root cause (wait out the rate-limit window or rotate the tenant token in `.env` / credential vault).
4. Click **Replay Failed Step**. The control plane validates the single-use signed token, skips all steps already marked `done` in `step_ledger`, and re-runs only the failed step.
5. Verify the run moves to `awaiting_assets` and `SELECT COUNT(*) FROM dlq_events WHERE status = 'open' AND tenant_id = $1;` returns `0`.

### When the asset gate blocks kickoff (`422 missing_required_assets`)
1. Confirm which items are still missing in the `workflow_audit_log` row (`detail_json->'missing_assets'`).
2. Collect the missing items from the client and click **Mark Assets Received** again once all items in `tenant_config.required_assets_json` are present.
3. Only after every required asset is confirmed does the workflow move the HubSpot deal to `active_delivery`.

### Scope boundaries
- Non-PHI data only. Reject healthcare/PHI fields before intake.
- Client-owned cloud infra only (no local UK/EU GDPR storage on builder hardware).
- Business-hours async support (no 24/7 pager SLA implied).

## 3. 90-Second Loom Script

- **0:00 - 0:15 (Problem):** "Most agency onboarding automations break halfway through. Slack creates the channel, Airtable builds the portal, and then HubSpot throws a 429. If you hit retry, you end up with duplicate channels and duplicate records."
- **0:15 - 0:40 (Run demo):** Run `node scripts/run-failure-injection-demo.ts`. Point at step 1: "Watch what happens here. Stripe sends a real HMAC-signed webhook. Slack and Airtable finish, then I force HubSpot to return 429 on all three retries. Instead of crashing or dropping the deal, it saves the exact failed step to Postgres and posts a Replay button in Slack."
- **0:40 - 1:00 (Dedupe + partial replay):** Point at steps 2 and 3: "Even if Stripe retries the webhook while we are paused, nothing duplicates. When the ops lead clicks Replay, Slack and Airtable are skipped and only HubSpot runs."
- **1:00 - 1:20 (HITL asset gate + audit summary):** Point at steps 4, 5, and the table: "Before kickoff flips live in HubSpot, it blocks if required assets are missing. Once the account manager confirms them, HubSpot moves to active delivery and logs who approved it. One Slack channel, one Airtable record, zero open DLQ items."
- **1:20 - 1:30 (CTA):** "If you want me to wire something like this onto your HubSpot, Airtable, and Slack stack, just reply with the one onboarding step that breaks most often for your team."
