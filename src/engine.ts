import crypto from 'node:crypto';
import {
  buildIdempotencyKey,
  createSignedActionToken,
  hashActionToken,
  verifySignedActionToken,
  verifyStripeSignature,
} from './security.ts';
import type { InMemoryControlPlaneStore } from './store.ts';
import type {
  DlqEvent,
  OnboardingProviders,
  OnboardingRun,
  ProviderCallResult,
  SignedDealPayload,
  StepName,
  TenantConfig,
} from './types.ts';

export interface ControlPlaneConfig {
  stripeWebhookSecret: string;
  hitlActionSigningSecret: string;
  sleepMs?: (ms: number) => Promise<void>;
  baseBackoffMs?: number;
  nowSeconds?: () => number;
}

export interface HandleWebhookResponse {
  http_status: number;
  status: 'accepted' | 'deduplicated' | 'degraded_dlq' | 'awaiting_assets' | 'completed' | 'rejected';
  run_id?: string;
  dlq_event?: DlqEvent;
  asset_action_token?: string;
  dlq_action_token?: string;
  reason?: string;
  steps_executed?: StepName[];
  steps_skipped?: StepName[];
}

const PROVISIONING_ORDER: StepName[] = [
  'slack_channel_create',
  'airtable_portal_upsert',
  'hubspot_deal_stage_sync',
  'slack_asset_gate_open',
];

function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

/**
 * Multi-tenant Signed-Deal Client Onboarding Control Plane.
 * Enforces webhook HMAC verification, tenant config isolation, step-level idempotency,
 * Retry-After aware retries, persistent DLQ with partial-failure replay,
 * human-in-the-loop asset gating, and append-only audit logging.
 */
export class OnboardingControlPlane {
  private readonly store: InMemoryControlPlaneStore;
  private readonly providers: OnboardingProviders;
  private readonly config: ControlPlaneConfig;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly baseBackoffMs: number;
  private readonly nowSeconds: () => number;

  constructor(
    store: InMemoryControlPlaneStore,
    providers: OnboardingProviders,
    config: ControlPlaneConfig
  ) {
    this.store = store;
    this.providers = providers;
    this.config = config;
    this.sleepFn = config.sleepMs ?? (async () => {});
    this.baseBackoffMs = config.baseBackoffMs ?? 150;
    this.nowSeconds = config.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  }

