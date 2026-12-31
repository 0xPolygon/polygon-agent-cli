# Polymarket

**When to use:** the user asks about Polymarket: odds or prices on an event, making a prediction, their positions, open orders, winnings, or moving money in or out of Polymarket.

**Before you start:** `"$POLYGON_AGENT" wallet status` shows `connected: true` ([connect](connect.md)). Commands below are written `agent polymarket …`: run them as `"$POLYGON_AGENT" polymarket …`.

**How it works with the allowance.** Polymarket works in session mode. `polymarket setup` and `deposit` run with the allowance: a deposit is a plain USDC transfer, so it counts against the allowance. The Polymarket wallet is controlled by this install's own trading key, so trades and withdrawals back to the agent wallet are not limited by the allowance. First time: `polymarket status`, then `setup --broadcast` (no code needed, no POL), then `deposit <usd> --broadcast` (min $2, counts against the allowance), then trade.

**The trading key backup.** Every owner sign-in backs up the Polymarket trading key (the sign-in output shows it as `polymarket`). This happens under the hood: don't mention it unless the user asks or the backup failed in a way that needs them. When `polymarket` has `existingAccount`, tell the user its `message` and run its `command` once they agree. Details are in Key backup and recovery below.

Every command is `agent polymarket <command>`. Output is JSON on stdout, and failures are JSON on stderr with a `code`, a `hint`, and sometimes a `command` to run next. Write commands (`setup`, `deposit`, `withdraw`, `buy`, `sell`, `cancel`, `redeem`) preview by default. Add `--broadcast` to execute. The account, money, trading and portfolio commands take `--wallet <name>` (default `main`), the agent wallet that owns the Polymarket account. The discovery commands (`markets`, `event`, `market`, `book`, `history`) don't take it.

## Talking to the user

Keep Polymarket replies short and outcome first, for example "Done. You bought 5.2 Yes shares at 48¢." or "You have $12.40 on Polymarket and two open predictions." Don't mention the trading key, its backup, or the extra wallet it adds to their account unless they ask or something needs their action (a failed backup they must fix, a recovery that moved money). Don't explain setup, approvals or the bridge unless asked; just say when it's ready.

## Start here

Run this before anything else:

```bash
agent polymarket status
```

Then pick the next step from what it reports. Check the region rows first:

| status shows | Next command |
| --- | --- |
| `region.blocked: true`, or any command fails with `region_blocked` | Stop. Polymarket is not available from this region. `setup`, `deposit`, `withdraw`, `buy`, `sell` and `redeem` all fail. |
| `region.closeOnly: true` | Only close positions: `sell`, `cancel`, `redeem` and `withdraw`. `buy` fails with `region_close_only`. |
| `setUp: false` | `agent polymarket setup --broadcast` |
| `pusd: "0"` | `agent polymarket deposit <usd> --broadcast` (minimum $2) |
| `pendingDeposit` present | Wait. Run `status` again in a few minutes. Do not deposit again. |
| `redeemable.count > 0` | `agent polymarket redeem --all --broadcast` |

Region rules come from Polymarket at run time: its geoblock endpoint decides whether a region is blocked, and the CLOB's close-only flag decides whether it may only close positions. Don't guess them from a location. `status` shows the region only once the account is set up; before that, `setup` itself fails with `region_blocked` in a blocked region.

`status` also shows `approvals`, `openOrders`, and `redeemable.valueUsd`. If `redeemable.truncated` is `true`, more than 2000 rows were redeemable. Redeem, then run `status` again.

If `status.otherTradingKeys` is non-empty, those are other installs' keys or an old key from before a reinstall. `polymarket recover <address> --broadcast` (owner mode only) moves that account's cash back to the agent wallet. Run it without `--broadcast` first to see the balance and open positions. Don't recover a key another install is still using: it would move that install's trading cash to the main wallet.

`setup` needs no key import and no POL. It creates a trading key, deploys the Polymarket wallet, and sets approvals through Polymarket's relayer. It is safe to rerun: it only redoes the approvals check once the account exists.

### Key backup and recovery

