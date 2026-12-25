import type { OnboardingProviders, ProviderCallResult, TenantConfig } from './types.ts';

function parseRetryAfterSeconds(headerValue: string | null): number | undefined {
  if (!headerValue) return undefined;
  const parsed = Number(headerValue);
  if (Number.isFinite(parsed) && parsed >= 0) {
    return Math.ceil(parsed);
  }
  const dateMs = Date.parse(headerValue);
  if (!Number.isNaN(dateMs)) {
    return Math.max(0, Math.ceil((dateMs - Date.now()) / 1000));
  }
  return undefined;
}

export function slugifyChannelName(clientName: string, dealId: string): string {
  const cleanClient = clientName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  const cleanDeal = dealId.toLowerCase().replace(/[^a-z0-9]+/g, '').slice(-8);
  return `client-${cleanClient || 'account'}-${cleanDeal}`;
}

export interface HttpAdapterConfig {
  getHubSpotToken(tenantId: string): string;
  getAirtableToken(tenantId: string): string;
  getSlackToken(tenantId: string): string;
  fetchImpl?: typeof fetch;
  hubspotBaseUrl?: string;
  airtableBaseUrl?: string;
  slackBaseUrl?: string;
}

/**
 * Production HTTP adapters using native Node 22 fetch.
 * Implements real HubSpot v3/v4 associations, Airtable cursor pagination + upsert,
 * Slack conversations.list cursor pagination, and Retry-After extraction.
 */
