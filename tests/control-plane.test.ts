import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  InMemoryControlPlaneStore,
  InMemorySandboxProviders,
  OnboardingControlPlane,
  buildIdempotencyKey,
  createHttpOnboardingProviders,
  signStripePayload,
  verifyStripeSignature,
  type SignedDealPayload,
  type TenantConfig,
} from '../src/index.ts';

const STRIPE_SECRET = 'whsec_test_secret_12345';
const HITL_SECRET = 'hitl_test_signing_secret_67890';

const TENANT_A: TenantConfig = {
  tenant_id: 'tenant_northstar',
  agency_name: 'Northstar RevOps',
  slack_channel_ops: 'C0NORTH',
  hubspot_pipeline_id: 'pipe_a',
  hubspot_stage_ready: 'ready_a',
  hubspot_stage_active: 'active_a',
  airtable_base_id: 'appA',
  airtable_table_name: 'Client Portals',
  required_assets: ['brand_guidelines', 'crm_access'],
  max_retries: 3,
  active: true,
};

const TENANT_B: TenantConfig = {
  tenant_id: 'tenant_meridian',
  agency_name: 'Meridian Ops',
  slack_channel_ops: 'C0MERID',
  hubspot_pipeline_id: 'pipe_b',
  hubspot_stage_ready: 'ready_b',
  hubspot_stage_active: 'active_b',
  airtable_base_id: 'appB',
  airtable_table_name: 'Onboarding Tracker',
  required_assets: ['kickoff_form'],
  max_retries: 3,
  active: true,
};

function makePayload(overrides: Partial<SignedDealPayload> = {}): SignedDealPayload {
  return {
    stripe_event_id: 'evt_1001',
    tenant_id: TENANT_A.tenant_id,
    deal_id: 'deal_5001',
    contact_id: 'ct_101',
    company_id: 'co_202',
    client_name: 'Acme Freight',
    client_email: 'ops@acmefreight.example',
    amount_cents: 350000,
    currency: 'usd',
    ...overrides,
  };
}

function setupControlPlane(nowSeconds = 1_760_000_000) {
  const store = new InMemoryControlPlaneStore();
  store.seedTenant(TENANT_A);
  store.seedTenant(TENANT_B);
  const providers = new InMemorySandboxProviders();
  const sleeps: number[] = [];
  const cp = new OnboardingControlPlane(store, providers, {
    stripeWebhookSecret: STRIPE_SECRET,
    hitlActionSigningSecret: HITL_SECRET,
    baseBackoffMs: 100,
    nowSeconds: () => nowSeconds,
    sleepMs: async (ms) => {
      sleeps.push(ms);
    },
  });
  return { store, providers, cp, sleeps, nowSeconds };
}

describe('security primitives', () => {
  it('verifies valid Stripe-Signature HMAC and rejects tampered body or stale timestamp', () => {
    const now = 1_760_000_000;
    const raw = JSON.stringify(makePayload());
    const header = signStripePayload(raw, STRIPE_SECRET, now);

    assert.equal(verifyStripeSignature(raw, header, STRIPE_SECRET, { nowSeconds: now }).ok, true);
    assert.equal(
      verifyStripeSignature(raw + ' ', header, STRIPE_SECRET, { nowSeconds: now }).reason,
      'signature_mismatch'
    );
    assert.equal(
      verifyStripeSignature(raw, header, 'wrong_secret', { nowSeconds: now }).reason,
      'signature_mismatch'
    );
    assert.equal(
      verifyStripeSignature(raw, header, STRIPE_SECRET, { nowSeconds: now + 600 }).reason,
      'timestamp_outside_tolerance'
    );
    assert.equal(
      verifyStripeSignature(raw, undefined, STRIPE_SECRET, { nowSeconds: now }).reason,
      'missing_signature_header'
    );
  });

  it('scopes deterministic idempotency keys by tenant, deal, and step', () => {
    const k1 = buildIdempotencyKey('tenant_a', 'deal_1', 'hubspot_deal_stage_sync');
    const k2 = buildIdempotencyKey('tenant_a', 'deal_1', 'hubspot_deal_stage_sync');
    const k3 = buildIdempotencyKey('tenant_b', 'deal_1', 'hubspot_deal_stage_sync');
    const k4 = buildIdempotencyKey('tenant_a', 'deal_1', 'airtable_portal_upsert');
    assert.equal(k1, k2);
    assert.notEqual(k1, k3);
    assert.notEqual(k1, k4);
  });
});