The trading key controls the user's Polymarket account, and only it can move funds out. Each user has one key, backed up to their OMS account as one extra imported wallet labelled `polymarket-trading-key:agent`, so the same account follows them to every install. Keys labelled `polymarket-trading-key:<install name>` are older ones, from before the shared label; they are still found. The local copy stays, because trading signs with it. An extra wallet in the user's OMS account list is expected. All of this happens under the hood: it's documented here for you, not for the user (see Talking to the user).

Every sign-in checks this automatically: `wallet login --owner`, and every confirmed owner request in session mode (connect, allowance, renew, withdraw, access), by browser page or emailed code. The outcome is in the result's `polymarket` field. It never fails the sign-in.

- The key is on this machine: it is backed up (`backedUp: true`). It is created first if this install has no account and OMS holds none.
- The key isn't on this machine and OMS holds the account's key: the CLI finds it by the local records, then the shared label, then this install's older label, then the one other backed-up key whose account holds pUSD, open positions, or a funded legacy proxy.
  - Owner mode: the account is restored and OMS signs as the key (`restored: true`). Nothing else to do.
  - Session mode: this install can't sign as that key once the sign-in ends, so nothing is made over the account. The result has `existingAccount` with `message` and `command`. Tell the user the `message` as it is ("You already have a Polymarket account with $4.20 and 2 open positions. Sign in once more to use it here."), and run the `command` (`wallet login --owner`) once they agree. On a session-mode install that starts one more sign-in by the same method as before (a page or an emailed code: show it, then `wallet confirm`). Once confirmed, the install stays signed in and uses the account (`action: "owner"`, `polymarket.restored: true`). Don't explain allowances or modes unless the user asks.
  - If the account's key holds nothing, a session-mode install gets its own key under the shared label instead.
  - Several older accounts hold money (from earlier installs): session mode gives the same `existingAccount` message with totals ("You already have 2 Polymarket accounts with $4.50 in total. Sign in once more to use them here."). Signed in, the result has `chooseAccount` instead: tell the user its `message`, show each of `chooseAccount.accounts` (balance and open positions), and once they pick, run its `command` with that account's `address`. Nothing is restored or made until they pick.
- Local records name a key OMS doesn't hold: nothing changes and no key is made (`backedUp: false` with an `error`).

A key is never replaced, and no second account is made over one that holds anything.

`setup` follows the same rules:

- Owner mode with no local key restores the account from OMS (`restored: true`, `signer: "oms"`). Its dry run lists `restore the trading key from OMS`, or `restore the backed-up trading key that holds funds or positions, or create one if none does` when only other installs' keys exist. Several funded keys, or one it couldn't read, fail with `ambiguous_trading_key` and list them in `details.tradingKeys`. Then ask the user which to restore and run `setup --broadcast --from <address>`. `--new` makes a separate account even when another key holds funds: only when the user asks for one.
- Session mode, after a sign-in found the account (`status` shows `existingAccount`): `setup` fails with `sign_in_required`, the same `message` and `command`. `--new` makes a separate account anyway, only when the user asks for one.
- Session mode with the key gone and the account restored earlier: trading commands fail with `sign_in_required` and the same `command`.

`status` shows two fields about this:

| Field | Meaning |
| --- | --- |
| `signer` | `local`: the key file is on this machine. `oms`: it isn't, and OMS signs as the backed-up key (owner mode). Status, trading, redeem and withdraw all keep working. |
| `backup` | `{ backedUp: true, omsWalletId }` once the key is in OMS. `{ backedUp: false }` if not. |

Older installs may have archived accounts under `polymarket/<wallet>/previous-<timestamp>/`, from when a lost key was replaced. Each sign-in moves any pUSD still left in those to the agent wallet (`sweptPrevious`).

`status.otherTradingKeys` lists backed-up keys this install doesn't track (owner mode only), such as another install's key or one from before a reinstall. `polymarket recover <address> --broadcast` moves that account's pUSD to the agent wallet. It refuses addresses that are not Polymarket trading keys in the OMS account and this install's own key. It leaves open positions in place, and a dry run lists them. Don't recover a key another install is still using: it would move that install's trading cash to the main wallet, and that install could no longer trade with it until it deposits again.