  async handleSignedDealWebhook(rawBody: string, stripeSignatureHeader: string | undefined): Promise<HandleWebhookResponse> {
    const executionId = `exec_${crypto.randomBytes(6).toString('hex')}`;

    const sig = verifyStripeSignature(rawBody, stripeSignatureHeader, this.config.stripeWebhookSecret, {
      nowSeconds: this.nowSeconds(),
      toleranceSeconds: 300,
    });
    if (!sig.ok) {
      this.store.appendAudit({
        tenant_id: 'unknown',
        run_id: null,
        execution_id: executionId,
        step_name: null,
        event_type: 'webhook_signature_rejected',
        http_status: 401,
        attempts: 1,
        actor_id: 'stripe_webhook',
        detail: { reason: sig.reason },
      });
      return { http_status: 401, status: 'rejected', reason: sig.reason };
    }

    let payload: SignedDealPayload;
    try {
      payload = JSON.parse(rawBody) as SignedDealPayload;
    } catch {
      return { http_status: 400, status: 'rejected', reason: 'invalid_json' };
    }

    const validationError = this.validatePayload(payload);
    if (validationError) {
      this.store.appendAudit({
        tenant_id: payload.tenant_id || 'unknown',
        run_id: null,
        execution_id: executionId,
        step_name: null,
        event_type: 'payload_validation_rejected',
        http_status: 422,
        attempts: 1,
        actor_id: 'validator',
        detail: { reason: validationError },
      });
      return { http_status: 422, status: 'rejected', reason: validationError };
    }

    const tenant = this.store.getTenant(payload.tenant_id);
    if (!tenant) {
      return { http_status: 403, status: 'rejected', reason: 'unknown_or_inactive_tenant' };
    }

    // Deduplicate on (tenant_id, stripe_event_id) or (tenant_id, deal_id).
    const existing =
      this.store.findRunByTenantEvent(tenant.tenant_id, payload.stripe_event_id) ??
      this.store.findRunByTenantDeal(tenant.tenant_id, payload.deal_id);
    if (existing) {
      this.store.appendAudit({
        tenant_id: tenant.tenant_id,
        run_id: existing.run_id,
        execution_id: executionId,
        step_name: null,
        event_type: 'webhook_deduplicated',
        http_status: 200,
        attempts: 1,
        actor_id: 'stripe_webhook',
        detail: { stripe_event_id: payload.stripe_event_id, deal_id: payload.deal_id },
      });
      return { http_status: 200, status: 'deduplicated', run_id: existing.run_id, steps_executed: [], steps_skipped: PROVISIONING_ORDER };
    }

    const run = this.store.createRun({
      tenant_id: tenant.tenant_id,
      stripe_event_id: payload.stripe_event_id,
      deal_id: payload.deal_id,
      client_name: payload.client_name.trim(),
      client_email: payload.client_email.trim().toLowerCase(),
      amount_cents: payload.amount_cents,
      currency: payload.currency.toLowerCase(),
      status: 'in_progress',
      assets_received: payload.assets_received ?? [],
    });

    // Pre-create all step rows as pending so partial progress is explicit in Postgres.
    const snapshot: Record<string, unknown> = { ...payload };
    for (let i = 0; i < PROVISIONING_ORDER.length; i += 1) {
      const stepName = PROVISIONING_ORDER[i];
      this.store.upsertStep({
        idempotency_key: buildIdempotencyKey(tenant.tenant_id, payload.deal_id, stepName),
        run_id: run.run_id,
        tenant_id: tenant.tenant_id,
        deal_id: payload.deal_id,
        step_name: stepName,
        step_order: i + 1,
        status: 'pending',
        attempts: 0,
        external_ref_id: null,
        last_http_status: null,
        last_error: null,
        payload_snapshot: snapshot,
      });
    }
    this.store.upsertStep({
      idempotency_key: buildIdempotencyKey(tenant.tenant_id, payload.deal_id, 'hubspot_kickoff_activate'),
      run_id: run.run_id,
      tenant_id: tenant.tenant_id,
      deal_id: payload.deal_id,
      step_name: 'hubspot_kickoff_activate',
      step_order: 5,
      status: 'pending',
      attempts: 0,
      external_ref_id: null,
      last_http_status: null,
      last_error: null,
      payload_snapshot: snapshot,
    });

    this.store.appendAudit({
      tenant_id: tenant.tenant_id,
      run_id: run.run_id,
      execution_id: executionId,
      step_name: null,
      event_type: 'run_started',
      http_status: 202,
      attempts: 1,
      actor_id: 'stripe_webhook',
      detail: { deal_id: payload.deal_id, stripe_event_id: payload.stripe_event_id },
    });

    return this.executePendingSteps(tenant, run, payload, executionId, 'system');
  }

