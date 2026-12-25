import crypto from 'node:crypto';
import type {
  AuditLogEntry,
  DlqEvent,
  HitlApproval,
  OnboardingRun,
  StepName,
  StepRecord,
  TenantConfig,
} from './types.ts';

/**
 * In-memory store matching the exact PostgreSQL schema in db/schema.sql.
 * Enforces multi-tenant isolation, idempotent step uniqueness, DLQ lifecycle,
 * HITL token hashing, and append-only audit log immutability.
 */
export class InMemoryControlPlaneStore {
  private readonly tenants = new Map<string, TenantConfig>();
  private readonly runs = new Map<string, OnboardingRun>();
  private readonly runByTenantDeal = new Map<string, string>();
  private readonly runByTenantEvent = new Map<string, string>();
  private readonly steps = new Map<string, StepRecord>();
  private readonly dlq = new Map<string, DlqEvent>();
  private readonly approvals = new Map<string, HitlApproval>();
  private readonly approvalIdByHash = new Map<string, string>();
  private readonly auditLog: AuditLogEntry[] = [];
  private nextAuditId = 1;

  seedTenant(config: TenantConfig): void {
    this.tenants.set(config.tenant_id, structuredClone(config));
  }

  getTenant(tenantId: string): TenantConfig | undefined {
    const t = this.tenants.get(tenantId);
    return t && t.active ? structuredClone(t) : undefined;
  }

  getRunById(tenantId: string, runId: string): OnboardingRun | undefined {
    const run = this.runs.get(runId);
    if (!run || run.tenant_id !== tenantId) {
      return undefined;
    }
    return structuredClone(run);
  }

  findRunByTenantEvent(tenantId: string, stripeEventId: string): OnboardingRun | undefined {
    const runId = this.runByTenantEvent.get(`${tenantId}:${stripeEventId}`);
    return runId ? this.getRunById(tenantId, runId) : undefined;
  }

  findRunByTenantDeal(tenantId: string, dealId: string): OnboardingRun | undefined {
    const runId = this.runByTenantDeal.get(`${tenantId}:${dealId}`);
    return runId ? this.getRunById(tenantId, runId) : undefined;
  }

  createRun(input: Omit<OnboardingRun, 'run_id' | 'created_at' | 'updated_at'>): OnboardingRun {
    const eventKey = `${input.tenant_id}:${input.stripe_event_id}`;
    const dealKey = `${input.tenant_id}:${input.deal_id}`;
    if (this.runByTenantEvent.has(eventKey) || this.runByTenantDeal.has(dealKey)) {
      throw new Error(`Duplicate onboarding run for tenant=${input.tenant_id}, deal=${input.deal_id}`);
    }
    const now = new Date().toISOString();
    const run: OnboardingRun = {
      ...structuredClone(input),
      run_id: `run_${crypto.randomBytes(8).toString('hex')}`,
      created_at: now,
      updated_at: now,
    };
    this.runs.set(run.run_id, run);
    this.runByTenantEvent.set(eventKey, run.run_id);
    this.runByTenantDeal.set(dealKey, run.run_id);
    return structuredClone(run);
  }

  updateRun(
    tenantId: string,
    runId: string,
    patch: Partial<Pick<OnboardingRun, 'status' | 'assets_received'>>
  ): OnboardingRun {
    const run = this.runs.get(runId);
    if (!run || run.tenant_id !== tenantId) {
      throw new Error(`Run not found for tenant=${tenantId}, run=${runId}`);
    }
    if (patch.status) run.status = patch.status;
    if (patch.assets_received) run.assets_received = [...new Set(patch.assets_received)];
    run.updated_at = new Date().toISOString();
    return structuredClone(run);
  }

  upsertStep(step: Omit<StepRecord, 'updated_at'>): StepRecord {
    const existing = this.steps.get(step.idempotency_key);
    if (existing && existing.tenant_id !== step.tenant_id) {
      throw new Error('Cross-tenant step ledger collision rejected');
    }
    const record: StepRecord = {
      ...structuredClone(step),
      updated_at: new Date().toISOString(),
    };
    this.steps.set(record.idempotency_key, record);
    return structuredClone(record);
  }

  getStep(tenantId: string, idempotencyKey: string): StepRecord | undefined {
    const step = this.steps.get(idempotencyKey);
    if (!step || step.tenant_id !== tenantId) {
      return undefined;
    }
    return structuredClone(step);
  }

  getStepsForRun(tenantId: string, runId: string): StepRecord[] {
    return [...this.steps.values()]
      .filter((s) => s.tenant_id === tenantId && s.run_id === runId)
      .sort((a, b) => a.step_order - b.step_order)
      .map((s) => structuredClone(s));
  }