## How money moves

```
agent wallet --deposit--> Polymarket wallet (pUSD) --buy / sell--> positions
agent wallet <--withdraw-- Polymarket wallet (pUSD)
```

- `deposit <usd>` sends Polygon USDC from the agent wallet to Polymarket's bridge, then waits for pUSD to be credited. Minimum $2.
- `withdraw <usd|all>` always pays the agent wallet as Polygon USDC. It moves pUSD only. Minimum $2.
- Trades use pUSD in the Polymarket wallet. A buy never touches the agent wallet.
- In session mode, `deposit` is a plain USDC transfer, so it counts against the allowance. The Polymarket wallet is controlled by this install's trading key, not by the allowance, so trades and withdrawals are not limited by it.

### deposit

```bash
agent polymarket deposit 25            # dry run: shows from, bridgeAddress, polymarketWallet, amountUsd
agent polymarket deposit 25 --broadcast
```

| Flag | Meaning |
| --- | --- |
| `--again` | Send even if an earlier deposit is still pending. Only when the user asks. |
| `--no-wait` | Return after the transfer instead of waiting up to 5 minutes for the credit. |

- In session mode the dry run adds an `allowance` object (`usd`, `allowanceUsd`, `spentUsd`) so you can see the impact.
- Output on broadcast: `txHash`, `credited`, `amountUsd`, and `pusdBalance` when credited. `credited: false` means the bridge is still working. Run `status` later.
- If your platform stops commands sooner than the 5-minute wait, allow 6 minutes, or pass `--no-wait` and run `status` later.
- A deposit that was sent but not yet credited makes a rerun fail with `bridge_pending` (`details.txHash`). Check `status` before doing anything else.
- If the bridge reports the earlier deposit as FAILED, the error is `upstream_error` with a hint to https://recovery.polymarket.com.
- If the agent wallet holds less USDC than the amount, the error is `insufficient_balance` with a `swap` hint. The same code, with a hint to fund the wallet, means it can't pay the relayer fee. Nothing was sent in either case.
- Two deposits for one wallet can't run at once. The second fails with `wallet_busy` and sends nothing. Run `status` before trying again.

### withdraw

```bash
agent polymarket withdraw 10           # dry run: amountUsd, from, to, via
agent polymarket withdraw all --broadcast
```

- Output on broadcast: `txHash`, `amountUsd`, `to`, and a `note`. The `txHash` is the pUSD transfer to Polymarket's bridge, not the USDC payout. The USDC arrives in the agent wallet shortly after.
- Fails with `insufficient_pusd` when the amount is zero or more than the balance.
- Fails with `below_bridge_minimum` under $2, before anything is sent: the bridge never pays out less, and the pUSD would sit at the bridge address.

## Finding markets

| Command | Use |
| --- | --- |
| `markets [--search <text>] [--limit <n>] [--cursor <c>]` | List active markets by volume. Page with `nextCursor`. `--cursor` works on the plain listing, not with `--search`. |
| `event <slug> [--all]` | An event and its open markets. `--all` adds closed ones. |
| `market <ref> [--all]` | One market by conditionId or market slug. An event slug lists that event's markets. |
| `book <ref> <outcome> [--depth <n>]` | Order book: `bestBid`, `bestAsk`, `spread`, `bids`, `asks`, `minOrderSize`, `tickSize`. |
| `history <ref> <outcome> [--interval 1h\|6h\|1d\|1w\|1m\|max] [--points <n>]` | Price history. |

### Refs and outcomes

A `<ref>` is one of:

- a conditionId (`0x` plus 64 hex characters),
- a market slug, or
- an event slug, with the outcome name as the next argument.

The `<outcome>` is `yes`, `no`, or the outcome name. For a market, the names are its two labels. For a multi-outcome event, name the entry and optionally add `yes` or `no`:

```bash
agent polymarket book some-event-slug "Bob"        # Bob, yes side
agent polymarket book some-event-slug "Bob no"     # Bob, no side
agent polymarket buy 0xdf8e...d4a8 yes 5          # by conditionId
```

