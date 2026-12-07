import { describe, expect, it } from 'vitest';

import type { Fetch } from './worker.ts';

import { handle } from './worker.ts';

const env = {
  CKO_SECRET_KEY: 'sk_sbox_test',
  CKO_PUBLIC_KEY: 'pk_sbox_test',
  CKO_PROCESSING_CHANNEL_ID: 'pc_test',
  CKO_API_URL: 'https://abc123.api.sandbox.checkout.com/'
};

type Call = { url: string; init: RequestInit };

// The fake Checkout.com: records what the store sent and answers with whatever the test chose.
const fakeCko = (reply: () => Response | Promise<Response>) => {
  const calls: Call[] = [];
  const doFetch: Fetch = (url, init) => {
    calls.push({ url, init });
    return Promise.resolve(reply());
  };
  return { calls, doFetch };
};

const call = (
  path: string,
  init: RequestInit,
  doFetch: Fetch = () => Promise.reject(new Error('no call expected'))
) => handle(new Request(`https://store.example${path}`, init), env, doFetch);

// Walks the real flow to get a cookie for an order with contact details, as a browser would.
const orderCookie = async (tamper?: (cookie: string) => string) => {
  const cart = await call('/cart', { method: 'POST' });
  const afterCart = (cart.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  const checkout = await call('/checkout', {
    method: 'POST',
    headers: { cookie: afterCart },
    body: new URLSearchParams({ name: 'Ada', email: 'ada@example.com', address: '1 Test St' })
  });
  const cookie = (checkout.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  return tamper ? tamper(cookie) : cookie;
};

const pay = (cookie: string, doFetch: Fetch, body: unknown = { token: 'tok_abc' }) =>
  call(
    '/api/pay',
    {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify(body)
    },
    doFetch
  );

const approved = () =>
  Response.json({ id: 'pay_1', approved: true, status: 'Captured' }, { status: 201 });

describe('POST /api/pay', () => {
  it('charges the server-side total, ignoring any amount the client sends', async () => {
    const cko = fakeCko(approved);
    const res = await pay(await orderCookie(), cko.doFetch, {
      token: 'tok_abc',
      amount: 1,
      total: 1
    });
    expect(res.status).toBe(200);

    const sent = cko.calls[0];
    expect(sent?.url).toBe('https://abc123.api.sandbox.checkout.com/payments');
    const body = JSON.parse(String(sent?.init.body));
    expect(body).toMatchObject({
      amount: 3650,
      currency: 'USD',
      capture: true,
      source: { type: 'token', token: 'tok_abc' },
      processing_channel_id: 'pc_test'
    });
  });

  it('ignores an amount smuggled into the cookie', async () => {
    const cko = fakeCko(approved);
    const cookie = await orderCookie((c) => {
      const order = JSON.parse(decodeURIComponent(c.replace('fw=', '')));
      return `fw=${encodeURIComponent(JSON.stringify({ ...order, amountCents: 1 }))}`;
    });
    await pay(cookie, cko.doFetch);
    expect(JSON.parse(String(cko.calls[0]?.init.body)).amount).toBe(3650);
  });

  it('uses the order id as the idempotency key and the payment reference, and returns it', async () => {
    const cko = fakeCko(approved);
    const res = await pay(await orderCookie(), cko.doFetch);
    const { orderId } = (await res.json()) as { orderId: string };
    expect(orderId).toMatch(/^FW-\d{6}$/);

    const headers = new Headers(cko.calls[0]?.init.headers);
    expect(headers.get('cko-idempotency-key')).toBe(orderId);
    expect(headers.get('authorization')).toBe('Bearer sk_sbox_test');
    expect(JSON.parse(String(cko.calls[0]?.init.body)).reference).toBe(orderId);
  });

  it('maps a decline to the card-declined message with the processor summary', async () => {
    const cko = fakeCko(() =>
      Response.json(
        { approved: false, status: 'Declined', response_summary: 'Insufficient Funds' },
        { status: 201 }
      )
    );
    const res = await pay(await orderCookie(), cko.doFetch);
    expect(res.status).toBe(402);
    expect(await res.json()).toEqual({ error: 'Your card was declined: Insufficient Funds' });
  });

  it('treats a rejected request (422) as a decline with the error codes', async () => {
    const cko = fakeCko(() => Response.json({ error_codes: ['token_expired'] }, { status: 422 }));
    const res = await pay(await orderCookie(), cko.doFetch);
    expect(res.status).toBe(402);
    expect(await res.json()).toEqual({ error: 'Your card was declined: token_expired' });
  });

  it('says the payment could not be processed when the processor is unreachable or erroring', async () => {
    const down = await pay(await orderCookie(), () =>
      Promise.reject(new TypeError('fetch failed'))
    );
    expect(down.status).toBe(502);
    expect(await down.json()).toEqual({ error: 'Payment could not be processed' });

    const erroring = await pay(
      await orderCookie(),
      fakeCko(() => new Response('bad gateway', { status: 502 })).doFetch
    );
    expect(erroring.status).toBe(502);
    expect(await erroring.json()).toEqual({ error: 'Payment could not be processed' });
  });

  it('refuses to charge without a cart or without a card token, and never calls the processor', async () => {
    const cko = fakeCko(approved);
    expect((await pay('', cko.doFetch)).status).toBe(400);
    expect((await pay(await orderCookie(), cko.doFetch, { token: 'not-a-token' })).status).toBe(
      400
    );
    expect(cko.calls).toHaveLength(0);
  });
});

describe('pages', () => {
  it('serves the payment page with autocomplete card fields and the public key but not the secret', async () => {
    const cookie = await orderCookie();
    const res = await call('/payment', { headers: { cookie } });
    const page = await res.text();
    expect(page).toContain('autocomplete="cc-name"');
    expect(page).toContain('autocomplete="cc-number"');
    expect(page).toContain('autocomplete="cc-exp"');
    expect(page).toContain('autocomplete="cc-csc"');
    expect(page).toContain('Total $36.50');
    expect(page).toContain('"api":"https://abc123.api.sandbox.checkout.com"');
    expect(page).toContain('pk_sbox_test');
    expect(page).not.toContain('sk_sbox_test');
  });

  it('sends a shopper without contact details back to checkout, and one without a cart to the product page', async () => {
    const cart = await call('/cart', { method: 'POST' });
    const cookie = (cart.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    expect((await call('/payment', { headers: { cookie } })).headers.get('location')).toBe(
      '/checkout'
    );
    expect((await call('/payment', {})).headers.get('location')).toBe('/');
  });

  it('shows the order number on the confirmation page', async () => {
    const res = await call('/order/FW-123456', {});
    expect(await res.text()).toContain('Thank you for your order. Order number: FW-123456');
    expect((await call('/order/anything', {})).status).toBe(404);
  });

  it('escapes contact details when it echoes them back', async () => {
    const cart = await call('/cart', { method: 'POST' });
    const afterCart = (cart.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    const checkout = await call('/checkout', {
      method: 'POST',
      headers: { cookie: afterCart },
      body: new URLSearchParams({ name: '"><script>x</script>', email: 'a@b.c', address: 'x' })
    });
    const cookie = (checkout.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    const page = await (await call('/checkout', { headers: { cookie } })).text();
    expect(page).not.toContain('<script>x</script>');
  });
});
