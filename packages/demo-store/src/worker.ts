// Fernway: a fictional, clearly fake store that exists so a public https test store can take a card
// payment through the Checkout.com sandbox. Order state lives in a cookie; the Worker has no storage.
import { z } from 'zod';

const ITEM = {
  id: 'rain-jacket-m',
  name: 'Packable rain jacket, M',
  priceCents: 3150,
  shippingCents: 500
};
const TOTAL_CENTS = ITEM.priceCents + ITEM.shippingCents;

const EnvSchema = z.object({
  CKO_SECRET_KEY: z.string().min(1),
  CKO_PUBLIC_KEY: z.string().min(1),
  CKO_PROCESSING_CHANNEL_ID: z.string().min(1),
  CKO_API_URL: z.url()
});

// The cookie is untrusted input (anyone can edit it), so it only carries the order id and contact
// details; the amount always comes from ITEM above.
const OrderSchema = z.object({
  orderId: z.string().regex(/^FW-\d{6}$/),
  contact: z.object({ name: z.string(), email: z.string(), address: z.string() }).optional()
});
type Order = z.infer<typeof OrderSchema>;

const PayBodySchema = z.object({ token: z.string().startsWith('tok_') });

// Declines come back as 201 with approved: false; invalid requests as 422 with error_codes.
const PaymentSchema = z.object({
  approved: z.boolean().optional(),
  response_summary: z.string().optional(),
  error_codes: z.array(z.string()).optional()
});

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;
const apiBase = (url: string) => url.replace(/\/+$/, '');

const html = (body: string) =>
  new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Fernway (test store)</title>
<style>
body{font:15px/1.5 Georgia,serif;margin:0;background:#f4efe6;color:#2b2118}
header{background:#3d2b1c;color:#f4efe6;padding:14px 24px;font-size:20px;letter-spacing:.04em}
main{max-width:560px;margin:24px auto;padding:0 16px;display:grid;gap:16px}
section{background:#fff;border:1px solid #d9cdb8;border-radius:6px;padding:18px}
label{display:block;font-size:13px;margin:10px 0 4px}
input{width:100%;box-sizing:border-box;padding:9px;border:1px solid #bfae92;border-radius:4px;font:inherit}
.row{display:flex;gap:10px}.row>div{flex:1}
button{margin-top:14px;padding:11px 18px;background:#8a5a2b;color:#fff;border:0;border-radius:4px;font:inherit;cursor:pointer}
</style></head><body><header>FERNWAY (TEST STORE)</header><main>${body}</main></body></html>`,
    { headers: { 'content-type': 'text/html; charset=utf-8' } }
  );

const redirect = (to: string, headers: HeadersInit = {}) =>
  new Response(null, { status: 303, headers: { location: to, ...headers } });

const json = (body: unknown, status = 200) => Response.json(body, { status });

const readOrder = (request: Request): Order | undefined => {
  const raw = /(?:^|;\s*)fw=([^;]*)/.exec(request.headers.get('cookie') ?? '')?.[1];
  if (!raw) return undefined;
  try {
    const parsed = OrderSchema.safeParse(JSON.parse(decodeURIComponent(raw)));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
};

const orderCookie = (order: Order) =>
  `fw=${encodeURIComponent(JSON.stringify(order))}; Path=/; HttpOnly; Secure; SameSite=Lax`;

const summary = () =>
  `<section><strong>${ITEM.name}</strong><div>${dollars(ITEM.priceCents)} · Shipping ${dollars(ITEM.shippingCents)}</div>
<div><strong>Total ${dollars(TOTAL_CENTS)}</strong></div></section>`;

const productPage = () =>
  html(`<section><h1>${ITEM.name}</h1><p>A fictional jacket from a fictional store. Nothing here ships.</p>
<p>${dollars(ITEM.priceCents)}</p>
<form method="post" action="/cart"><button type="submit">Add to cart</button></form></section>`);

const checkoutPage = (order: Order) =>
  html(`${summary()}<section><form method="post" action="/checkout">
<label for="name">Full name</label><input id="name" name="name" autocomplete="name" required value="${esc(order.contact?.name ?? '')}">
<label for="email">Email</label><input id="email" name="email" type="email" autocomplete="email" required value="${esc(order.contact?.email ?? '')}">
<label for="address">Shipping address</label><input id="address" name="address" autocomplete="street-address" required value="${esc(order.contact?.address ?? '')}">
<button type="submit">Continue to payment</button></form></section>`);

// The page posts the card to Checkout.com's /tokens itself with the public key, so the card never
// touches this Worker; only the resulting tok_ reaches /api/pay.
const paymentPage = (config: { api: string; key: string }) =>
  html(`${summary()}<section><form id="pay">
<label for="ccname">Name on card</label><input id="ccname" name="ccname" autocomplete="cc-name" required>
<label for="ccnumber">Card number</label><input id="ccnumber" name="ccnumber" autocomplete="cc-number" inputmode="numeric" required>
<div class="row"><div><label for="ccexp">Expiry (MM/YY)</label><input id="ccexp" name="ccexp" autocomplete="cc-exp" placeholder="MM/YY" required></div>
<div><label for="cvc">CVC</label><input id="cvc" name="cvc" autocomplete="cc-csc" inputmode="numeric"></div></div>
<button id="submit" type="submit">Pay ${dollars(TOTAL_CENTS)}</button>
<p id="err" role="alert" style="color:#a12"></p></form></section>
<script>
const CKO = ${JSON.stringify(config).replace(/</g, '\\x3c')};
const fail = (m) => { document.getElementById('err').textContent = m; document.getElementById('submit').disabled = false; };
document.getElementById('pay').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = Object.fromEntries(new FormData(e.target));
  document.getElementById('submit').disabled = true;
  const [mm, yy] = String(f.ccexp).split('/').map((s) => Number(s.trim()));
  if (!mm || !yy) return fail('Enter the expiry as MM/YY');
  let tok;
  try {
    const t = await fetch(CKO.api + '/tokens', { method: 'POST',
      headers: { Authorization: 'Bearer ' + CKO.key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'card', number: String(f.ccnumber).replace(/\\s/g, ''),
        ...(f.cvc ? { cvv: f.cvc } : {}), expiry_month: mm, expiry_year: yy < 100 ? 2000 + yy : yy, name: f.ccname }) });
    tok = await t.json();
    if (!t.ok) return fail('Your card was declined: ' + (tok.error_codes || [t.status]).join(', '));
  } catch { return fail('Payment could not be processed'); }
  try {
    const res = await fetch('/api/pay', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: tok.token }) });
    const j = await res.json();
    if (!res.ok) return fail(j.error);
    location.href = '/order/' + j.orderId;
  } catch { fail('Payment could not be processed'); }
});
</script>`);

const confirmationPage = (orderId: string) =>
  html(
    `<section><h1>Order confirmed</h1><p>Thank you for your order. Order number: ${esc(orderId)}</p></section>`
  );

const newOrderId = () =>
  `FW-${100000 + ((crypto.getRandomValues(new Uint32Array(1))[0] ?? 0) % 900000)}`;

const pay = async (request: Request, env: z.infer<typeof EnvSchema>, doFetch: Fetch) => {
  const order = readOrder(request);
  if (!order?.contact) return json({ error: 'Your cart is empty' }, 400);
  const body = PayBodySchema.safeParse(await request.json().catch(() => undefined));
  if (!body.success) return json({ error: 'Missing card token' }, 400);

  let res: Response;
  try {
    res = await doFetch(`${apiBase(env.CKO_API_URL)}/payments`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.CKO_SECRET_KEY}`,
        'Content-Type': 'application/json',
        // A retry of the same order can never charge twice.
        'Cko-Idempotency-Key': order.orderId
      },
      body: JSON.stringify({
        source: { type: 'token', token: body.data.token },
        amount: TOTAL_CENTS,
        currency: 'USD',
        reference: order.orderId,
        description: `Fernway ${ITEM.name}`,
        processing_channel_id: env.CKO_PROCESSING_CHANNEL_ID,
        capture: true,
        customer: { email: order.contact.email }
      })
    });
  } catch {
    return json({ error: 'Payment could not be processed' }, 502);
  }
  if (res.status >= 500) return json({ error: 'Payment could not be processed' }, 502);

  const payment = PaymentSchema.safeParse(await res.json().catch(() => undefined));
  if (!payment.success) return json({ error: 'Payment could not be processed' }, 502);
  if (res.ok && payment.data.approved) return json({ orderId: order.orderId });
  const reason =
    payment.data.response_summary ?? payment.data.error_codes?.join(', ') ?? String(res.status);
  return json({ error: `Your card was declined: ${reason}` }, 402);
};