  /**
   * Replays ONLY the failed step in a DLQ event. Finished steps are skipped via step_ledger.
   */
  async replayDlqEvent(
    tenantId: string,
    dlqId: string,
    actionToken: string,
    actorId: string
  ): Promise<HandleWebhookResponse> {
    const executionId = `replay_${crypto.randomBytes(6).toString('hex')}`;
    const tenant = this.store.getTenant(tenantId);
    if (!tenant) {
      return { http_status: 403, status: 'rejected', reason: 'unknown_or_inactive_tenant' };
    }
    if (!verifySignedActionToken(this.config.hitlActionSigningSecret, actionToken)) {
      return { http_status: 401, status: 'rejected', reason: 'invalid_action_token' };
    }

    const approval = this.store.findApprovalByTokenHash(tenantId, hashActionToken(actionToken));
    if (!approval || approval.approval_type !== 'dlq_replay' || approval.status !== 'pending') {
      return { http_status: 409, status: 'rejected', reason: 'token_already_used_or_missing' };
    }
    if (Date.parse(approval.expires_at) < this.nowSeconds() * 1000) {
      this.store.decideApproval(tenantId, approval.approval_id, 'expired', actorId, 'expired_before_replay');
      return { http_status: 410, status: 'rejected', reason: 'action_token_expired' };
    }

    const dlqEvent = this.store.getDlqEvent(tenantId, dlqId);
    if (!dlqEvent || dlqEvent.status !== 'open') {
      return { http_status: 404, status: 'rejected', reason: 'dlq_event_not_open' };
    }
    const run = this.store.getRunById(tenantId, dlqEvent.run_id);
    if (!run) {
      return { http_status: 404, status: 'rejected', reason: 'run_not_found' };
    }

    this.store.updateDlqEvent(tenantId, dlqId, {
      status: 'replayed',
      replay_count: dlqEvent.replay_count + 1,
    });
    this.store.decideApproval(tenantId, approval.approval_id, 'approved', actorId, `replay_${dlqId}`);

    this.store.appendAudit({
      tenant_id: tenantId,
      run_id: run.run_id,
      execution_id: executionId,
      step_name: dlqEvent.step_name,
      event_type: 'dlq_replay_triggered',
      http_status: null,
      attempts: dlqEvent.replay_count + 1,
      actor_id: actorId,
      detail: { dlq_id: dlqId },
    });

    const payload = dlqEvent.payload as unknown as SignedDealPayload;
    const result = await this.executePendingSteps(tenant, run, payload, executionId, actorId);

    if (result.status !== 'degraded_dlq') {
      this.store.updateDlqEvent(tenantId, dlqId, {
        status: 'resolved',
        resolved_by: actorId,
        resolved_at: new Date().toISOString(),
      });
    }
    return result;
  }

