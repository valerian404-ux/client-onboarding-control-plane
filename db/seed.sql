-- Synthetic multi-tenant seed data (zero real PII or client credentials).
INSERT INTO tenant_config (
  tenant_id,
  agency_name,
  slack_channel_ops,
  hubspot_pipeline_id,
  hubspot_stage_ready,
  hubspot_stage_active,
  airtable_base_id,
  airtable_table_name,
  required_assets_json,
  max_retries,
  active
)
VALUES
  (
    'tenant_northstar',
    'Northstar RevOps (Synthetic)',
    'C0NORTHSTAROPS',
    'pipeline_revops_default',
    'contract_signed_onboarding',
    'active_delivery',
    'appSYNTHNORTH01',
    'Client Portals',
    '["brand_guidelines","hubspot_admin_invite","billing_contact"]'::jsonb,
    3,
    TRUE
  ),
  (
    'tenant_meridian',
    'Meridian Ops Studio (Synthetic)',
    'C0MERIDIANOPS',
    'pipeline_ops_retainer',
    'retainer_paid_setup',
    'kickoff_scheduled',
    'appSYNTHMERID02',
    'Onboarding Tracker',
    '["kickoff_form","airtable_workspace_invite"]'::jsonb,
    3,
    TRUE
  )
ON CONFLICT (tenant_id) DO NOTHING;
