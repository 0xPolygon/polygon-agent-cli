# Fernway demo store

Fernway is a fictional, clearly fake online store, written as a tiny Cloudflare Worker with no framework. It
exists so the checkout browser has a public https store to pay at: the browser's proxy refuses private,
loopback and link-local addresses, so a store on `localhost` can't be reached, and a real store can't be
used for a test payment. The same public URL serves local and staging runs.

Three pages, with the order kept in a cookie (the Worker has no storage): the product (Add to cart), checkout
(contact and shipping), and payment (order summary, total, card fields, Pay). The card fields are plain
inputs in the main frame with `cc-name`, `cc-number`, `cc-exp` (one MM/YY field) and `cc-csc` (optional)
autocomplete attributes, so a generic card-filling script finds them.

## How a payment goes

1. The page posts the card to `<CKO_API_URL>/tokens` with the public key. This is the one request that carries
   the card, and the only one to a payment host.
2. The page posts the returned `tok_` token to the store's own `/api/pay`.
3. `/api/pay` charges `POST <CKO_API_URL>/payments` with the secret key (`capture: true`). The amount is
   computed on the server from the cart, never taken from the client, and the order id is the idempotency key.

Outcomes: success redirects to `/order/FW-<number>` ("Thank you for your order. Order number: ..."); a decline
shows "Your card was declined: <response_summary>" on the payment page; an unreachable processor shows "Payment
could not be processed".

## Checkout.com sandbox setup

Anyone can make a sandbox account with a business email (see Checkout.com's "Create a sandbox account" help
article).

- **`CKO_API_URL`**: new sandbox accounts have their own prefix, `https://<prefix>.api.sandbox.checkout.com`.
  Find the prefix in the Dashboard under Developers. Only older accounts use the bare
  `https://api.sandbox.checkout.com`.
- **`CKO_SECRET_KEY`**: Dashboard, Developers, Keys: create a secret key (`sk_sbox_...`) with the payments scope.
- **`CKO_PUBLIC_KEY`**: the public key (`pk_sbox_...`) on the same page.
- **`CKO_PROCESSING_CHANNEL_ID`**: the processing channel ID (`pc_...`) shown in the Dashboard's channel settings.

Test card: Mastercard `2222690420064574`, any future expiry (MM/YY), CVC optional. It approves without 3-D Secure.

## Deploy to your own Cloudflare account

Nothing here deploys automatically: no CI workflow runs it, and `wrangler.toml` has no account id or routes. The
person who wants a store deploys it, from this directory:

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm exec wrangler login
corepack pnpm exec wrangler secret put CKO_SECRET_KEY
corepack pnpm exec wrangler secret put CKO_PROCESSING_CHANNEL_ID
corepack pnpm exec wrangler secret put CKO_PUBLIC_KEY
corepack pnpm exec wrangler secret put CKO_API_URL
corepack pnpm exec wrangler deploy
```

Wrangler prints the `https://fernway-demo-store.<your-subdomain>.workers.dev` URL. A secret put before the first
deploy creates the Worker for you. The public key and API URL can equally be plain `[vars]`; they are served to
every browser anyway.

For local development, put the four names in a gitignored `.dev.vars` and run `corepack pnpm run dev`. The
checkout browser can't reach that, so use a deployed Worker for the container.

## Allowing the payment host

Allow exactly one payment host for this store: the hostname of `CKO_API_URL` (for example
`<prefix>.api.sandbox.checkout.com`). Nothing else on the page talks to Checkout.com.

## Tests

`corepack pnpm test` runs the `/api/pay` handler against a fake Checkout.com and checks the page HTML. It never
calls Checkout.com.