  /**
   * Human-in-the-loop (HITL) asset gate approval.
   * Only advances HubSpot deal to active_delivery once all required assets are confirmed.
   */
  async approveAssetGate(input: {
    tenant_id: string;
    run_id: string;
    action_token: string;
    approver_id: string;
    assets_confirmed: string[];
    note?: string;
  }): Promise<HandleWebhookResponse> {
    const executionId = `hitl_${crypto.randomBytes(6).toString('hex')}`;
    const tenant = this.store.getTenant(input.tenant_id);
    if (!tenant) {
      return { http_status: 403, status: 'rejected', reason: 'unknown_or_inactive_tenant' };
    }
    if (!verifySignedActionToken(this.config.hitlActionSigningSecret, input.action_token)) {
      return { http_status: 401, status: 'rejected', reason: 'invalid_action_token' };
    }

    const approval = this.store.findApprovalByTokenHash(input.tenant_id, hashActionToken(input.action_token));
    if (!approval || approval.approval_type !== 'assets_received' || approval.status !== 'pending' || approval.run_id !== input.run_id) {
      return { http_status: 409, status: 'rejected', reason: 'approval_not_pending' };
    }
    if (Date.parse(approval.expires_at) < this.nowSeconds() * 1000) {
      this.store.decideApproval(input.tenant_id, approval.approval_id, 'expired', input.approver_id, 'expired');
      return { http_status: 410, status: 'rejected', reason: 'action_token_expired' };
    }

    const run = this.store.getRunById(input.tenant_id, input.run_id);
    if (!run) {
      return { http_status: 404, status: 'rejected', reason: 'run_not_found' };
    }

    const mergedAssets = [...new Set([...run.assets_received, ...input.assets_confirmed])];
    const missingAssets = tenant.required_assets.filter((req) => !mergedAssets.includes(req));
    if (missingAssets.length > 0) {
      this.store.updateRun(input.tenant_id, run.run_id, { assets_received: mergedAssets });
      this.store.appendAudit({
        tenant_id: input.tenant_id,
        run_id: run.run_id,
        execution_id: executionId,
        step_name: 'slack_asset_gate_open',
        event_type: 'asset_gate_incomplete',
        http_status: 422,
        attempts: 1,
        actor_id: input.approver_id,
        detail: { missing_assets: missingAssets },
      });
      return {
        http_status: 422,
        status: 'awaiting_assets',
        run_id: run.run_id,
        reason: `missing_required_assets:${missingAssets.join(',')}`,
      };
    }

    this.store.updateRun(input.tenant_id, run.run_id, { assets_received: mergedAssets });
    this.store.decideApproval(input.tenant_id, approval.approval_id, 'approved', input.approver_id, input.note);

    const stepKey = buildIdempotencyKey(tenant.tenant_id, run.deal_id, 'hubspot_kickoff_activate');
    const step = this.store.getStep(tenant.tenant_id, stepKey);
    const airtableStep = this.store.getStep(tenant.tenant_id, buildIdempotencyKey(tenant.tenant_id, run.deal_id, 'airtable_portal_upsert'));
    const payload = (step?.payload_snapshot ?? {}) as unknown as SignedDealPayload;

    const result = await this.runWithRetry(
      tenant.max_retries,
      () =>
        this.providers.syncHubSpotDealStage({
          tenant,
          deal_id: run.deal_id,
          contact_id: payload.contact_id,
          company_id: payload.company_id,
          stage_id: tenant.hubspot_stage_active,
          portal_record_id: airtableStep?.external_ref_id ?? '',
          idempotency_key: stepKey,
        })
    );

    if (!result.res.ok) {
      this.store.upsertStep({
        ...step!,
        status: 'failed',
        attempts: (step?.attempts ?? 0) + result.attempts,
        last_http_status: result.res.http_status,
        last_error: result.res.error ?? 'hubspot_kickoff_failed',
      });
      const dlqEvent = this.store.createDlqEvent({
        run_id: run.run_id,
        tenant_id: tenant.tenant_id,
        idempotency_key: stepKey,
        step_name: 'hubspot_kickoff_activate',
        http_status: result.res.http_status,
        error_reason: result.res.error ?? 'hubspot_kickoff_failed',
        retry_after_seconds: result.res.retry_after_seconds ?? null,
        payload: payload as unknown as Record<string, unknown>,
      });
      this.store.updateRun(tenant.tenant_id, run.run_id, { status: 'degraded_dlq' });
      return { http_status: 202, status: 'degraded_dlq', run_id: run.run_id, dlq_event: dlqEvent };
    }

    this.store.upsertStep({
      ...step!,
      status: 'done',
      attempts: (step?.attempts ?? 0) + result.attempts,
      external_ref_id: result.res.external_ref_id ?? run.deal_id,
      last_http_status: result.res.http_status,
      last_error: null,
    });
    const gateStepKey = buildIdempotencyKey(tenant.tenant_id, run.deal_id, 'slack_asset_gate_open');
    const gateStep = this.store.getStep(tenant.tenant_id, gateStepKey);
    if (gateStep) {
      this.store.upsertStep({ ...gateStep, status: 'done' });
    }
    this.store.updateRun(tenant.tenant_id, run.run_id, { status: 'completed' });

    this.store.appendAudit({
      tenant_id: tenant.tenant_id,
      run_id: run.run_id,
      execution_id: executionId,
      step_name: 'hubspot_kickoff_activate',
      event_type: 'run_completed',
      http_status: result.res.http_status,
      attempts: result.attempts,
      actor_id: input.approver_id,
      detail: { stage_id: tenant.hubspot_stage_active, assets_confirmed: mergedAssets },
    });

    return { http_status: 200, status: 'completed', run_id: run.run_id, steps_executed: ['hubspot_kickoff_activate'] };
  }