export function createHttpOnboardingProviders(cfg: HttpAdapterConfig): OnboardingProviders {
  const fetchFn = cfg.fetchImpl ?? fetch;
  const hubspotBase = cfg.hubspotBaseUrl ?? 'https://api.hubapi.com';
  const airtableBase = cfg.airtableBaseUrl ?? 'https://api.airtable.com';
  const slackBase = cfg.slackBaseUrl ?? 'https://slack.com/api';

  async function findSlackChannelByName(token: string, targetName: string): Promise<{ id?: string; pages: number; error?: string; status: number }> {
    let cursor = '';
    let pages = 0;
    do {
      pages += 1;
      const url = new URL(`${slackBase}/conversations.list`);
      url.searchParams.set('types', 'public_channel,private_channel');
      url.searchParams.set('limit', '200');
      if (cursor) url.searchParams.set('cursor', cursor);

      const res = await fetchFn(url, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) {
        return { pages, status: res.status, error: `Slack list HTTP ${res.status}` };
      }
      const data = (await res.json()) as {
        ok: boolean;
        channels?: Array<{ id: string; name: string }>;
        response_metadata?: { next_cursor?: string };
        error?: string;
      };
      if (!data.ok) {
        return { pages, status: 502, error: data.error ?? 'slack_list_failed' };
      }
      const match = data.channels?.find((c) => c.name === targetName);
      if (match) return { id: match.id, pages, status: 200 };
      cursor = data.response_metadata?.next_cursor ?? '';
    } while (cursor && pages < 20);

    return { pages, status: 200 };
  }

  return {
    async createOrFindSlackChannel({ tenant, deal_id, client_name }): Promise<ProviderCallResult> {
      const token = cfg.getSlackToken(tenant.tenant_id);
      const channelName = slugifyChannelName(client_name, deal_id);

      const lookup = await findSlackChannelByName(token, channelName);
      if (lookup.error) {
        return { ok: false, http_status: lookup.status, error: lookup.error, pages_fetched: lookup.pages };
      }
      if (lookup.id) {
        return { ok: true, http_status: 200, external_ref_id: lookup.id, deduplicated: true, pages_fetched: lookup.pages };
      }

      const createRes = await fetchFn(`${slackBase}/conversations.create`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ name: channelName, is_private: true }),
      });

      if (!createRes.ok) {
        return {
          ok: false,
          http_status: createRes.status,
          error: `Slack create HTTP ${createRes.status}`,
          retry_after_seconds: parseRetryAfterSeconds(createRes.headers.get('retry-after')),
        };
      }
      const created = (await createRes.json()) as { ok: boolean; channel?: { id: string }; error?: string };
      if (!created.ok || !created.channel?.id) {
        return { ok: false, http_status: 409, error: created.error ?? 'slack_create_failed' };
      }
      return { ok: true, http_status: 201, external_ref_id: created.channel.id, pages_fetched: lookup.pages };
    },

    async upsertAirtablePortal({ tenant, deal_id, client_name, client_email, amount_cents, currency, slack_channel_id }): Promise<ProviderCallResult> {
      const token = cfg.getAirtableToken(tenant.tenant_id);
      const encodedTable = encodeURIComponent(tenant.airtable_table_name);
      let offset = '';
      let pages = 0;
      let existingRecordId: string | undefined;

      do {
        pages += 1;
        const url = new URL(`${airtableBase}/v0/${tenant.airtable_base_id}/${encodedTable}`);
        url.searchParams.set('pageSize', '100');
        if (offset) url.searchParams.set('offset', offset);

        const listRes = await fetchFn(url, {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (!listRes.ok) {
          return {
            ok: false,
            http_status: listRes.status,
            error: `Airtable list HTTP ${listRes.status}`,
            retry_after_seconds: parseRetryAfterSeconds(listRes.headers.get('retry-after')),
            pages_fetched: pages,
          };
        }
        const data = (await listRes.json()) as {
          records?: Array<{ id: string; fields?: { deal_id?: string } }>;
          offset?: string;
        };
        const found = data.records?.find((r) => r.fields?.deal_id === deal_id);
        if (found) {
          existingRecordId = found.id;
          break;
        }
        offset = data.offset ?? '';
      } while (offset && pages < 50);

      const fields = {
        deal_id,
        tenant_id: tenant.tenant_id,
        client_name,
        client_email,
        amount_cents,
        currency,
        slack_channel_id,
      };

      const targetUrl = existingRecordId
        ? `${airtableBase}/v0/${tenant.airtable_base_id}/${encodedTable}/${existingRecordId}`
        : `${airtableBase}/v0/${tenant.airtable_base_id}/${encodedTable}`;
      const method = existingRecordId ? 'PATCH' : 'POST';

      const writeRes = await fetchFn(targetUrl, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ fields }),
      });

      if (!writeRes.ok) {
        return {
          ok: false,
          http_status: writeRes.status,
          error: `Airtable write HTTP ${writeRes.status}`,
          retry_after_seconds: parseRetryAfterSeconds(writeRes.headers.get('retry-after')),
          pages_fetched: pages,
        };
      }
      const written = (await writeRes.json()) as { id: string };
      return {
        ok: true,
        http_status: existingRecordId ? 200 : 201,
        external_ref_id: written.id,
        deduplicated: Boolean(existingRecordId),
        pages_fetched: pages,
      };
    },

    async syncHubSpotDealStage({ tenant, deal_id, contact_id, company_id, stage_id, portal_record_id, idempotency_key }): Promise<ProviderCallResult> {
      const token = cfg.getHubSpotToken(tenant.tenant_id);
      const headers = {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'X-Idempotency-Key': idempotency_key,
      };

      const patchRes = await fetchFn(`${hubspotBase}/crm/v3/objects/deals/${deal_id}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({
          properties: {
            pipeline: tenant.hubspot_pipeline_id,
            dealstage: stage_id,
            onboarding_portal_ref: portal_record_id,
          },
        }),
      });
      if (!patchRes.ok) {
        return {
          ok: false,
          http_status: patchRes.status,
          error: `HubSpot deal PATCH HTTP ${patchRes.status}`,
          retry_after_seconds: parseRetryAfterSeconds(patchRes.headers.get('retry-after')),
        };
      }

      // HubSpot v4 associations ensure the deal stays linked to both Contact and Company.
      for (const [objectType, objectId] of [
        ['contacts', contact_id],
        ['companies', company_id],
      ] as const) {
        const assocRes = await fetchFn(
          `${hubspotBase}/crm/v4/objects/deals/${deal_id}/associations/default/${objectType}/${objectId}`,
          { method: 'PUT', headers }
        );
        if (!assocRes.ok) {
          return {
            ok: false,
            http_status: assocRes.status,
            error: `HubSpot v4 association (${objectType}) HTTP ${assocRes.status}`,
            retry_after_seconds: parseRetryAfterSeconds(assocRes.headers.get('retry-after')),
          };
        }
      }

      return { ok: true, http_status: 200, external_ref_id: deal_id };
    },

    async postSlackActionCard({ tenant, channel_id, card_type, title, summary, action_token, metadata }): Promise<ProviderCallResult> {
      const token = cfg.getSlackToken(tenant.tenant_id);
      const buttonText = card_type === 'dlq_alert' ? 'Replay Failed Step' : 'Mark Assets Received';
      const actionId = card_type === 'dlq_alert' ? 'control_plane_dlq_replay' : 'control_plane_assets_approved';

      const res = await fetchFn(`${slackBase}/chat.postMessage`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          channel: channel_id,
          text: `${title}: ${summary}`,
          blocks: [
            { type: 'header', text: { type: 'plain_text', text: title } },
            { type: 'section', text: { type: 'mrkdwn', text: summary } },
            {
              type: 'actions',
              elements: [
                {
                  type: 'button',
                  text: { type: 'plain_text', text: buttonText },
                  style: card_type === 'dlq_alert' ? 'danger' : 'primary',
                  action_id: actionId,
                  value: JSON.stringify({ token: action_token, tenant_id: tenant.tenant_id, ...metadata }),
                },
              ],
            },
          ],
        }),
      });
      if (!res.ok) {
        return {
          ok: false,
          http_status: res.status,
          error: `Slack postMessage HTTP ${res.status}`,
          retry_after_seconds: parseRetryAfterSeconds(res.headers.get('retry-after')),
        };
      }
      const data = (await res.json()) as { ok: boolean; ts?: string; error?: string };
      if (!data.ok || !data.ts) {
        return { ok: false, http_status: 502, error: data.error ?? 'slack_post_failed' };
      }
      return { ok: true, http_status: 200, external_ref_id: data.ts };
    },
  };
}

export interface FaultRule {
  failCount: number;
  http_status: number;
  error: string;
  retry_after_seconds?: number;
}

/**
 * Deterministic in-memory sandbox simulating HubSpot, Airtable, and Slack.
 * Tracks created resources per tenant so tests and the CLI demo can prove zero duplicates.
 */
export class InMemorySandboxProviders implements OnboardingProviders {
  readonly slackChannels = new Map<string, string>(); // key: tenant:channelName -> channelId
  readonly airtablePortals = new Map<string, { recordId: string; payload: Record<string, unknown> }>(); // key: tenant:dealId
  readonly hubspotDeals = new Map<string, { stage_id: string; contact_id: string; company_id: string; portal_record_id: string }>();
  readonly slackCards: Array<{ tenant_id: string; channel_id: string; card_type: 'asset_gate' | 'dlq_alert'; title: string; action_token: string; metadata: Record<string, unknown> }> = [];
  readonly callCounts = {
    slack_channel_create: 0,
    airtable_portal_upsert: 0,
    hubspot_deal_stage_sync: 0,
    slack_action_card: 0,
  };

  private readonly faults = new Map<string, FaultRule>();

  injectFault(step: 'slack_channel_create' | 'airtable_portal_upsert' | 'hubspot_deal_stage_sync', rule: FaultRule): void {
    this.faults.set(step, { ...rule });
  }

  clearFault(step: 'slack_channel_create' | 'airtable_portal_upsert' | 'hubspot_deal_stage_sync'): void {
    this.faults.delete(step);
  }

  private consumeFault(step: string): ProviderCallResult | null {
    const rule = this.faults.get(step);
    if (!rule || rule.failCount <= 0) return null;
    rule.failCount -= 1;
    return {
      ok: false,
      http_status: rule.http_status,
      error: rule.error,
      retry_after_seconds: rule.retry_after_seconds,
    };
  }

  async createOrFindSlackChannel({ tenant, deal_id, client_name }: { tenant: TenantConfig; deal_id: string; client_name: string }): Promise<ProviderCallResult> {
    this.callCounts.slack_channel_create += 1;
    const fault = this.consumeFault('slack_channel_create');
    if (fault) return fault;

    const name = slugifyChannelName(client_name, deal_id);
    const key = `${tenant.tenant_id}:${name}`;
    const existing = this.slackChannels.get(key);
    if (existing) {
      return { ok: true, http_status: 200, external_ref_id: existing, deduplicated: true, pages_fetched: 2 };
    }
    const id = `C${tenant.tenant_id.slice(-3).toUpperCase()}${deal_id.slice(-5).toUpperCase()}`;
    this.slackChannels.set(key, id);
    return { ok: true, http_status: 201, external_ref_id: id, deduplicated: false, pages_fetched: 2 };
  }

  async upsertAirtablePortal(input: {
    tenant: TenantConfig;
    deal_id: string;
    client_name: string;
    client_email: string;
    amount_cents: number;
    currency: string;
    slack_channel_id: string;
  }): Promise<ProviderCallResult> {
    this.callCounts.airtable_portal_upsert += 1;
    const fault = this.consumeFault('airtable_portal_upsert');
    if (fault) return fault;

    const key = `${input.tenant.tenant_id}:${input.deal_id}`;
    const existing = this.airtablePortals.get(key);
    const recordId = existing?.recordId ?? `rec_${input.tenant.tenant_id.slice(-4)}_${input.deal_id}`;
    this.airtablePortals.set(key, {
      recordId,
      payload: {
        deal_id: input.deal_id,
        client_name: input.client_name,
        client_email: input.client_email,
        amount_cents: input.amount_cents,
        currency: input.currency,
        slack_channel_id: input.slack_channel_id,
      },
    });
    return {
      ok: true,
      http_status: existing ? 200 : 201,
      external_ref_id: recordId,
      deduplicated: Boolean(existing),
      pages_fetched: 3,
    };
  }

  async syncHubSpotDealStage(input: {
    tenant: TenantConfig;
    deal_id: string;
    contact_id: string;
    company_id: string;
    stage_id: string;
    portal_record_id: string;
  }): Promise<ProviderCallResult> {
    this.callCounts.hubspot_deal_stage_sync += 1;
    const fault = this.consumeFault('hubspot_deal_stage_sync');
    if (fault) return fault;

    const key = `${input.tenant.tenant_id}:${input.deal_id}`;
    const existed = this.hubspotDeals.has(key);
    this.hubspotDeals.set(key, {
      stage_id: input.stage_id,
      contact_id: input.contact_id,
      company_id: input.company_id,
      portal_record_id: input.portal_record_id,
    });
    return { ok: true, http_status: 200, external_ref_id: input.deal_id, deduplicated: existed };
  }

  async postSlackActionCard(input: {
    tenant: TenantConfig;
    channel_id: string;
    card_type: 'asset_gate' | 'dlq_alert';
    title: string;
    summary: string;
    action_token: string;
    metadata: Record<string, unknown>;
  }): Promise<ProviderCallResult> {
    this.callCounts.slack_action_card += 1;
    this.slackCards.push({
      tenant_id: input.tenant.tenant_id,
      channel_id: input.channel_id,
      card_type: input.card_type,
      title: input.title,
      action_token: input.action_token,
      metadata: input.metadata,
    });
    return { ok: true, http_status: 200, external_ref_id: `ts_${this.slackCards.length}` };
  }
}
