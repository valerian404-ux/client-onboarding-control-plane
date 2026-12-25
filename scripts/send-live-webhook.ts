import { signStripePayload } from '../src/security.ts';

const webhookUrl =
  process.env.WEBHOOK_URL ??
  'https://your-n8n-instance.example/webhook-test/onboarding-signed-deal';
const secret = process.env.STRIPE_WEBHOOK_SECRET ?? 'replace_with_test_webhook_secret';
const dealId = process.env.DEAL_ID ?? 'deal_44019';

const payload = JSON.stringify({
  stripe_event_id: `evt_live_${Date.now()}`,
  tenant_id: 'tenant_northstar',
  deal_id: dealId,
  contact_id: '1',
  company_id: '1',
  client_name: 'Harbor Logistics',
  client_email: 'ops@harborlogistics.example',
  amount_cents: 450000,
  currency: 'usd',
});

const signature = signStripePayload(payload, secret);

console.log(`Sending signed webhook to ${webhookUrl} ...`);
const res = await fetch(webhookUrl, {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'Stripe-Signature': signature,
  },
  body: payload,
});

const bodyText = await res.text();
console.log(`HTTP ${res.status}`);
console.log(bodyText);
