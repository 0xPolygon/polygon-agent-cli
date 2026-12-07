// Vaults the public Mastercard test card in the VGS sandbox and prints the JSON
// for the VGS_DEMO_CARD secret. Run it by hand with the service account's
// credentials in the environment (scopes: cards:create):
//
//   VGS_VAULT_ID=... VGS_CLIENT_ID=... VGS_CLIENT_SECRET=... \
//     node scripts/vgs-vault-test-card.mjs [--cvc] [--holder "Name"]
//
// It prints aliases only. The test number is public sandbox data; no secret and
// no card number is ever printed. A CVC alias stops working an hour after it
// was vaulted (cvcAliasAt), so add --cvc only right before using it.

import process from 'node:process';

const AUTH_URL = 'https://auth.verygoodsecurity.com/auth/realms/vgs/protocol/openid-connect/token';
const API = 'https://sandbox.vgsapi.com';
const JSON_API = 'application/vnd.api+json';

// Public Mastercard test number (sandbox only), expiry 12/27.
const TEST_PAN = '2222690420064574';
const EXP = { month: 12, year: 2027 };

const args = process.argv.slice(2);
const withCvc = args.includes('--cvc');
const holderAt = args.indexOf('--holder');
const holder = holderAt >= 0 && args[holderAt + 1] ? args[holderAt + 1] : 'Test Shopper';

const { VGS_VAULT_ID, VGS_CLIENT_ID, VGS_CLIENT_SECRET } = process.env;
if (!VGS_VAULT_ID || !VGS_CLIENT_ID || !VGS_CLIENT_SECRET) {
  console.error('Set VGS_VAULT_ID, VGS_CLIENT_ID and VGS_CLIENT_SECRET.');
  process.exit(1);
}

// Errors name the status and code only: bodies can echo what was sent.
const fail = (what, res, body) => {
  console.error(`${what} failed: ${res.status} ${body?.errors?.[0]?.code ?? body?.error ?? ''}`);
  process.exit(1);
};

const tokenRes = await fetch(AUTH_URL, {
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: VGS_CLIENT_ID,
    client_secret: VGS_CLIENT_SECRET
  })
});
const token = await tokenRes.json().catch(() => ({}));
if (!tokenRes.ok || !token.access_token) fail('VGS sign-in', tokenRes, token);

const res = await fetch(`${API}/cards`, {
  method: 'POST',
  headers: {
    Authorization: `Bearer ${token.access_token}`,
    'VGS-Tenant': VGS_VAULT_ID,
    Accept: JSON_API,
    'Content-Type': JSON_API
  },
  body: JSON.stringify({
    data: {
      attributes: {
        pan: TEST_PAN,
        // The Cards API takes a two-digit year.
        exp_month: EXP.month,
        exp_year: EXP.year % 100,
        cardholder: { name: holder },
        ...(withCvc ? { cvc: '123' } : {})
      }
    }
  })
});
const vaultedAt = new Date().toISOString();
const doc = await res.json().catch(() => ({}));
// 303: the card was vaulted before; its aliases come back the same way.
const a = doc?.data?.attributes;
if ((!res.ok && res.status !== 303) || !a?.pan_alias) fail('Vaulting the card', res, doc);

console.log(
  JSON.stringify({
    panAlias: a.pan_alias,
    bin: a.bin,
    last4: a.last4,
    brand: a.card_brand,
    expMonth: EXP.month,
    expYear: EXP.year,
    holder,
    ...(withCvc && a.cvc_alias ? { cvcAlias: a.cvc_alias, cvcAliasAt: vaultedAt } : {})
  })
);
