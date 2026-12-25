export type StepName =
  | 'slack_channel_create'
  | 'airtable_portal_upsert'
  | 'hubspot_deal_stage_sync'
  | 'slack_asset_gate_open'
  | 'hubspot_kickoff_activate';

export type StepStatus = 'pending' | 'running' | 'done' | 'failed' | 'waiting_hitl';
export type RunStatus = 'in_progress' | 'awaiting_assets' | 'degraded_dlq' | 'completed';
export type DlqStatus = 'open' | 'replayed' | 'resolved' | 'dismissed';
export type ApprovalType = 'assets_received' | 'dlq_replay';
export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'expired';

export interface TenantConfig {
  tenant_id: string;
  agency_name: string;
  slack_channel_ops: string;
  hubspot_pipeline_id: string;
  hubspot_stage_ready: string;
  hubspot_stage_active: string;
  airtable_base_id: string;
  airtable_table_name: string;
  required_assets: string[];
  max_retries: number;
  active: boolean;
}

export interface SignedDealPayload {
  stripe_event_id: string;
  tenant_id: string;
  deal_id: string;
  contact_id: string;
  company_id: string;
  client_name: string;
  client_email: string;
  amount_cents: number;
  currency: string;
  assets_received?: string[];
}

export interface OnboardingRun {
  run_id: string;
  tenant_id: string;
  stripe_event_id: string;
  deal_id: string;
  client_name: string;
  client_email: string;
  amount_cents: number;
  currency: string;
  status: RunStatus;
  assets_received: string[];
  created_at: string;
  updated_at: string;
}

export interface StepRecord {
  idempotency_key: string;
  run_id: string;
  tenant_id: string;
  deal_id: string;
  step_name: StepName;
  step_order: number;
  status: StepStatus;
  attempts: number;
  external_ref_id: string | null;
  last_http_status: number | null;
  last_error: string | null;
  payload_snapshot: Record<string, unknown>;
  updated_at: string;
}

export interface DlqEvent {
  dlq_id: string;
  run_id: string;
  tenant_id: string;
  idempotency_key: string;
  step_name: StepName;
  http_status: number | null;
  error_reason: string;
  retry_after_seconds: number | null;
  payload: Record<string, unknown>;
  status: DlqStatus;
  replay_count: number;
  resolved_by: string | null;
  created_at: string;
  resolved_at: string | null;
}

export interface HitlApproval {
  approval_id: string;
  run_id: string;
  tenant_id: string;
  approval_type: ApprovalType;
  action_token_hash: string;
  status: ApprovalStatus;
  approver_id: string | null;
  note: string | null;
  expires_at: string;
  created_at: string;
  decided_at: string | null;
}

export interface AuditLogEntry {
  audit_id: number;
  tenant_id: string;
  run_id: string | null;
  execution_id: string;
  step_name: StepName | null;
  event_type: string;
  http_status: number | null;
  attempts: number | null;
  actor_id: string | null;
  detail: Record<string, unknown>;
  created_at: string;
}

export interface ProviderCallResult {
  ok: boolean;
  http_status: number;
  external_ref_id?: string;
  error?: string;
  retry_after_seconds?: number;
  deduplicated?: boolean;
  pages_fetched?: number;
}

export interface OnboardingProviders {
  createOrFindSlackChannel(input: {
    tenant: TenantConfig;
    deal_id: string;
    client_name: string;
    idempotency_key: string;
  }): Promise<ProviderCallResult>;

  upsertAirtablePortal(input: {
    tenant: TenantConfig;
    deal_id: string;
    client_name: string;
    client_email: string;
    amount_cents: number;
    currency: string;
    slack_channel_id: string;
    idempotency_key: string;
  }): Promise<ProviderCallResult>;

  syncHubSpotDealStage(input: {
    tenant: TenantConfig;
    deal_id: string;
    contact_id: string;
    company_id: string;
    stage_id: string;
    portal_record_id: string;
    idempotency_key: string;
  }): Promise<ProviderCallResult>;

  postSlackActionCard(input: {
    tenant: TenantConfig;
    channel_id: string;
    card_type: 'asset_gate' | 'dlq_alert';
    title: string;
    summary: string;
    action_token: string;
    metadata: Record<string, unknown>;
  }): Promise<ProviderCallResult>;
}