  private async executePendingSteps(
    tenant: TenantConfig,
    run: OnboardingRun,
    payload: SignedDealPayload,
    executionId: string,
    actorId: string
  ): Promise<HandleWebhookResponse> {
    const stepsExecuted: StepName[] = [];
    const stepsSkipped: StepName[] = [];
    let assetActionToken: string | undefined;

    for (const stepName of PROVISIONING_ORDER) {
      const idempotencyKey = buildIdempotencyKey(tenant.tenant_id, run.deal_id, stepName);
      const step = this.store.getStep(tenant.tenant_id, idempotencyKey)!;

      // Never re-execute finished steps during replay.
      if (step.status === 'done' || step.status === 'waiting_hitl') {
        stepsSkipped.push(stepName);
        continue;
      }

      const slackRef = this.store.getStep(
        tenant.tenant_id,
        buildIdempotencyKey(tenant.tenant_id, run.deal_id, 'slack_channel_create')
      )?.external_ref_id;
      const airtableRef = this.store.getStep(
        tenant.tenant_id,
        buildIdempotencyKey(tenant.tenant_id, run.deal_id, 'airtable_portal_upsert')
      )?.external_ref_id;

      let callResult: { res: ProviderCallResult; attempts: number };

      if (stepName === 'slack_channel_create') {
        callResult = await this.runWithRetry(tenant.max_retries, () =>
          this.providers.createOrFindSlackChannel({
            tenant,
            deal_id: run.deal_id,
            client_name: run.client_name,
            idempotency_key: idempotencyKey,
          })
        );
      } else if (stepName === 'airtable_portal_upsert') {
        callResult = await this.runWithRetry(tenant.max_retries, () =>
          this.providers.upsertAirtablePortal({
            tenant,
            deal_id: run.deal_id,
            client_name: run.client_name,
            client_email: run.client_email,
            amount_cents: run.amount_cents,
            currency: run.currency,
            slack_channel_id: slackRef ?? '',
            idempotency_key: idempotencyKey,
          })
        );
      } else if (stepName === 'hubspot_deal_stage_sync') {
        callResult = await this.runWithRetry(tenant.max_retries, () =>
          this.providers.syncHubSpotDealStage({
            tenant,
            deal_id: run.deal_id,
            contact_id: payload.contact_id,
            company_id: payload.company_id,
            stage_id: tenant.hubspot_stage_ready,
            portal_record_id: airtableRef ?? '',
            idempotency_key: idempotencyKey,
          })
        );
      } else {
        const token = createSignedActionToken(this.config.hitlActionSigningSecret, {
          tenant_id: tenant.tenant_id,
          run_id: run.run_id,
          purpose: 'assets_received',
        });
        assetActionToken = token.rawToken;
        this.store.createApproval({
          run_id: run.run_id,
          tenant_id: tenant.tenant_id,
          approval_type: 'assets_received',
          action_token_hash: token.tokenHash,
          ttl_seconds: 7 * 24 * 3600,
        });
        callResult = await this.runWithRetry(tenant.max_retries, () =>
          this.providers.postSlackActionCard({
            tenant,
            channel_id: tenant.slack_channel_ops,
            card_type: 'asset_gate',
            title: `Asset Check Required: ${run.client_name}`,
            summary: `Deal \`${run.deal_id}\` is provisioned. Confirm required assets (${tenant.required_assets.join(', ')}) before activating kickoff.`,
            action_token: token.rawToken,
            metadata: { run_id: run.run_id, deal_id: run.deal_id },
          })
        );
      }

      stepsExecuted.push(stepName);

      if (!callResult.res.ok) {
        this.store.upsertStep({
          ...step,
          status: 'failed',
          attempts: step.attempts + callResult.attempts,
          last_http_status: callResult.res.http_status,
          last_error: callResult.res.error ?? 'provider_failure',
        });
        const dlqEvent = this.store.createDlqEvent({
          run_id: run.run_id,
          tenant_id: tenant.tenant_id,
          idempotency_key: idempotencyKey,
          step_name: stepName,
          http_status: callResult.res.http_status,
          error_reason: callResult.res.error ?? 'provider_failure',
          retry_after_seconds: callResult.res.retry_after_seconds ?? null,
          payload: payload as unknown as Record<string, unknown>,
        });
        this.store.updateRun(tenant.tenant_id, run.run_id, { status: 'degraded_dlq' });

        const replayToken = createSignedActionToken(this.config.hitlActionSigningSecret, {
          tenant_id: tenant.tenant_id,
          run_id: run.run_id,
          purpose: 'dlq_replay',
        });
        this.store.createApproval({
          run_id: run.run_id,
          tenant_id: tenant.tenant_id,
          approval_type: 'dlq_replay',
          action_token_hash: replayToken.tokenHash,
          ttl_seconds: 24 * 3600,
        });
        await this.providers.postSlackActionCard({
          tenant,
          channel_id: tenant.slack_channel_ops,
          card_type: 'dlq_alert',
          title: `Onboarding Paused in DLQ: ${run.client_name}`,
          summary: `Step \`${stepName}\` failed (HTTP ${callResult.res.http_status}: ${callResult.res.error}). Earlier completed steps are locked and will NOT duplicate on replay.`,
          action_token: replayToken.rawToken,
          metadata: { dlq_id: dlqEvent.dlq_id, run_id: run.run_id, step_name: stepName },
        });

        this.store.appendAudit({
          tenant_id: tenant.tenant_id,
          run_id: run.run_id,
          execution_id: executionId,
          step_name: stepName,
          event_type: 'step_moved_to_dlq',
          http_status: callResult.res.http_status,
          attempts: callResult.attempts,
          actor_id: actorId,
          detail: {
            dlq_id: dlqEvent.dlq_id,
            error: callResult.res.error,
            retry_after_seconds: callResult.res.retry_after_seconds ?? null,
          },
        });

        return {
          http_status: 202,
          status: 'degraded_dlq',
          run_id: run.run_id,
          dlq_event: dlqEvent,
          dlq_action_token: replayToken.rawToken,
          steps_executed: stepsExecuted,
          steps_skipped: stepsSkipped,
        };
      }

      this.store.upsertStep({
        ...step,
        status: stepName === 'slack_asset_gate_open' ? 'waiting_hitl' : 'done',
        attempts: step.attempts + callResult.attempts,
        external_ref_id: callResult.res.external_ref_id ?? null,
        last_http_status: callResult.res.http_status,
        last_error: null,
      });

      this.store.appendAudit({
        tenant_id: tenant.tenant_id,
        run_id: run.run_id,
        execution_id: executionId,
        step_name: stepName,
        event_type: stepName === 'slack_asset_gate_open' ? 'hitl_asset_gate_opened' : 'step_completed',
        http_status: callResult.res.http_status,
        attempts: callResult.attempts,
        actor_id: actorId,
        detail: {
          external_ref_id: callResult.res.external_ref_id ?? null,
          deduplicated: Boolean(callResult.res.deduplicated),
          pages_fetched: callResult.res.pages_fetched ?? null,
        },
      });
    }

    this.store.updateRun(tenant.tenant_id, run.run_id, { status: 'awaiting_assets' });
    return {
      http_status: 200,
      status: 'awaiting_assets',
      run_id: run.run_id,
      asset_action_token: assetActionToken,
      steps_executed: stepsExecuted,
      steps_skipped: stepsSkipped,
    };
  }