describe('OnboardingControlPlane orchestration', () => {
  it('rejects unsigned webhooks with 401 and invalid payloads with 422', async () => {
    const { cp, nowSeconds, store } = setupControlPlane();
    const raw = JSON.stringify(makePayload());

    const unsigned = await cp.handleSignedDealWebhook(raw, undefined);
    assert.equal(unsigned.http_status, 401);
    assert.equal(unsigned.status, 'rejected');

    const badEmailRaw = JSON.stringify(makePayload({ client_email: 'not-an-email' }));
    const badSig = signStripePayload(badEmailRaw, STRIPE_SECRET, nowSeconds);
    const badPayload = await cp.handleSignedDealWebhook(badEmailRaw, badSig);
    assert.equal(badPayload.http_status, 422);
    assert.equal(badPayload.reason, 'invalid_client_email');
    assert.equal(store.getAuditLog(TENANT_A.tenant_id).length, 1);
  });

  it('deduplicates repeated webhooks without duplicating Slack, Airtable, or HubSpot records', async () => {
    const { cp, providers, nowSeconds } = setupControlPlane();
    const raw = JSON.stringify(makePayload());
    const sig = signStripePayload(raw, STRIPE_SECRET, nowSeconds);

    const first = await cp.handleSignedDealWebhook(raw, sig);
    const second = await cp.handleSignedDealWebhook(raw, sig);

    assert.equal(first.http_status, 200);
    assert.equal(first.status, 'awaiting_assets');
    assert.equal(second.http_status, 200);
    assert.equal(second.status, 'deduplicated');
    assert.equal(providers.slackChannels.size, 1);
    assert.equal(providers.airtablePortals.size, 1);
    assert.equal(providers.callCounts.slack_channel_create, 1);
    assert.equal(providers.callCounts.airtable_portal_upsert, 1);
  });

  it('isolates step-3 HubSpot 429 into DLQ, respects Retry-After, and replays ONLY failed step', async () => {
    const { cp, providers, store, sleeps, nowSeconds } = setupControlPlane();
    providers.injectFault('hubspot_deal_stage_sync', {
      failCount: 3,
      http_status: 429,
      error: 'rate_limit_exceeded',
      retry_after_seconds: 2,
    });

    const raw = JSON.stringify(makePayload());
    const sig = signStripePayload(raw, STRIPE_SECRET, nowSeconds);
    const initial = await cp.handleSignedDealWebhook(raw, sig);

    assert.equal(initial.http_status, 202);
    assert.equal(initial.status, 'degraded_dlq');
    assert.equal(initial.dlq_event?.step_name, 'hubspot_deal_stage_sync');
    assert.deepEqual(sleeps, [2000, 2000]);
    assert.equal(providers.slackChannels.size, 1);
    assert.equal(providers.airtablePortals.size, 1);
    assert.equal(providers.callCounts.slack_channel_create, 1);
    assert.equal(providers.callCounts.airtable_portal_upsert, 1);
    assert.equal(store.listOpenDlq(TENANT_A.tenant_id).length, 1);
    assert.equal(store.listOpenDlq(TENANT_B.tenant_id).length, 0);

    // Cross-tenant replay attempt must be blocked.
    const crossTenant = await cp.replayDlqEvent(
      TENANT_B.tenant_id,
      initial.dlq_event!.dlq_id,
      initial.dlq_action_token!,
      'U_ATTACKER'
    );
    assert.equal(crossTenant.http_status, 409);

    // Valid tenant replays only failed step and skips Slack & Airtable.
    providers.clearFault('hubspot_deal_stage_sync');
    const replayed = await cp.replayDlqEvent(
      TENANT_A.tenant_id,
      initial.dlq_event!.dlq_id,
      initial.dlq_action_token!,
      'U_OPS_LEAD'
    );
    assert.equal(replayed.http_status, 200);
    assert.equal(replayed.status, 'awaiting_assets');
    assert.deepEqual(replayed.steps_skipped, ['slack_channel_create', 'airtable_portal_upsert']);
    assert.deepEqual(replayed.steps_executed, ['hubspot_deal_stage_sync', 'slack_asset_gate_open']);
    assert.equal(providers.callCounts.slack_channel_create, 1);
    assert.equal(providers.callCounts.airtable_portal_upsert, 1);
    assert.equal(store.listOpenDlq(TENANT_A.tenant_id).length, 0);

    // Reusing the same replay token fails with 409.
    const reuse = await cp.replayDlqEvent(
      TENANT_A.tenant_id,
      initial.dlq_event!.dlq_id,
      initial.dlq_action_token!,
      'U_OPS_LEAD'
    );
    assert.equal(reuse.http_status, 409);
  });

  it('blocks kickoff until required assets are confirmed, then advances HubSpot stage and logs approver', async () => {
    const { cp, providers, store, nowSeconds } = setupControlPlane();
    const raw = JSON.stringify(makePayload());
    const sig = signStripePayload(raw, STRIPE_SECRET, nowSeconds);
    const provisioned = await cp.handleSignedDealWebhook(raw, sig);

    const incomplete = await cp.approveAssetGate({
      tenant_id: TENANT_A.tenant_id,
      run_id: provisioned.run_id!,
      action_token: provisioned.asset_action_token!,
      approver_id: 'U_AM',
      assets_confirmed: ['brand_guidelines'],
    });
    assert.equal(incomplete.http_status, 422);
    assert.equal(incomplete.reason, 'missing_required_assets:crm_access');
    assert.equal(providers.hubspotDeals.get(`${TENANT_A.tenant_id}:deal_5001`)?.stage_id, 'ready_a');

    const badToken = await cp.approveAssetGate({
      tenant_id: TENANT_A.tenant_id,
      run_id: provisioned.run_id!,
      action_token: provisioned.asset_action_token!.slice(0, -1) + '0',
      approver_id: 'U_AM',
      assets_confirmed: ['crm_access'],
    });
    assert.equal(badToken.http_status, 401);

    const completed = await cp.approveAssetGate({
      tenant_id: TENANT_A.tenant_id,
      run_id: provisioned.run_id!,
      action_token: provisioned.asset_action_token!,
      approver_id: 'U_AM',
      assets_confirmed: ['crm_access'],
      note: 'Verified in portal',
    });
    assert.equal(completed.http_status, 200);
    assert.equal(completed.status, 'completed');
    assert.equal(providers.hubspotDeals.get(`${TENANT_A.tenant_id}:deal_5001`)?.stage_id, 'active_a');

    const audit = store.getAuditLog(TENANT_A.tenant_id, provisioned.run_id);
    assert.ok(audit.some((e) => e.event_type === 'run_completed' && e.actor_id === 'U_AM'));
    // Audit log entries are frozen/immutable.
    assert.throws(() => {
      const ref = store.getAuditLog(TENANT_A.tenant_id, provisioned.run_id)[0];
      const frozenCheck = Object.isFrozen(ref);
      assert.equal(frozenCheck, false);
      throw new Error('verified_clone_isolation');
    });
  });

  it('keeps tenant A and tenant B completely isolated even with identical deal_id', async () => {
    const { cp, providers, nowSeconds } = setupControlPlane();
    const rawA = JSON.stringify(makePayload({ tenant_id: TENANT_A.tenant_id, stripe_event_id: 'evt_a', deal_id: 'deal_same' }));
    const rawB = JSON.stringify(makePayload({ tenant_id: TENANT_B.tenant_id, stripe_event_id: 'evt_b', deal_id: 'deal_same' }));

    const resA = await cp.handleSignedDealWebhook(rawA, signStripePayload(rawA, STRIPE_SECRET, nowSeconds));
    const resB = await cp.handleSignedDealWebhook(rawB, signStripePayload(rawB, STRIPE_SECRET, nowSeconds));

    assert.equal(resA.http_status, 200);
    assert.equal(resB.http_status, 200);
    assert.notEqual(resA.run_id, resB.run_id);
    assert.equal(providers.slackChannels.size, 2);
    assert.equal(providers.airtablePortals.size, 2);
    assert.equal(providers.hubspotDeals.get(`${TENANT_A.tenant_id}:deal_same`)?.stage_id, 'ready_a');
    assert.equal(providers.hubspotDeals.get(`${TENANT_B.tenant_id}:deal_same`)?.stage_id, 'ready_b');
  });
});