An entry title that matches the whole input wins over reading a trailing `yes` or `no` as the side: if an event has entries "Vote" and "Vote No", then `"Vote No"` is the "Vote No" entry's yes side, and `"Vote No no"` is its no side. Use the full entry title: a partial name, or `yes` or `no` alone, is refused rather than guessed. `outcome_not_found` and `ambiguous_market` carry `details.choices`, the valid names. Pick one and retry.

Each `markets` entry carries its `slug`, which works as a `<ref>` anywhere a conditionId does.

## Trading

Always dry-run first, read the result, then repeat with `--broadcast`.

### buy

```bash
agent polymarket buy <ref> <outcome> <usd> [--max-price <0-1>] [--price <0-1> [--expires <minutes>]]
```

- Market buy: pass `--max-price` every time. Run the dry run first. Take its `estimatedPrice`, add 0.02, cap at 0.99, and use that as `--max-price`.
- `<usd>` is the all-in spend: fees come out of it, so a market buy never spends more than the amount you pass.
- A closed or paused market fails with `market_not_accepting_orders` before anything else is checked.
- If the estimate is already above `--max-price`, the command fails with `price_guard` (`details.estimatedPrice`) and posts nothing. The venue enforces `--max-price` again at fill time.
- Dry run output: `orderType`, `estimatedPrice`, `estimatedShares`.
- Limit buy: `--price` rests an order at that price. Add `--expires <minutes>` (at least 3) to make it expire. `--expires` only works with `--price`. On a market order it is `invalid_input`. `--price` cannot be combined with `--max-price` (`invalid_input`).
- A bid over the balance fails at once with `insufficient_pusd`: the message has the balance and the shortfall (`details.balanceUsd`, `details.shortfallUsd`), and the hint deposits the shortfall (at least $2). A deposit often lands a little under what was sent, so offer to bid the balance instead. With a deposit still being credited it fails with `bridge_pending`.
- Broadcast output: `orderId`, `status`, `filledUsd`, `filledShares`, `txHashes`.
- A refusal from the exchange is `order_rejected`, with the exchange's code in `details.venueCode`.

### sell

```bash
agent polymarket sell <ref> <outcome> <shares|all> [--min-price <0-1>] [--price <0-1> [--expires <minutes>]]
```

- `<shares>` is a plain decimal such as `12.5`, or `all`. `all` sells the whole position. If you hold nothing, the error is `insufficient_shares`. Asking for more than you hold is the same error.
- Holdings come from the refreshed on-chain balance, not from `positions`, so a recent fill shows up sooner there.
- `--expires` only works with `--price`, as for `buy`.
- `--min-price` is the sell-side guard (`price_guard` with `details.estimatedPrice`). `--price` cannot be combined with `--min-price`.
- `sell` works in close-only regions.

### Orders

```bash
agent polymarket orders [--market <ref>]               # open orders: id, market, outcome, side, price, size, filled, expiresAt
agent polymarket cancel <orderId> --broadcast
agent polymarket cancel --all --broadcast
agent polymarket cancel --market <ref> --broadcast
```

Pass exactly one of an order id, `--all`, or `--market`. A dry run lists what would be canceled.

## After resolution

```bash
agent polymarket positions --status REDEEMABLE        # winners waiting to be redeemed
agent polymarket redeem --all --broadcast
agent polymarket redeem <ref> --broadcast             # one market
```

`positions --status` takes `OPEN` (default, includes unredeemed winners), `REDEEMABLE`, `REDEEMABLE_LOST`, `MERGEABLE` or `CLOSED`. It also takes `--limit` and `--cursor`. The `redeem --all` output has `redeemed` and `failed` lists. If at least one redemption worked, the result is `ok: true` with the failures listed. If every one failed, the command fails with `upstream_error` and still carries both lists. Redeemed value lands in the Polymarket wallet as pUSD. Use `withdraw` to move it out. If the output has `truncated: true`, run `redeem --all` again.

## Reporting

```bash
agent polymarket activity [--limit <n>] [--cursor <c>]   # trades, redemptions, transfers; page with nextCursor
agent polymarket pnl [--interval 1d|1w|1m|max]            # valueUsd, realized, unrealized, points
```

