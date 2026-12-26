// api/cashfree-webhook.js
export const config = {
  api: { bodyParser: false }, // raw body chahiye, Vercel ka auto-parse band karo
};

import crypto from 'crypto';
import { notifyDiscord } from './discord-notify.js';

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const isTestMode   = String(process.env.PRODUCTION_MODE || '').trim().toLowerCase() !== 'true';

function getRawBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', chunk => (data += chunk));
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function verifySignature(rawBody, timestamp, signature, secret) {
  const expected = crypto
    .createHmac('sha256', secret)
    .update(timestamp + rawBody)
    .digest('base64');
  return expected === signature;
}

async function getDonation(order_id) {
  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/donations?order_id=eq.${encodeURIComponent(order_id)}&select=*&limit=1`,
    { headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}` } }
  );
  const rows = await res.json();
  return Array.isArray(rows) ? rows[0] || null : null;
}

async function updateDonation(order_id, fields) {
  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/donations?order_id=eq.${encodeURIComponent(order_id)}`,
    {
      method: 'PATCH',
      headers: {
        'Content-Type':  'application/json',
        apikey:          SUPABASE_KEY,
        Authorization:   `Bearer ${SUPABASE_KEY}`,
        Prefer:          'return=minimal',
      },
      body: JSON.stringify(fields),
    }
  );
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    console.error('[cashfree-webhook] Supabase update failed:', res.status, errText);
  }
}

const SE_PROVIDER_LABELS = { cashfree: 'Cashfree' };

function cleanMessageForSE(raw) {
  if (!raw) return '';
  return raw
    .replace(/^\[[^\]]+\]\s*/, '')
    .replace(/\|MEDIA:.+$/i, '')
    .trim();
}

async function fireStreamElements({ name, email, amount, currency, message, orderId }) {
  if (!process.env.SE_CHANNEL_ID || !process.env.SE_JWT_TOKEN) {
    return {
      ok: false,
      data: { error: 'SE_CHANNEL_ID or SE_JWT_TOKEN missing in environment variables' },
    };
  }

  const res = await fetch(
    `https://api.streamelements.com/kappa/v2/tips/${process.env.SE_CHANNEL_ID}`,
    {
      method: 'POST',
      headers: {
        'Content-Type':  'application/json',
        Authorization:   `Bearer ${process.env.SE_JWT_TOKEN}`,
      },
      body: JSON.stringify({
        user: {
          username: name || 'Anonymous',
          userId:   `cashfree-${orderId}`,
          email:    email || 'donor@example.com',
        },
        provider: SE_PROVIDER_LABELS.cashfree,
        message:  cleanMessageForSE(message) || 'Thanks for the tip!',
        amount:   Number(amount),
        currency: currency || 'INR',
        imported: true,
      }),
    }
  );

  const rawText = await res.text();
  let data;
  try {
    data = JSON.parse(rawText);
  } catch {
    data = { raw: rawText };
  }

  if (!res.ok) {
    console.error(`[cashfree-webhook] SE API error (${res.status}):`, rawText);
  }

  return { ok: res.ok, status: res.status, data };
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).end();

  const rawBody   = await getRawBody(req);
  const timestamp = req.headers['x-webhook-timestamp'];
  const signature = req.headers['x-webhook-signature'];

  const secret = isTestMode
    ? (process.env.CASHFREE_SANDBOX_SECRET_KEY || process.env.CASHFREE_SECRET_KEY)
    : process.env.CASHFREE_SECRET_KEY;

  if (!secret || !timestamp || !signature || !verifySignature(rawBody, timestamp, signature, secret)) {
    console.error(`[cashfree-webhook] signature verification failed (mode=${isTestMode ? 'sandbox' : 'production'})`);
    return res.status(401).json({ error: 'Invalid signature' });
  }

  let payload;
  try {
    payload = JSON.parse(rawBody);
  } catch (err) {
    console.error('[cashfree-webhook] invalid JSON:', err.message);
    return res.status(400).json({ error: 'Invalid JSON' });
  }

  if (payload.type !== 'PAYMENT_SUCCESS_WEBHOOK') {
    return res.status(200).json({ ok: true, ignored: payload.type });
  }

  const order    = payload.data?.order;
  const orderId  = order?.order_id;
  const customer = payload.data?.customer_details || {};

  if (!orderId) {
    return res.status(200).json({ ok: true, note: 'missing order_id' });
  }

  try {
    const donation = await getDonation(orderId);
    if (!donation) {
      console.error('[cashfree-webhook] no matching donation row for', orderId);
      return res.status(200).json({ ok: true, note: 'order not found, ignoring' });
    }

    // Idempotency — only skip if already paid AND SE alert already fired
    if (donation.status === 'paid' && donation.se_fired) {
      return res.status(200).json({ ok: true, note: 'already paid and SE fired' });
    }

    const result = {
      amount:   order.order_amount,
      currency: order.order_currency || 'INR',
      name:     customer.customer_name  || donation.customer_name,
      email:    customer.customer_email || donation.customer_email,
      message:  order.order_tags?.message || donation.message,
    };

    const se = await fireStreamElements({ ...result, orderId }).catch(err => ({ ok: false, data: { error: err.message } }));

    await updateDonation(orderId, {
      status:         'paid',
      amount:         result.amount,
      currency:       result.currency,
      customer_name:  result.name,
      customer_email: result.email,
      se_fired:       se.ok,
      se_response:    se.data,
    });

    // Await Discord notification so Vercel doesn't cut it off early
    await notifyDiscord({
      name:     result.name,
      amount:   result.amount,
      currency: result.currency,
      message:  result.message,
    }).catch(err => console.error('[cashfree-webhook] discord notify failed', err));

    console.log(`[cashfree-webhook] ${orderId} PAID — SE fired: ${se.ok}`);
    return res.status(200).json({ ok: true, se_fired: se.ok });

  } catch (err) {
    console.error('[cashfree-webhook] error', err);
    return res.status(200).json({ ok: false, error: err.message });
  }
}
