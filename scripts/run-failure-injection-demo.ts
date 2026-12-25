import {
  InMemoryControlPlaneStore,
  InMemorySandboxProviders,
  OnboardingControlPlane,
  signStripePayload,
  type SignedDealPayload,
} from '../src/index.ts';

const STRIPE_SECRET = 'whsec_demo_sandbox_secret_2026';
const HITL_SECRET = 'hitl_demo_signing_secret_32_bytes_hex';

async function main(): Promise<void> {
  const store = new InMemoryControlPlaneStore();
  const providers = new InMemorySandboxProviders();
  const controlPlane = new OnboardingControlPlane(store, providers, {
    stripeWebhookSecret: STRIPE_SECRET,
    hitlActionSigningSecret: HITL_SECRET,
    baseBackoffMs: 10,
    sleepMs: async () => {},
  });

  store.seedTenant({
    tenant_id: 'tenant_northstar',
    agency_name: 'Northstar RevOps (Synthetic)',
    slack_channel_ops: 'C0NORTHSTAROPS',
    hubspot_pipeline_id: 'pipeline_revops_default',
    hubspot_stage_ready: 'contract_signed_onboarding',
    hubspot_stage_active: 'active_delivery',
    airtable_base_id: 'appSYNTHNORTH01',
    airtable_table_name: 'Client Portals',
    required_assets: ['brand_guidelines', 'hubspot_admin_invite', 'billing_contact'],
    max_retries: 3,
    active: true,
  });

  const dealPayload: SignedDealPayload = {
    stripe_event_id: 'evt_demo_9001',
    tenant_id: 'tenant_northstar',
    deal_id: 'deal_44019',
    contact_id: 'ct_8812',
    company_id: 'co_3319',
    client_name: 'Harbor Logistics',
    client_email: 'ops@harborlogistics.example',
    amount_cents: 450000,
    currency: 'usd',
  };

  const rawBody = JSON.stringify(dealPayload);
  const signature = signStripePayload(rawBody, STRIPE_SECRET);

  console.log('\n=== Client Onboarding Control Plane: Failure-Injection Demo ===\n');

  // Inject HubSpot 429 across all 3 retry attempts to force partial failure.
  providers.injectFault('hubspot_deal_stage_sync', {
    failCount: 3,
    http_status: 429,
    error: 'rate_limit_exceeded',
    retry_after_seconds: 2,
  });

  const step1 = await controlPlane.handleSignedDealWebhook(rawBody, signature);
  console.log('1) Initial signed webhook (HubSpot 429 injected):');
  console.log(`   HTTP ${step1.http_status} | status=${step1.status} | executed=${step1.steps_executed?.join(', ')}`);
  console.log(`   DLQ event created: ${step1.dlq_event?.dlq_id} (step=${step1.dlq_event?.step_name}, retry_after=${step1.dlq_event?.retry_after_seconds}s)`);

  // Duplicate webhook replay arrives while Step 3 is paused in DLQ.
  const dup = await controlPlane.handleSignedDealWebhook(rawBody, signature);
  console.log('\n2) Duplicate webhook arrives while paused in DLQ:');
  console.log(`   HTTP ${dup.http_status} | status=${dup.status} | executed=${dup.steps_executed?.length ?? 0}`);

  // Clear fault and click 1-click Replay button from Slack.
  providers.clearFault('hubspot_deal_stage_sync');
  const replayed = await controlPlane.replayDlqEvent(
    'tenant_northstar',
    step1.dlq_event!.dlq_id,
    step1.dlq_action_token!,
    'U_OPS_LEAD'
  );
  console.log('\n3) Ops lead clicks Replay Failed Step in Slack:');
  console.log(`   HTTP ${replayed.http_status} | status=${replayed.status}`);
  console.log(`   skipped (already done): ${replayed.steps_skipped?.join(', ')}`);
  console.log(`   executed (resumed only): ${replayed.steps_executed?.join(', ')}`);

  // Try approving kickoff before all assets are in.
  const partialGate = await controlPlane.approveAssetGate({
    tenant_id: 'tenant_northstar',
    run_id: replayed.run_id!,
    action_token: replayed.asset_action_token!,
    approver_id: 'U_AM_SARAH',
    assets_confirmed: ['brand_guidelines'],
  });
  console.log('\n4) Account manager clicks Approve with missing assets:');
  console.log(`   HTTP ${partialGate.http_status} | status=${partialGate.status} | reason=${partialGate.reason}`);

  // Confirm all required assets to activate HubSpot kickoff.
  const completed = await controlPlane.approveAssetGate({
    tenant_id: 'tenant_northstar',
    run_id: replayed.run_id!,
    action_token: replayed.asset_action_token!,
    approver_id: 'U_AM_SARAH',
    assets_confirmed: ['hubspot_admin_invite', 'billing_contact'],
    note: 'All kickoff assets checked in portal.',
  });
  console.log('\n5) Account manager confirms remaining assets:');
  console.log(`   HTTP ${completed.http_status} | status=${completed.status} | hubspot_stage=${providers.hubspotDeals.get('tenant_northstar:deal_44019')?.stage_id}`);

  console.log('\n=== Idempotency & Audit Summary ===');
  console.table({
    slack_channels_created: providers.slackChannels.size,
    slack_create_calls: providers.callCounts.slack_channel_create,
    airtable_portals_created: providers.airtablePortals.size,
    airtable_upsert_calls: providers.callCounts.airtable_portal_upsert,
    hubspot_sync_calls_incl_retries_and_kickoff: providers.callCounts.hubspot_deal_stage_sync,
    open_dlq_events_remaining: store.listOpenDlq('tenant_northstar').length,
    audit_log_entries: store.getAuditLog('tenant_northstar').length,
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