  createDlqEvent(input: {
    run_id: string;
    tenant_id: string;
    idempotency_key: string;
    step_name: StepName;
    http_status: number | null;
    error_reason: string;
    retry_after_seconds: number | null;
    payload: Record<string, unknown>;
  }): DlqEvent {
    const existingOpen = [...this.dlq.values()].find(
      (d) =>
        d.tenant_id === input.tenant_id &&
        d.idempotency_key === input.idempotency_key &&
        d.status === 'open'
    );
    if (existingOpen) {
      existingOpen.http_status = input.http_status;
      existingOpen.error_reason = input.error_reason;
      existingOpen.retry_after_seconds = input.retry_after_seconds;
      return structuredClone(existingOpen);
    }

    const event: DlqEvent = {
      dlq_id: `dlq_${crypto.randomBytes(6).toString('hex')}`,
      ...structuredClone(input),
      status: 'open',
      replay_count: 0,
      resolved_by: null,
      created_at: new Date().toISOString(),
      resolved_at: null,
    };
    this.dlq.set(event.dlq_id, event);
    return structuredClone(event);
  }

  getDlqEvent(tenantId: string, dlqId: string): DlqEvent | undefined {
    const event = this.dlq.get(dlqId);
    if (!event || event.tenant_id !== tenantId) {
      return undefined;
    }
    return structuredClone(event);
  }

  listOpenDlq(tenantId: string): DlqEvent[] {
    return [...this.dlq.values()]
      .filter((d) => d.tenant_id === tenantId && d.status === 'open')
      .map((d) => structuredClone(d));
  }

  updateDlqEvent(
    tenantId: string,
    dlqId: string,
    patch: Partial<Pick<DlqEvent, 'status' | 'replay_count' | 'resolved_by' | 'resolved_at' | 'error_reason' | 'http_status'>>
  ): DlqEvent {
    const event = this.dlq.get(dlqId);
    if (!event || event.tenant_id !== tenantId) {
      throw new Error(`DLQ event not found for tenant=${tenantId}, dlq=${dlqId}`);
    }
    Object.assign(event, patch);
    return structuredClone(event);
  }

  createApproval(input: {
    run_id: string;
    tenant_id: string;
    approval_type: HitlApproval['approval_type'];
    action_token_hash: string;
    ttl_seconds: number;
  }): HitlApproval {
    const now = Date.now();
    const approval: HitlApproval = {
      approval_id: `apr_${crypto.randomBytes(6).toString('hex')}`,
      run_id: input.run_id,
      tenant_id: input.tenant_id,
      approval_type: input.approval_type,
      action_token_hash: input.action_token_hash,
      status: 'pending',
      approver_id: null,
      note: null,
      expires_at: new Date(now + input.ttl_seconds * 1000).toISOString(),
      created_at: new Date(now).toISOString(),
      decided_at: null,
    };
    this.approvals.set(approval.approval_id, approval);
    this.approvalIdByHash.set(approval.action_token_hash, approval.approval_id);
    return structuredClone(approval);
  }

  findApprovalByTokenHash(tenantId: string, tokenHash: string): HitlApproval | undefined {
    const id = this.approvalIdByHash.get(tokenHash);
    if (!id) return undefined;
    const approval = this.approvals.get(id);
    if (!approval || approval.tenant_id !== tenantId) return undefined;
    return structuredClone(approval);
  }

  decideApproval(
    tenantId: string,
    approvalId: string,
    status: 'approved' | 'rejected' | 'expired',
    approverId: string,
    note?: string
  ): HitlApproval {
    const approval = this.approvals.get(approvalId);
    if (!approval || approval.tenant_id !== tenantId) {
      throw new Error(`Approval not found for tenant=${tenantId}, approval=${approvalId}`);
    }
    approval.status = status;
    approval.approver_id = approverId;
    approval.note = note ?? null;
    approval.decided_at = new Date().toISOString();
    return structuredClone(approval);
  }

  appendAudit(entry: Omit<AuditLogEntry, 'audit_id' | 'created_at'>): AuditLogEntry {
    const saved: AuditLogEntry = {
      audit_id: this.nextAuditId++,
      ...structuredClone(entry),
      created_at: new Date().toISOString(),
    };
    this.auditLog.push(Object.freeze(saved));
    return structuredClone(saved);
  }

  getAuditLog(tenantId: string, runId?: string): AuditLogEntry[] {
    return this.auditLog
      .filter((e) => e.tenant_id === tenantId && (!runId || e.run_id === runId))
      .map((e) => structuredClone(e));
  }
}