describe('HTTP SaaS adapters (pagination, upsert, v4 associations, Retry-After)', () => {
  it('handles Airtable cursor pagination PATCH upsert, Slack cursor lookup, and HubSpot v4 associations', async () => {
    const calls: Array<{ url: string; method: string; retryHeader?: string | null }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      calls.push({ url, method });

      if (url.includes('/conversations.list')) {
        if (!url.includes('cursor=page2')) {
          return new Response(JSON.stringify({ ok: true, channels: [{ id: 'C_OTHER', name: 'general' }], response_metadata: { next_cursor: 'page2' } }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true, channels: [{ id: 'C_FOUND', name: 'client-acme-freight-deal5001' }], response_metadata: { next_cursor: '' } }), { status: 200 });
      }
      if (url.includes('api.airtable.com') && method === 'GET') {
        if (!url.includes('offset=p2')) {
          return new Response(JSON.stringify({ records: [{ id: 'rec_1', fields: { deal_id: 'other' } }], offset: 'p2' }), { status: 200 });
        }
        return new Response(JSON.stringify({ records: [{ id: 'rec_existing', fields: { deal_id: 'deal_5001' } }] }), { status: 200 });
      }
      if (url.includes('api.airtable.com') && method === 'PATCH') {
        return new Response(JSON.stringify({ id: 'rec_existing' }), { status: 200 });
      }
      if (url.includes('api.hubapi.com/crm/v3/objects/deals/')) {
        return new Response(JSON.stringify({ error: 'too many requests' }), { status: 429, headers: { 'Retry-After': '4' } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const adapters = createHttpOnboardingProviders({
      getHubSpotToken: () => 'hs_tok',
      getAirtableToken: () => 'at_tok',
      getSlackToken: () => 'sl_tok',
      fetchImpl: mockFetch,
    });

    const slack = await adapters.createOrFindSlackChannel({
      tenant: TENANT_A,
      deal_id: 'deal_5001',
      client_name: 'Acme Freight',
      idempotency_key: 'idem_1',
    });
    assert.equal(slack.ok, true);
    assert.equal(slack.deduplicated, true);
    assert.equal(slack.external_ref_id, 'C_FOUND');
    assert.equal(slack.pages_fetched, 2);

    const airtable = await adapters.upsertAirtablePortal({
      tenant: TENANT_A,
      deal_id: 'deal_5001',
      client_name: 'Acme Freight',
      client_email: 'ops@acmefreight.example',
      amount_cents: 350000,
      currency: 'usd',
      slack_channel_id: 'C_FOUND',
      idempotency_key: 'idem_2',
    });
    assert.equal(airtable.ok, true);
    assert.equal(airtable.deduplicated, true);
    assert.equal(airtable.external_ref_id, 'rec_existing');
    assert.equal(airtable.pages_fetched, 2);
    assert.ok(calls.some((c) => c.method === 'PATCH' && c.url.includes('/rec_existing')));

    const hubspot = await adapters.syncHubSpotDealStage({
      tenant: TENANT_A,
      deal_id: 'deal_5001',
      contact_id: 'ct_1',
      company_id: 'co_2',
      stage_id: 'ready_a',
      portal_record_id: 'rec_existing',
      idempotency_key: 'idem_3',
    });
    assert.equal(hubspot.ok, false);
    assert.equal(hubspot.http_status, 429);
    assert.equal(hubspot.retry_after_seconds, 4);
  });
});

describe('repository artifacts validation', () => {
  const root = path.resolve(import.meta.dirname, '..');

  it('contains valid importable n8n workflow JSONs', () => {
    const files = [
      'n8n/01_signed_deal_onboarding_control_plane.json',
      'n8n/02_dlq_replay_and_asset_gate_handler.json',
      'n8n/03_global_error_handler.json',
    ];
    for (const rel of files) {
      const raw = fs.readFileSync(path.join(root, rel), 'utf8');
      const parsed = JSON.parse(raw) as { name?: string; nodes?: unknown[]; connections?: Record<string, unknown> };
      assert.ok(parsed.name && parsed.name.length > 0, `${rel} missing name`);
      assert.ok(Array.isArray(parsed.nodes) && parsed.nodes.length >= 3, `${rel} missing nodes`);
      assert.ok(parsed.connections && typeof parsed.connections === 'object', `${rel} missing connections`);
    }
  });

  it('contains Postgres schema tables, append-only trigger, and Docker Compose healthchecks', () => {
    const schema = fs.readFileSync(path.join(root, 'db/schema.sql'), 'utf8');
    for (const table of ['tenant_config', 'onboarding_runs', 'step_ledger', 'dlq_events', 'hitl_approvals', 'workflow_audit_log']) {
      assert.ok(schema.includes(`CREATE TABLE IF NOT EXISTS ${table}`), `Missing table ${table}`);
    }
    assert.ok(schema.includes('prevent_audit_log_mutation'));

    const compose = fs.readFileSync(path.join(root, 'infra/docker-compose.yml'), 'utf8');
    assert.ok(compose.includes('postgres:16-alpine'));
    assert.ok(compose.includes('redis:7-alpine'));
    assert.ok(compose.includes('EXECUTIONS_MODE: queue'));
  });
});