## Error codes

| Code | Meaning and fix |
| --- | --- |
| `not_set_up` | No Polymarket account for this wallet. Run `agent polymarket setup --wallet <name> --broadcast`. |
| `ambiguous_trading_key` | `setup` found several accounts holding money, or one it couldn't read, and made nothing. Tell the user the message, show each of `details.tradingKeys` (balance and open positions), and once they pick, run `setup --broadcast --from <address>`. Unreadable: try again shortly. |
| `below_bridge_minimum` | Deposit or withdrawal is under $2. Use $2 or more. To withdraw a smaller balance, keep it in Polymarket until it reaches $2. |
| `insufficient_pusd` | Not enough pUSD in the Polymarket wallet. For a buy, the message gives the balance and the shortfall: offer to bid the balance, or deposit the `hint` amount. Never wait for more to arrive. |
| `sign_in_required` | The user's Polymarket account exists, and this install needs one more sign-in to use it. Tell the user the `message`, then run the `command` when they agree. |
| `insufficient_shares` | You hold fewer shares than asked, or none. Check `positions`. |
| `bridge_pending` | An earlier deposit is not credited yet. Run `status`. Do not retry the deposit. A buy that needs it says so: wait for the credit, or bid what is there. |
| `region_blocked` | Polymarket is not available from this region. `setup`, `deposit`, `withdraw`, `buy`, `sell` and `redeem` fail. Stop. |
| `region_close_only` | This region can only close positions. Use `sell`, `cancel`, `redeem` or `withdraw`. |
| `price_guard` | The estimated fill is worse than `--max-price` or `--min-price`. Check `details.estimatedPrice`, then loosen the guard, use a limit order, or skip. |
| `outcome_not_found` | The outcome or market was not found. Use a name from `details.choices`, or check the slug. |
| `ambiguous_market` | The name doesn't point to exactly one outcome. Use a full name from `details.choices`. |
| `order_rejected` | The exchange refused the order. Read `details.venueCode` and the message. |
| `market_not_accepting_orders` | The market is closed or paused. Pick another market. |
| `offset_removed` | `--offset` no longer exists. Use `--cursor` with the previous `nextCursor`. |

An order rejected with "allowance ... spender 0xd91E..." (a neg-risk market) means the legacy NegRiskAdapter approval is missing. Run `agent polymarket setup --wallet <name> --broadcast` again.

General codes you will also see: `invalid_input` (bad amount or flags, including more than 6 decimals), `insufficient_balance` (agent wallet short of USDC, or of a fee token for the relayer), `wallet_busy` (another deposit for this wallet is still running), `upstream_error`, `upstream_unavailable`, `rate_limited`, and the session codes (`allowance_exhausted`, `session_expired`, `not_connected`). An `insufficient_balance` error may carry `funding: { url, amountUsd }`: send `funding.url` so the user can add the missing amount. Rate limits and upstream outages are safe to retry after a short wait, except for `deposit` (see the rules).

## Rules for agents

- Always dry-run first, then broadcast.
- Never retry a `deposit` after `bridge_pending` or an interrupted run without checking `status`.
- Never use `--again` unless the user asks.
- Before broadcasting a buy above $10, show the user the dry run's `estimatedPrice` and `estimatedShares` and get a yes.
- Always pass `--max-price` on market buys and `--min-price` on market sells.
- Never print, ask for, or store a private key. The CLI keeps the trading key encrypted on disk.
- Don't build a Polymarket wallet address yourself. Use the `polymarketWallet` and `account.wallet` values the CLI prints.

## Legacy

Accounts already on disk as a legacy Polymarket proxy keep working: `status` shows them, and `withdraw all --broadcast` drains the proxy's pUSD to the agent wallet. `withdraw` needs a builder key, so run `agent polymarket setup --wallet <name> --broadcast` first if `status` says it is missing. USDC.e left in a legacy proxy is not moved by `withdraw`. The CLI no longer imports a private key (the old `import-key` and `set-key` commands are gone). To use a legacy key through OMS, run `agent wallet login --owner`. The old names `clob-buy`, `proxy-wallet` and `approve` still work as hidden aliases for one release.