  private async runWithRetry(
    maxRetries: number,
    fn: () => Promise<ProviderCallResult>
  ): Promise<{ res: ProviderCallResult; attempts: number }> {
    let attempts = 0;
    let lastRes: ProviderCallResult = { ok: false, http_status: 500, error: 'not_executed' };

    while (attempts < maxRetries) {
      attempts += 1;
      lastRes = await fn();
      if (lastRes.ok || !isRetryableStatus(lastRes.http_status) || attempts >= maxRetries) {
        return { res: lastRes, attempts };
      }
      const waitMs = lastRes.retry_after_seconds
        ? lastRes.retry_after_seconds * 1000
        : this.baseBackoffMs * 2 ** (attempts - 1);
      await this.sleepFn(waitMs);
    }

    return { res: lastRes, attempts };
  }

  private validatePayload(payload: SignedDealPayload): string | null {
    if (!payload.tenant_id || typeof payload.tenant_id !== 'string') return 'missing_tenant_id';
    if (!payload.stripe_event_id || typeof payload.stripe_event_id !== 'string') return 'missing_stripe_event_id';
    if (!payload.deal_id || typeof payload.deal_id !== 'string') return 'missing_deal_id';
    if (!payload.contact_id || !payload.company_id) return 'missing_crm_association_ids';
    if (!payload.client_name || payload.client_name.trim().length < 2) return 'missing_client_name';
    if (!payload.client_email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(payload.client_email)) return 'invalid_client_email';
    if (!Number.isInteger(payload.amount_cents) || payload.amount_cents < 0) return 'invalid_amount_cents';
    if (!payload.currency || payload.currency.length !== 3) return 'invalid_currency';
    return null;
  }
}