export const handle = async (
  request: Request,
  rawEnv: unknown,
  doFetch: Fetch
): Promise<Response> => {
  const env = EnvSchema.safeParse(rawEnv);
  if (!env.success) return new Response('Store is not configured', { status: 500 });
  const { pathname } = new URL(request.url);
  const order = readOrder(request);

  if (request.method === 'GET') {
    if (pathname === '/') return productPage();
    if (pathname === '/checkout') return order ? checkoutPage(order) : redirect('/');
    if (pathname === '/payment') {
      if (!order) return redirect('/');
      if (!order.contact) return redirect('/checkout');
      return paymentPage({ api: apiBase(env.data.CKO_API_URL), key: env.data.CKO_PUBLIC_KEY });
    }
    const confirmed = /^\/order\/(FW-\d{6})$/.exec(pathname)?.[1];
    if (confirmed) return confirmationPage(confirmed);
  } else if (request.method === 'POST') {
    if (pathname === '/cart') {
      return redirect('/checkout', { 'set-cookie': orderCookie({ orderId: newOrderId() }) });
    }
    if (pathname === '/checkout' && order) {
      const form = z
        .object({ name: z.string().min(1), email: z.string().min(1), address: z.string().min(1) })
        .safeParse(Object.fromEntries(await request.formData()));
      if (!form.success) return redirect('/checkout');
      return redirect('/payment', { 'set-cookie': orderCookie({ ...order, contact: form.data }) });
    }
    if (pathname === '/api/pay') return pay(request, env.data, doFetch);
  }
  return new Response('Not found', { status: 404 });
};

export default {
  fetch: (request: Request, env: unknown) => handle(request, env, (url, init) => fetch(url, init))
};
