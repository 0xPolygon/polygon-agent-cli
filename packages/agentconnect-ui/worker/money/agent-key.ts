// One Durable Object per MCP connection that may move money: its own session
// key (a remote access credential the owner authorizes smart sessions for,
// like a CLI install's), the request nonce, the approved allowance, every
// transfer and trade it makes.
//
// One more per wallet (named `wallet:<address>`) holds what belongs to the
// wallet rather than to a connection: its Polymarket account, so every
// connection trades the same one.
//
// It runs one request at a time, so the nonce and the transfer records only
// ever move forward in order. It has no route: only this worker reaches it,
// through the AGENT_KEYS binding, by the key id kept in the connection's
// grant.

import type { Address } from 'viem';

import { getAddress, isAddress } from 'viem';

import { USDC_POLYGON } from '@polygonlabs/agent-shared';
import {
  EthereumPrivateKeyCredentialSigner,
  findNetworkById,
  OMSWallet,
  RemoteAccessClient
} from '@polygonlabs/oms-wallet';

import type { BrowserEnv } from '../browser-checkout.ts';
import type { BrowserPay } from '../browser-pay.ts';
import type { PaymentCards } from '../payment-cards.ts';
import type { EarnDeps } from './earn.ts';
import type { EngineDeps, TransferRecord } from './engine.ts';
import type { PlanJson } from './plan.ts';
import type { QuoteParams, TradeDeps, TradeRecord } from './trade.ts';
import type { PayParams, PendingAuthorization, X402Deps } from './x402.ts';

import { browserCheckouts } from '../browser-checkout.ts';
import { formatMoney } from '../browser-pay.ts';
import { logError } from '../log.ts';
import { publishableKey } from '../oms-config.ts';
import { CardError, paymentCards } from '../payment-cards.ts';
import { AgentKeyRequest } from '../schemas.ts';
import { deriveKey, openSealed, seal } from '../store.ts';
import {
  BROWSER_PAY_TTL_MS,
  beginOwnerAction,
  decideAction,
  endOwnerAction,
  loadAction,
  proposeAction,
  runQueuedActions,
  viewAction
} from './actions.ts';
import { depositCall, listVaults, openVaults, positions, withdrawTxs } from './earn.ts';
import {
  checkTransfer,
  getSessions,
  probeSponsorship,
  reconcileTransfers,
  spentUsdSince,
  transfer
} from './engine.ts';
import { httpStatus, MoneyError } from './errors.ts';
import { planFromJson, sessionMatchesPlan } from './plan.ts';
import {
  ownerAccess,
  pmAccount,
  pmBuy,
  pmCancel,
  pmCheckBuy,
  pmDeposit,
  pmMarkets,
  pmRedeem,
  pmSell,
  pmWithdraw
} from './polymarket.ts';
import { rpcUrl } from './rpc.ts';
import { StoredNonceSigner } from './signer.ts';
import { chainLabel, findSupportedToken, parseChain, resolveSupportedSymbol } from './tokens.ts';
import {
  describeTrade,
  ensureOn,
  executeApprovedSwap,
  executeSwap,
  quoteSwap,
  requireHeld,
  tokenUnits
} from './trade.ts';
import { payAndFetch } from './x402.ts';

const APP_URL = 'https://agents.polygon.technology';
const APP_LOGO_URL = 'https://agents.polygon.technology/polygon-logo.png';
// The key outlives the sessions slightly, so a session never outlives its key.
const LIFETIME_MARGIN_SECONDS = 24 * 60 * 60;

export interface AgentKeyEnv extends BrowserEnv {
  // This class's own namespace: a connection reaches its wallet's object.
  AGENT_KEYS?: DurableObjectNamespace;
  CREDENTIALS_KEY?: string;
  INDEXER_ACCESS_KEY?: string;
  OMS_PUBLISHABLE_KEY?: string;
  TRAILS_API_KEY?: string;
}

export interface KeyStorage {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  list<T>(options: { prefix: string }): Promise<Map<string, T>>;
  deleteAll(): Promise<void>;
}

export interface KeyRecord {
  wallet: string;
  credentialId: string;
  registeredAt: string;
  expiresAt: string;
}

interface Approved {
  plan: PlanJson;
  approvedAt: string;
}

export interface ApprovedChain {
  chainId: number;
  sessionId: string;
  walletId: string;
}

// What the worker can ask for. Every request but `register` names the wallet,
// and is refused unless it is the one the key was registered for.
export type KeyRequest =
  | { op: 'register'; wallet: string; days: number; appName: string }
  | { op: 'approve'; wallet: string; plan: PlanJson; approved: ApprovedChain[] }
  | { op: 'status'; wallet: string }
  | { op: 'send'; wallet: string; token: string; chain?: string; to: string; amount: string }
  | ({ op: 'swap_quote'; wallet: string } & QuoteParams)
  // `approved`: the owner approved it on the site (it may be quoted again).
  | { op: 'swap'; wallet: string; intentId: string; approved?: boolean }
  | { op: 'swap_status'; wallet: string; intentId: string }
  | ({ op: 'pay_service'; wallet: string } & PayParams)
  | { op: 'earn_vaults'; wallet: string; chain?: string }
  | {
      op: 'earn_deposit';
      wallet: string;
      appName: string;
      vault: string;
      amount: string;
      chain?: string;
    }
  | {
      op: 'earn_withdraw';
      wallet: string;
      appName: string;
      vault: string;
      amount: string;
      chain?: string;
    }
  | { op: 'pm_markets'; wallet: string; query?: string }
  | { op: 'pm_account'; wallet: string; ownerRegion?: OwnerRegion }
  | { op: 'pm_deposit'; wallet: string; ownerRegion?: OwnerRegion; usd: string }
  | {
      op: 'pm_buy';
      wallet: string;
      ownerRegion?: OwnerRegion;
      market: string;
      outcome: string;
      usd: string;
      maxPrice?: number;
      limitPrice?: number;
    }
  | {
      op: 'pm_sell';
      wallet: string;
      ownerRegion?: OwnerRegion;
      market: string;
      outcome: string;
      shares: string;
      minPrice?: number;
      limitPrice?: number;
    }
  | {
      op: 'pm_cancel';
      wallet: string;
      ownerRegion?: OwnerRegion;
      orderId?: string;
      market?: string;
      all?: boolean;
    }
  | { op: 'pm_redeem'; wallet: string; ownerRegion?: OwnerRegion }
  | { op: 'pm_withdraw'; wallet: string; ownerRegion?: OwnerRegion; usd: string }
  | { op: 'owner_begin'; wallet: string; id: string }
  | {
      op: 'owner_end';
      wallet: string;
      id: string;
      result?: unknown;
      error?: ReturnType<MoneyError['toJSON']>;
    }
  | { op: 'revoke'; wallet: string }
  // A spend the owner approves first (money/actions.ts): saved, not run.
  // A card payment in a browser checkout, run once the owner approves it. Only
  // reached through an approval: the agent has no way to ask for it directly.
  | ({ op: 'browser_pay'; wallet: string; approvalId?: string } & BrowserPay)
  | { op: 'propose'; wallet: string; appName: string; request: SpendRequest }
  // Several spends the owner approves at once, run in order.
  | { op: 'propose_bundle'; wallet: string; appName: string; steps: SpendRequest[] }
  // `waitMs`: answer once the action is decided and has run, or after that long.
  | { op: 'action'; wallet: string; id: string; waitMs?: number }
  // `cvcEntered`: the owner set a security code on the card for this approval.
  | { op: 'decide'; wallet: string; id: string; approve: boolean; cvcEntered?: boolean }
  // A token for the approval page's security code field (only for a pending card payment that asks for one).
  | { op: 'cvc_token'; wallet: string; id: string }
  // Where the owner's browser was seen last (approving on this site): newer
  // than the location saved when they connected.
  | { op: 'owner_seen'; wallet: string; region: OwnerRegion };

// What the wallet's own object answers (it has no key): sealed values by name.
// `put_new` keeps a value already there and returns it. A lease lets one
// connection at a time use what's stored (it lapses at `until`, in ms).
export type WalletStoreRequest =
  | { op: 'wstore_get'; name: string }
  | { op: 'wstore_put'; name: string; value: string }
  | { op: 'wstore_put_new'; name: string; value: string }
  | { op: 'wstore_lease'; holder: string; until: number }
  | { op: 'wstore_release'; holder: string };

// What an approval runs: one spend, or several in order.
type ApprovedRequest = SpendRequest | { op: 'bundle'; steps: SpendRequest[]; titles: string[] };

export const MAX_BUNDLE_STEPS = 5;

// The longest an agent's get_action waits for the owner.
const MAX_WAIT_MS = 45_000;

// Long enough for a Polymarket deposit's wait for the bridge.
const PM_LEASE_MS = 5 * 60 * 1000;

type WithoutWallet<T> = T extends unknown ? Omit<T, 'wallet'> : never;

// The requests that spend, and so can wait for the owner's approval.
export type SpendRequest =
  | Omit<Extract<KeyRequest, { op: 'send' }>, 'wallet'>
  | Omit<Extract<KeyRequest, { op: 'swap' }>, 'wallet'>
  | Omit<Extract<KeyRequest, { op: 'pay_service' }>, 'wallet'>
  | Omit<Extract<KeyRequest, { op: 'browser_pay' }>, 'wallet'>
  | WithoutWallet<
      Extract<KeyRequest, { op: 'pm_deposit' | 'pm_buy' | 'pm_sell' | 'earn_deposit' }>
    >;

// Spends, and Polymarket predictions: on platforms where the owner approves each, these wait.
export const SPEND_OPS: ReadonlySet<string> = new Set([
  'send',
  'swap',
  'pay_service',
  'earn_deposit',
  'pm_deposit',
  'pm_buy',
  'pm_sell'
]);

export type OwnerRegion = { country: string | null; region: string | null };

// Our own sites, subdomains included: never paid as a service.
const OWN_DOMAINS = ['polygon.technology'];

export type KeyResponse =
  | { ok: true; value: unknown }
  | { ok: false; error: ReturnType<MoneyError['toJSON']> };

const NOT_CONNECTED = () =>
  new MoneyError({
    code: 'not_connected',
    message: 'This connection has no allowance to spend from.',
    hint: 'Ask the owner to connect again from this app.'
  });

const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
const unhex = (s: string) => Uint8Array.from(s.match(/../g)!.map((b) => parseInt(b, 16)));

export class AgentKey {
  private readonly storage: KeyStorage;
  private queue: Promise<unknown> = Promise.resolve();
  // Requests in the queue, the one running included.
  private queued = 0;
  private sealingKey?: Promise<CryptoKey>;
  // Swapped in tests.
  now = () => new Date();
  sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  clientFor?: (key: Uint8Array) => RemoteAccessClient;
  tradeDeps?: Partial<TradeDeps>;
  x402Overrides?: Partial<X402Deps>;
  earnOverrides?: Partial<EarnDeps>;
  pmOverrides?: Record<string, unknown>;
  // The wallet's object (tests); AGENT_KEYS otherwise.
  walletStore?: (wallet: string) => (req: WalletStoreRequest) => Promise<KeyResponse>;
  // Where an approved card payment runs (tests); the browser checkouts otherwise.
  browserPayer?: (
    wallet: string
  ) => { payApproved(req: BrowserPay, actionId: string): Promise<unknown> } | null;
  // The owner's saved cards (tests); the real ones otherwise.
  cardsFor?: (
    wallet: string
  ) => Pick<PaymentCards, 'cvcToken' | 'cvcBaseline' | 'freshCvc' | 'agentCredential'> | null;

  constructor(
    state: { storage: KeyStorage & { setAlarm?: (at: number) => Promise<void> } },
    private readonly env: AgentKeyEnv
  ) {
    this.storage = state.storage;
    this.setAlarm = state.storage.setAlarm?.bind(state.storage);
  }

  private readonly setAlarm?: (at: number) => Promise<void>;

  // Approved spends run here, after the owner has had their answer.
  async alarm(): Promise<void> {
    await this.enqueue(() => this.runQueued());
  }

  /** Settles once everything queued has run (tests). */
  idle(): Promise<unknown> {
    return this.queue;
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    this.queued += 1;
    const run = this.queue.then(fn).finally(() => (this.queued -= 1));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async runQueued(): Promise<void> {
    const record = await this.storage.get<KeyRecord>('record');
    if (!record) return;
    await runQueuedActions<ApprovedRequest>(this.storage, (request, id) =>
      this.runApproved(record, request, id)
    );
  }

  // Runs as if the agent had asked, within the allowance like any spend. A
  // bundle runs its steps in order and stops at the first that fails.
  private async runApproved(
    record: KeyRecord,
    request: ApprovedRequest,
    actionId: string
  ): Promise<unknown> {
    const one = (step: SpendRequest) =>
      this.dispatch({
        ...step,
        ...(step.op === 'swap' ? { approved: true } : {}),
        // A card payment runs only for the approval it was asked in.
        ...(step.op === 'browser_pay' ? { approvalId: actionId } : {}),
        wallet: record.wallet
      } as KeyRequest);
    if (request.op !== 'bundle') return one(request);
    const steps: { step: string; result: unknown }[] = [];
    for (const [i, step] of request.steps.entries()) {
      try {
        steps.push({ step: request.titles[i], result: await one(step) });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new MoneyError({
          code: error instanceof MoneyError ? error.code : 'upstream_error',
          message: `Step ${i + 1} of ${request.steps.length} (${request.titles[i]}) didn't go through: ${reason}${steps.length ? ' The steps before it did.' : ''} The rest weren't run.`,
          ...(error instanceof MoneyError && error.hint ? { hint: error.hint } : {}),
          details: { completed: steps }
        });
      }
    }
    return { steps };
  }

  // Runs what was just approved in the background: an alarm in production (it
  // outlives the request), the queue otherwise.
  private async schedule(): Promise<void> {
    if (this.setAlarm) await this.setAlarm(Date.now());
    else void this.enqueue(() => this.runQueued());
  }

  // Waits (up to waitMs) for an action to be decided and to finish running.
  private async watchAction(id: string, waitMs: number) {
    const until = this.now().getTime() + Math.min(waitMs, MAX_WAIT_MS);
    for (;;) {
      const action = await loadAction(this.storage, id, this.now());
      if (
        (action.status !== 'pending' && action.status !== 'running') ||
        this.now().getTime() >= until
      ) {
        return viewAction(action);
      }
      await this.sleep(1000);
    }
  }

  async fetch(request: Request): Promise<Response> {
    if (request.method !== 'POST') return new Response(null, { status: 405 });
    const body: unknown = await request.json();
    // Reading an action needs no turn: it may wait while one runs.
    if (typeof body === 'object' && body !== null && 'op' in body && body.op === 'action') {
      return Response.json(await this.handle(body));
    }
    if (typeof body === 'object' && body !== null && 'op' in body && body.op === 'revoke') {
      return Response.json(await this.revokeFirst(body));
    }
    // One request at a time, start to finish.
    return Response.json(await this.enqueue(() => this.handle(body)));
  }

  // Disconnecting doesn't wait behind a spend that may take minutes: the key is
  // revoked at once. The queued revoke still follows, when nothing else uses the
  // key: it confirms (this one can lose a nonce race) and then clears the records.
  private async revokeFirst(body: object): Promise<KeyResponse> {
    const early = this.queued > 0 && (await this.revokeEarly(body));
    const confirmed = this.enqueue(() => this.handle(body));
    return early ? { ok: true, value: { revoked: true } } : confirmed;
  }

  private async revokeEarly(body: object): Promise<boolean> {
    try {
      const record = await this.storage.get<KeyRecord>('record');
      const wallet = 'wallet' in body && typeof body.wallet === 'string' ? body.wallet : '';
      if (!record || record.wallet !== wallet.toLowerCase()) return false;
      await this.storage.put('revoked', true);
      const key = await this.privateKey();
      if (!key) return false;
      await this.client(key).revokeCredential({ credentialId: record.credentialId });
      return true;
    } catch {
      return false;
    }
  }

  private async handle(raw: unknown): Promise<KeyResponse> {
    try {
      const parsed = AgentKeyRequest.safeParse(raw);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        throw new MoneyError({
          code: 'invalid_input',
          message: `Invalid request${issue ? `: ${issue.path.join('.') || 'body'} ${issue.message}` : '.'}`
        });
      }
      const req = parsed.data;
      if (req.op.startsWith('wstore_')) {
        return { ok: true, value: await this.walletStoreOp(req as WalletStoreRequest) };
      }
      return { ok: true, value: await this.dispatch(req as KeyRequest) };
    } catch (error) {
      if (error instanceof MoneyError) return { ok: false, error: error.toJSON() };
      logError('Agent key request failed', { err: error });
      return {
        ok: false,
        error: new MoneyError({
          code: 'upstream_error',
          message: error instanceof Error ? error.message : 'Something went wrong.'
        }).toJSON()
      };
    }
  }

  private async dispatch(req: KeyRequest): Promise<unknown> {
    if (req.op === 'register') return this.register(req);
    const record = await this.storage.get<KeyRecord>('record');
    if (!record || record.wallet !== req.wallet.toLowerCase()) throw NOT_CONNECTED();
    if (req.op !== 'revoke' && (await this.storage.get('revoked'))) throw NOT_CONNECTED();
    switch (req.op) {
      case 'approve':
        return this.approve(record, req.plan, req.approved);
      case 'status':
        return this.status(record);
      case 'send':
        return this.send(record, req);
      case 'swap_quote': {
        // A contract call is only ever this worker's (earn deposits), not an agent's.
        const { op: _op, wallet: _wallet, call: _call, ...params } = req;
        const { trade, warnings } = await quoteSwap(params, await this.deps(record));
        return {
          ...describeTrade(trade),
          ...(warnings.length ? { warnings } : {}),
          next: `Call swap with intent_id ${trade.intentId} before ${trade.expiresAt} to execute it.`
        };
      }
      case 'swap':
        return describeTrade(
          req.approved
            ? await executeApprovedSwap(await this.deps(record), req.intentId)
            : await executeSwap(await this.deps(record), req.intentId, { send: true })
        );
      case 'swap_status':
        return describeTrade(
          await executeSwap(await this.deps(record), req.intentId, { send: false })
        );
      case 'pay_service': {
        const { op: _op, wallet: _wallet, ...params } = req;
        return payAndFetch(params, await this.x402Deps(record), OWN_DOMAINS);
      }
      case 'browser_pay': {
        const { op: _op, wallet: _wallet, approvalId, ...pay } = req;
        const payer = (this.browserPayer ?? ((w) => browserCheckouts(this.env, w)))(record.wallet);
        if (!payer) {
          throw new MoneyError({ code: 'not_set_up', message: "Paying isn't set up here." });
        }
        if (!approvalId) {
          throw new MoneyError({
            code: 'invalid_input',
            message: 'A card payment runs only from its own approval.'
          });
        }
        return payer.payApproved(pay, approvalId);
      }
      case 'earn_vaults': {
        const deps = this.earnDeps();
        const vaults = await listVaults(req.chain, deps);
        const wallet = getAddress(record.wallet);
        const [open, held] = await Promise.all([
          openVaults(vaults.slice(0, 20), wallet, deps),
          positions(vaults, wallet, deps)
        ]);
        return { vaults: open.slice(0, 12), positions: held };
      }
      case 'earn_deposit':
        return this.earnDeposit(record, req);
      case 'earn_withdraw': {
        const { vault, txs, amount } = await withdrawTxs(
          {
            vault: req.vault,
            amount: req.amount,
            chain: req.chain,
            wallet: getAddress(record.wallet)
          },
          this.earnDeps()
        );
        return viewAction(
          await proposeAction({
            storage: this.storage,
            request: { op: req.op },
            title: `Withdraw ${amount} ${vault.asset.symbol} from a vault`,
            details: [
              { label: 'Vault', value: `${vault.name} (${vault.address})` },
              { label: 'Network', value: vault.chain },
              { label: 'To', value: 'This wallet' }
            ],
            appName: req.appName,
            owner: txs,
            now: this.now()
          })
        );
      }
      case 'pm_account':
      case 'pm_cancel':
      case 'pm_redeem':
      case 'pm_withdraw':
        return this.withPmLease(record, () => this.polymarket(record, req));
      case 'pm_deposit':
      case 'pm_buy':
      case 'pm_sell':
        await this.requireOpenAllowance();
        return this.withPmLease(record, () => this.polymarket(record, req));
      case 'pm_markets':
        return pmMarkets({ query: req.query }, await this.pmDeps(record, undefined));
      case 'owner_begin': {
        const deps = await this.deps(record);
        return beginOwnerAction(this.storage, req.id, this.now(), (f) =>
          ensureOn(deps, { chainId: f.chainId, symbol: f.symbol, amount: BigInt(f.amount) })
        );
      }
      case 'owner_end':
        return viewAction(
          await endOwnerAction(
            this.storage,
            req.id,
            req.error ? { error: req.error } : { result: req.result },
            this.now()
          )
        );
      case 'revoke':
        return this.revoke(record);
      case 'propose':
        return this.propose(record, req.appName, req.request);
      case 'propose_bundle':
        return this.proposeBundle(record, req.appName, req.steps);
      case 'action':
        return req.waitMs
          ? this.watchAction(req.id, req.waitMs)
          : viewAction(await loadAction(this.storage, req.id, this.now()));
      case 'owner_seen':
        if (req.region.country) await this.storage.put('ownerRegion', req.region);
        return null;
      case 'cvc_token': {
        const cvc = await this.pendingCvc(req.id);
        if (!cvc) {
          throw new MoneyError({
            code: 'invalid_input',
            message: "This request doesn't need a security code."
          });
        }
        return this.withCards(record.wallet, (cards) => cards.cvcToken(cvc.cardId));
      }
      case 'decide': {
        // The code is read back from VGS before anything is written, so a failure leaves it pending.
        const cvc = req.approve ? await this.pendingCvc(req.id) : null;
        let patch: ((r: SpendRequest) => SpendRequest) | undefined;
        if (cvc) {
          if (!req.cvcEntered) {
            throw new MoneyError({
              code: 'invalid_input',
              message: 'Enter the security code to approve this.'
            });
          }
          const fresh = await this.withCards(record.wallet, (cards) =>
            cards.freshCvc({ cardId: cvc.cardId, baseline: cvc.baseline, since: cvc.since })
          );
          patch = (r) => (r.op === 'browser_pay' ? { ...r, cvc: fresh } : r);
        }
        // An agent-token card gets its one-time code now, so a failure also leaves it pending.
        const tokenPay = req.approve ? await this.pendingAgentToken(req.id) : null;
        if (tokenPay) {
          const token = await this.withCards(record.wallet, (cards) =>
            cards.agentCredential(tokenPay)
          );
          patch = (r) => (r.op === 'browser_pay' ? { ...r, token } : r);
        }
        // Approving queues it and answers at once; it runs in the background,
        // as if the agent had asked, within the allowance like any spend.
        const action = await decideAction<SpendRequest>({
          storage: this.storage,
          id: req.id,
          approve: req.approve,
          run: async () => undefined,
          now: this.now,
          defer: true,
          patch
        });
        if (action.queued) await this.schedule();
        return viewAction(action);
      }
    }
  }

  // The card and start time of a still-pending card payment that needs a security code, else null.
  private async pendingCvc(
    id: string
  ): Promise<{ cardId: string; baseline: string | null; since: string } | null> {
    const action = await loadAction<SpendRequest>(this.storage, id, this.now());
    return action.status === 'pending' && action.cvc?.required
      ? {
          cardId: action.cvc.cardId,
          baseline: action.cvc.baseline ?? null,
          since: action.createdAt
        }
      : null;
  }

  // What a still-pending agent-token card payment needs for its one-time code, else null.
  private async pendingAgentToken(id: string) {
    const action = await loadAction<SpendRequest>(this.storage, id, this.now());
    const r = action.request;
    return action.status === 'pending' && r.op === 'browser_pay' && r.agentToken && r.card.id
      ? {
          cardId: r.card.id,
          totalMinor: r.totalMinor,
          currency: r.currency,
          merchantName: r.storeName,
          merchantUrl: r.origin
        }
      : null;
  }

  private async withCards<T>(
    wallet: string,
    use: (
      cards: Pick<PaymentCards, 'cvcToken' | 'cvcBaseline' | 'freshCvc' | 'agentCredential'>
    ) => Promise<T>
  ): Promise<T> {
    const cards = (this.cardsFor ?? ((w) => paymentCards(this.env, w)))(wallet);
    if (!cards) throw new MoneyError({ code: 'not_set_up', message: "Cards aren't set up here." });
    try {
      return await use(cards);
    } catch (error) {
      if (!(error instanceof CardError)) throw error;
      throw new MoneyError({
        code:
          error.status === 503
            ? 'not_set_up'
            : error.status === 502
              ? 'upstream_unavailable'
              : 'invalid_input',
        message: error.message
      });
    }
  }

  // Checks what can be checked now (so the owner isn't asked to approve
  // something that would fail), then saves it for the owner.
  private async propose(record: KeyRecord, appName: string, request: SpendRequest) {
    const { title, details } = await this.describeSpend(record, request);
    // The code is set only by the worker, once the owner has typed one.
    const asked =
      request.op === 'browser_pay' ? { ...request, cvc: undefined, token: undefined } : request;
    const cvcCard =
      request.op === 'browser_pay' && request.cvcRequired ? request.card.id : undefined;
    // When the card last changed at VGS: only a code set after this counts for this approval.
    const baseline = cvcCard
      ? await this.withCards(record.wallet, (cards) => cards.cvcBaseline(cvcCard))
      : null;
    const action = await proposeAction({
      storage: this.storage,
      request: asked,
      title,
      details,
      appName,
      now: this.now(),
      ...(cvcCard ? { cvc: { cardId: cvcCard, required: true, baseline } } : {}),
      ...(request.op === 'browser_pay' ? { ttlMs: BROWSER_PAY_TTL_MS } : {})
    });
    return viewAction(action);
  }

  private async proposeBundle(record: KeyRecord, appName: string, steps: SpendRequest[]) {
    if (steps.length < 2 || steps.length > MAX_BUNDLE_STEPS) {
      throw new MoneyError({
        code: 'invalid_input',
        message: `A bundle has 2 to ${MAX_BUNDLE_STEPS} steps.`,
        hint: 'Use the spending tool itself for a single spend.'
      });
    }
    const described = [];
    for (const [i, step] of steps.entries()) {
      // Cash a deposit earlier in the bundle brings in isn't there yet.
      const funded = step.op === 'pm_buy' && steps.slice(0, i).some((s) => s.op === 'pm_deposit');
      described.push(await this.describeSpend(record, step, { skipCashCheck: funded }));
    }
    const titles = described.map((d) => d.title);
    const action = await proposeAction<ApprovedRequest>({
      storage: this.storage,
      request: { op: 'bundle', steps, titles },
      title: titles.join(', then '),
      details: described.flatMap((d, i) => [
        { label: `Step ${i + 1}`, value: d.title },
        ...d.details.map((x) => ({ label: `${i + 1}. ${x.label}`, value: x.value }))
      ]),
      appName,
      now: this.now()
    });
    return viewAction(action);
  }

  // A spend in the owner's words, after the checks that can be made now.
  private async describeSpend(
    record: KeyRecord,
    request: SpendRequest,
    opts: { skipCashCheck?: boolean } = {}
  ): Promise<{ title: string; details: { label: string; value: string }[] }> {
    let title: string;
    let details: { label: string; value: string }[];
    if (request.op.startsWith('pm_')) await this.requireOpenAllowance();
    if (request.op === 'send') {
      const { chainId, token, to, amount } = this.resolveSend(record, request);
      await checkTransfer({ chainId, token: token.address, amount, deps: await this.deps(record) });
      title = `Send ${request.amount} ${token.symbol}`;
      details = [
        { label: 'To', value: to },
        { label: 'Network', value: chainLabel(chainId) }
      ];
    } else if (request.op === 'pm_deposit') {
      await requireHeld({ symbol: 'USDC', amount: request.usd }, await this.deps(record));
      title = `Move $${request.usd} to Polymarket`;
      details = [
        { label: 'From', value: 'USDC on Polygon, from the allowance' },
        { label: 'Note', value: 'Money on Polymarket is outside the allowance' }
      ];
    } else if (request.op === 'pm_buy') {
      const { ownerRegion, usd } = request;
      if (!opts.skipCashCheck) {
        await this.withPmLease(record, async () =>
          pmCheckBuy({ usd }, await this.pmDeps(record, ownerRegion))
        );
      }
      title = `Predict "${request.outcome}" with $${request.usd} on Polymarket`;
      details = [
        { label: 'Market', value: request.market },
        ...(request.limitPrice !== undefined
          ? [{ label: 'Limit price', value: String(request.limitPrice) }]
          : request.maxPrice !== undefined
            ? [{ label: 'Pay at most', value: `${request.maxPrice} a share` }]
            : [])
      ];
    } else if (request.op === 'pm_sell') {
      title = `Sell ${request.shares} "${request.outcome}" shares on Polymarket`;
      details = [
        { label: 'Market', value: request.market },
        request.limitPrice !== undefined
          ? { label: 'Limit price', value: `${request.limitPrice} a share` }
          : {
              label: 'Sell for at least',
              value:
                request.minPrice !== undefined
                  ? `${request.minPrice} a share`
                  : 'No minimum: sells at the market price'
            }
      ];
    } else if (request.op === 'earn_deposit') {
      const { vault, amount } = await depositCall(
        { ...request, wallet: getAddress(record.wallet) },
        this.earnDeps()
      );
      await requireHeld({ symbol: vault.asset.symbol, amount }, await this.deps(record));
      title = `Deposit ${amount} ${vault.asset.symbol} to earn about ${vault.apy}% a year`;
      details = [
        { label: 'Vault', value: `${vault.name} (${vault.address})` },
        { label: 'Network', value: vault.chain },
        { label: 'Rate today', value: `${vault.apy}% a year, not fixed` }
      ];
    } else if (request.op === 'browser_pay') {
      title = `Pay ${formatMoney(request.totalMinor, request.currency)} at ${request.storeName}`;
      details = [
        { label: 'Store', value: request.origin },
        ...(request.summary
          ? [{ label: 'As shown by the store', value: request.summary.slice(0, 400) }]
          : []),
        { label: 'The agent says it is for', value: request.description },
        { label: 'Total', value: formatMoney(request.totalMinor, request.currency) },
        { label: 'Card', value: `${request.card.brand} ••••${request.card.last4}` },
        ...(request.cvcRequired && request.card.id
          ? [{ label: 'Security code', value: 'Entered by you below, used for this payment only' }]
          : []),
        ...(request.agentToken
          ? [
              {
                label: 'Paid with',
                value:
                  "The card's Mastercard agent token: a one-time code is made when you approve, and the store sees the token's number, not your card's"
              }
            ]
          : []),
        { label: 'Card details go only to', value: request.paymentHosts.join(', ') },
        { label: 'Note', value: 'Paid once. Never retried.' }
      ];
    } else if (request.op === 'pay_service') {
      title = `Pay up to $${request.maxUsd} for a web service`;
      details = [
        { label: 'Service', value: new URL(request.url).hostname },
        {
          label: 'Request',
          value: `${(request.method ?? 'GET').toUpperCase()} ${request.url}`.slice(0, 200)
        }
      ];
    } else {
      const trade = await this.storage.get<TradeRecord>(`trade:${request.intentId}`);
      if (!trade || trade.state !== 'quoted') {
        throw new MoneyError({
          code: 'quote_not_found',
          message: `No open quote ${request.intentId} on this connection.`,
          hint: 'Quote again with swap_quote.'
        });
      }
      const view = describeTrade(trade) as {
        from: { amount: string; token: string; chain: string };
        to: { expected: string; minimum: string; token: string; chain: string };
        usd: { fees: number };
      };
      title = `Swap ${view.from.amount} ${view.from.token} for about ${Number(view.to.expected).toPrecision(4)} ${view.to.token}`;
      details = [
        { label: 'From', value: `${view.from.amount} ${view.from.token} on ${view.from.chain}` },
        { label: 'At least', value: `${view.to.minimum} ${view.to.token} on ${view.to.chain}` },
        { label: 'Fees', value: `$${view.usd.fees.toFixed(2)}` }
      ];
    }
    return { title, details };
  }

  // --- Polymarket -----------------------------------------------------------------

  // Trades and x402 payments are signed with keys the allowance's sessions don't
  // cover, so its end is checked here, again right before each goes out.
  // Cancelling, redeeming and withdrawing stay open: they bring money back.
  private async requireOpenAllowance(): Promise<void> {
    const approved = await this.storage.get<Approved>('approved');
    if (!approved || (await this.storage.get('revoked'))) throw NOT_CONNECTED();
    if (Date.parse(approved.plan.expiresAt) <= this.now().getTime()) {
      throw new MoneyError({
        code: 'session_expired',
        message: "This connection's allowance has ended.",
        hint: 'Ask the owner to connect again from this app.'
      });
    }
  }

  private async polymarket(
    record: KeyRecord,
    req: Extract<KeyRequest, { op: `pm_${string}` }>
  ): Promise<unknown> {
    switch (req.op) {
      case 'pm_account':
        return pmAccount(await this.pmDeps(record, req.ownerRegion));
      case 'pm_deposit': {
        const deps = await this.pmDeps(record, req.ownerRegion);
        await this.settleStuckDeposit(record);
        // Polymarket is funded from Polygon USDC: bridge it there first if the
        // wallet holds it elsewhere (only where the owner may use Polymarket).
        const units = /^\d+(\.\d{1,6})?$/.test(req.usd.trim()) ? tokenUnits(req.usd, 6) : 0n;
        const bridged =
          units >= 2_000_000n && ownerAccess(deps.ownerRegion) === 'open'
            ? await ensureOn(await this.deps(record), {
                chainId: 137,
                symbol: 'USDC',
                amount: units
              })
            : null;
        const result = await pmDeposit({ usd: req.usd }, deps);
        return bridged ? { bridged, ...(result as object) } : result;
      }
      case 'pm_buy': {
        const { op: _op, wallet: _w, ownerRegion, ...p } = req;
        return pmBuy(p, await this.pmDeps(record, ownerRegion));
      }
      case 'pm_sell': {
        const { op: _op, wallet: _w, ownerRegion, ...p } = req;
        return pmSell(p, await this.pmDeps(record, ownerRegion));
      }
      case 'pm_cancel': {
        const { op: _op, wallet: _w, ownerRegion, ...p } = req;
        return pmCancel(p, await this.pmDeps(record, ownerRegion));
      }
      case 'pm_redeem':
        return pmRedeem(await this.pmDeps(record, req.ownerRegion));
      case 'pm_withdraw':
        return pmWithdraw({ usd: req.usd }, await this.pmDeps(record, req.ownerRegion));
      default:
        throw new MoneyError({ code: 'invalid_input', message: `Unknown request ${req.op}.` });
    }
  }

  // The wallet's object: its Polymarket account lives there, for every connection.
  private walletObject(wallet: string): (req: WalletStoreRequest) => Promise<KeyResponse> {
    if (this.walletStore) return this.walletStore(wallet);
    if (!this.env.AGENT_KEYS) throw new Error('AGENT_KEYS is not bound');
    const call = agentKey(this.env.AGENT_KEYS, `wallet:${wallet.toLowerCase()}`);
    return (req) => call(req as unknown as KeyRequest);
  }

  private async walletCall<T>(wallet: string, req: WalletStoreRequest): Promise<T> {
    const res = await this.walletObject(wallet)(req);
    if (!res.ok) {
      throw new MoneyError({
        code: res.error.code,
        message: res.error.error,
        hint: res.error.hint
      });
    }
    return res.value as T;
  }

  // One connection at a time uses the wallet's Polymarket account.
  private async withPmLease<T>(record: KeyRecord, fn: () => Promise<T>): Promise<T> {
    const holder = record.credentialId;
    const held = await this.walletCall<boolean>(record.wallet, {
      op: 'wstore_lease',
      holder,
      until: this.now().getTime() + PM_LEASE_MS
    });
    if (!held) {
      throw new MoneyError({
        code: 'rate_limited',
        message: 'Another connection to this wallet is using Polymarket right now.',
        hint: 'Try again in a minute.'
      });
    }
    try {
      return await fn();
    } finally {
      await this.walletCall(record.wallet, { op: 'wstore_release', holder }).catch(() => {});
    }
  }

  // Only the wallet's object answers these: never a connection's own.
  private async walletStoreOp(req: WalletStoreRequest): Promise<unknown> {
    if (await this.storage.get('record')) {
      throw new MoneyError({ code: 'invalid_input', message: 'Not a wallet store.' });
    }
    const name = (n: string) => `w:${n}`;
    switch (req.op) {
      case 'wstore_get':
        return (await this.storage.get<string>(name(req.name))) ?? null;
      case 'wstore_put':
        await this.storage.put(name(req.name), req.value);
        return true;
      case 'wstore_put_new': {
        const existing = await this.storage.get<string>(name(req.name));
        if (existing) return existing;
        await this.storage.put(name(req.name), req.value);
        return req.value;
      }
      case 'wstore_lease': {
        const lease = await this.storage.get<{ holder: string; until: number }>('lease');
        if (lease && lease.holder !== req.holder && lease.until > this.now().getTime()) {
          return false;
        }
        await this.storage.put('lease', { holder: req.holder, until: req.until });
        return true;
      }
      case 'wstore_release': {
        const lease = await this.storage.get<{ holder: string; until: number }>('lease');
        if (lease?.holder === req.holder) await this.storage.put('lease', null);
        return true;
      }
    }
  }

  // --- earning ------------------------------------------------------------------

  private earnDeps(): EarnDeps {
    return {
      trailsKey: this.env.TRAILS_API_KEY ?? '',
      rpcUrl: (id: number) => rpcUrl(id, this.env.INDEXER_ACCESS_KEY),
      ...this.earnOverrides
    };
  }

  // Through Trails, paid with the key like a trade: from whichever covered
  // chain holds the stablecoin, into the vault, the shares minted to the wallet.
  private async earnDeposit(record: KeyRecord, req: Extract<KeyRequest, { op: 'earn_deposit' }>) {
    const { vault, amount, call } = await depositCall(
      { vault: req.vault, amount: req.amount, chain: req.chain, wallet: getAddress(record.wallet) },
      this.earnDeps()
    );
    const deps = await this.deps(record);
    const { trade } = await quoteSwap(
      {
        from: vault.asset.symbol,
        to: vault.asset.symbol,
        toAmount: amount,
        toChain: String(vault.chainId),
        call
      },
      deps
    );
    const done = await executeSwap(deps, trade.intentId, { send: true });
    const deposit = { amount, token: vault.asset.symbol, vault: vault.name, chain: vault.chain };
    if (done.state === 'completed') {
      return {
        deposited: deposit,
        rateToday: `${vault.apy}% a year, not fixed`,
        ...describeTrade(done)
      };
    }
    // Not deposited (yet): say so, with where the money is.
    return {
      notDeposited: deposit,
      next:
        done.state === 'refunded'
          ? "The vault didn't take it, so Trails sent the stablecoin back to the wallet."
          : done.state === 'failed'
            ? 'It failed; check the wallet before trying again.'
            : `Still on its way: check with swap_status and intent_id ${done.intentId}.`,
      ...describeTrade(done)
    };
  }

  // --- the key -------------------------------------------------------------------

  private sealer(): Promise<CryptoKey> {
    if (!this.env.CREDENTIALS_KEY) throw new Error('CREDENTIALS_KEY is not set');
    this.sealingKey ??= deriveKey(this.env.CREDENTIALS_KEY);
    return this.sealingKey;
  }

  private async privateKey(): Promise<Uint8Array | null> {
    const sealed = await this.storage.get<string>('key');
    return sealed
      ? unhex(await openSealed<string>(await this.sealer(), 'agent-key', sealed))
      : null;
  }

  private publishableKey(): string {
    return publishableKey(this.env);
  }

  private client(key: Uint8Array): RemoteAccessClient {
    if (this.clientFor) return this.clientFor(key);
    return new RemoteAccessClient({
      publishableKey: this.publishableKey(),
      credentialSigner: new StoredNonceSigner(key, {
        get: async () => BigInt((await this.storage.get<string>('nonce')) ?? '0'),
        put: (nonce) => this.storage.put('nonce', nonce.toString())
      })
    });
  }

  private async register(req: Extract<KeyRequest, { op: 'register' }>): Promise<KeyRecord> {
    const existing = await this.storage.get<KeyRecord>('record');
    if (existing) {
      throw new MoneyError({ code: 'invalid_input', message: 'This key is already registered.' });
    }
    const key = crypto.getRandomValues(new Uint8Array(32));
    await this.storage.put('key', await seal(await this.sealer(), 'agent-key', hex(key)));
    const lifetimeSeconds = req.days * 86_400 + LIFETIME_MARGIN_SECONDS;
    const { credentialId } = await this.client(key).registerCredential({
      lifetimeSeconds,
      metadata: {
        appName: `Open Money Agent (${req.appName})`.slice(0, 100),
        appUrl: APP_URL,
        appLogoUrl: APP_LOGO_URL,
        custom: { app: 'open-money-agent-mcp' }
      }
    });
    const now = this.now();
    const record: KeyRecord = {
      wallet: req.wallet.toLowerCase(),
      credentialId,
      registeredAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + lifetimeSeconds * 1000).toISOString()
    };
    await this.storage.put('record', record);
    return record;
  }

  // Reads the sessions the owner just approved back through the key, checks
  // each is exactly what was planned, and checks gas sponsorship on Polygon.
  // Returns the chains kept; the worker revokes the rest as the owner.
  private async approve(
    record: KeyRecord,
    planJson: PlanJson,
    approved: ApprovedChain[]
  ): Promise<{ kept: ApprovedChain[]; dropped: { chainId: number; reason: string }[] }> {
    const key = await this.privateKey();
    if (!key) throw NOT_CONNECTED();
    const client = this.client(key);
    const plan = planFromJson(planJson);
    const listed = await client.listSessions();
    const kept: ApprovedChain[] = [];
    const dropped: { chainId: number; reason: string }[] = [];
    for (const chain of approved) {
      const planned = plan.chains.find((c) => c.chainId === chain.chainId);
      const session = listed.find((s) => s.sessionId === chain.sessionId);
      if (
        !planned ||
        !session ||
        !sessionMatchesPlan({ session, planned, expiresAt: plan.expiresAt })
      ) {
        dropped.push({
          chainId: chain.chainId,
          reason: "the approved session didn't match the plan"
        });
        continue;
      }
      if (chain.chainId === 137) {
        const token = (planned.grants.find((g) => g.kind === 'usd') ?? planned.grants[0]).token;
        const probe = await probeSponsorship({
          client,
          walletId: chain.walletId,
          sessionId: chain.sessionId,
          chainId: chain.chainId,
          token,
          walletAddress: record.wallet
        });
        if (probe.sponsored === false) {
          dropped.push({ chainId: chain.chainId, reason: "OMS doesn't sponsor gas there" });
          continue;
        }
      }
      kept.push(chain);
    }
    const approvedPlan: Approved = {
      plan: {
        ...planJson,
        chains: planJson.chains
          .map((c) => {
            const ok = kept.find((k) => k.chainId === c.chainId);
            return ok ? { ...c, sessionId: ok.sessionId, walletId: ok.walletId } : null;
          })
          .filter((c) => c !== null)
      },
      approvedAt: this.now().toISOString()
    };
    if (kept.length > 0) await this.storage.put('approved', approvedPlan);
    return { kept, dropped };
  }

  private async revoke(record: KeyRecord): Promise<{ revoked: boolean }> {
    await this.storage.put('revoked', true);
    let revoked = Date.parse(record.expiresAt) <= this.now().getTime();
    if (!revoked) {
      try {
        const key = await this.privateKey();
        if (key) {
          await this.client(key).revokeCredential({ credentialId: record.credentialId });
          revoked = true;
        }
      } catch (error) {
        // 401: OMS no longer accepts the key, so it has no access left.
        revoked = httpStatus(error) === 401;
      }
    }
    if (revoked) await this.storage.deleteAll();
    return { revoked };
  }

  // --- spending -------------------------------------------------------------------

  private async deps(record: KeyRecord): Promise<TradeDeps> {
    const key = await this.privateKey();
    if (!key) throw NOT_CONNECTED();
    const storage = this.storage;
    const { TrailsApi } = await import('@0xtrails/api');
    const trails = new TrailsApi(this.env.TRAILS_API_KEY ?? '');
    // Balances through the OMS indexer, the same reads the CLI makes. Its
    // client needs no sign-in; the signer here is a throwaway.
    const indexer = () =>
      new OMSWallet({
        publishableKey: this.publishableKey(),
        storage: memoryStorage(),
        credentialSigner: new EthereumPrivateKeyCredentialSigner(
          crypto.getRandomValues(new Uint8Array(32))
        )
      }).indexer;
    const engine: EngineDeps = {
      store: {
        approved: async () => {
          const approved = await storage.get<Approved>('approved');
          // A spend already running stops before its next transfer.
          return approved && !(await storage.get('revoked'))
            ? { plan: planFromJson(approved.plan), approvedAt: approved.approvedAt }
            : null;
        },
        transfers: async () =>
          [...(await storage.list<TransferRecord>({ prefix: 'transfer:' })).values()].sort((a, b) =>
            a.createdAt.localeCompare(b.createdAt)
          ),
        putTransfer: (r) => storage.put(`transfer:${r.id}`, r)
      },
      client: this.client(key),
      walletAddress: getAddress(record.wallet),
      keyExpiresAt: record.expiresAt,
      balanceOf: async ({ chainId, token }) => {
        const network = findNetworkById(chainId);
        if (!network) return 0n;
        const res = await indexer().getBalances({
          walletAddress: record.wallet,
          networks: [network],
          contractAddresses: [token]
        });
        const entry = res.balances.find(
          (b) => b.contractAddress.toLowerCase() === token.toLowerCase()
        );
        return entry ? BigInt(entry.balance) : 0n;
      },
      usdPrice: async ({ chainId, token }) => {
        try {
          const res = await trails.getTokenPrices({ tokens: [{ chainId, tokenAddress: token }] });
          const price = res.tokenPrices?.[0]?.priceUsd;
          return typeof price === 'number' && price > 0 ? price : undefined;
        } catch {
          return undefined;
        }
      },
      sleep: this.sleep,
      now: this.now,
      rpcUrl: (chainId) => rpcUrl(chainId, this.env.INDEXER_ACCESS_KEY)
    };
    return {
      ...engine,
      trails,
      trades: {
        trade: async (id) => (await storage.get<TradeRecord>(`trade:${id}`)) ?? null,
        putTrade: (t) => storage.put(`trade:${t.intentId}`, t),
        trades: async () => [...(await storage.list<TradeRecord>({ prefix: 'trade:' })).values()]
      },
      ...this.tradeDeps
    };
  }

  // The connection's x402 signer: its own key, made on first use.
  private async x402Deps(record: KeyRecord) {
    const sealer = await this.sealer();
    const storage = this.storage;
    return {
      ...(await this.deps(record)),
      signerKey: async (): Promise<`0x${string}`> => {
        const sealed = await storage.get<string>('x402-key');
        if (sealed) return `0x${await openSealed<string>(sealer, 'x402-key', sealed)}`;
        const key = hex(crypto.getRandomValues(new Uint8Array(32)));
        await storage.put('x402-key', await seal(sealer, 'x402-key', key));
        return `0x${key}`;
      },
      ensureFunds: async ({
        chainId,
        asset,
        amount
      }: {
        chainId: number;
        asset: string;
        amount: bigint;
      }) => {
        const symbol = findSupportedToken({ chainId, address: asset })?.symbol;
        if (symbol) await ensureOn(await this.deps(record), { chainId, symbol, amount });
      },
      x402: {
        pending: async () => [
          ...(await storage.list<PendingAuthorization>({ prefix: 'x402:' })).values()
        ],
        putPending: (p: PendingAuthorization) => storage.put(`x402:${p.id}`, p)
      },
      requireOpen: () => this.requireOpenAllowance(),
      ...this.x402Overrides
    };
  }

  // Polymarket: the wallet's trading key and account, sealed in the wallet's
  // object, funded from this connection's allowance through Polymarket's bridge.
  private async pmDeps(record: KeyRecord, ownerRegion: OwnerRegion | undefined) {
    const sealer = await this.sealer();
    const wallet = record.wallet;
    const deps = await this.deps(record);
    const USDC = USDC_POLYGON;
    return {
      store: {
        get: async (name: string) => {
          const sealed = await this.walletCall<string | null>(wallet, { op: 'wstore_get', name });
          return sealed ? openSealed<string>(sealer, name, sealed) : null;
        },
        put: async (name: string, value: string) => {
          await this.walletCall(wallet, {
            op: 'wstore_put',
            name,
            value: await seal(sealer, name, value)
          });
        },
        putNew: async (name: string, value: string) =>
          openSealed<string>(
            sealer,
            name,
            await this.walletCall<string>(wallet, {
              op: 'wstore_put_new',
              name,
              value: await seal(sealer, name, value)
            })
          )
      },
      walletAddress: getAddress(record.wallet),
      ownerRegion: (await this.storage.get<OwnerRegion>('ownerRegion')) ??
        ownerRegion ?? { country: null, region: null },
      sendUsdc: async ({ to, amount }: { to: `0x${string}`; amount: bigint }) =>
        transfer({
          chainId: 137,
          token: USDC,
          to,
          amount,
          purpose: 'trade',
          ref: 'polymarket-deposit',
          deps
        }),
      usdcBalance: () => deps.balanceOf({ chainId: 137, token: USDC }),
      requireOpen: () => this.requireOpenAllowance(),
      polygonRpcUrl: rpcUrl(137, this.env.INDEXER_ACCESS_KEY),
      now: this.now,
      sleep: this.sleep,
      ...this.pmOverrides
    };
  }

  // A deposit recorded as 'sending' whose transfer never left (stopped between
  // the record and the send) would hold up every later deposit. The engine's
  // own records say: an executed transfer for it means it was sent; none, or
  // only ones that certainly moved nothing, means it can be cleared.
  private async settleStuckDeposit(record: KeyRecord): Promise<void> {
    const pm = await this.pmDeps(record, undefined);
    const raw = await pm.store.get('pm-deposit');
    if (!raw) return;
    const pending = JSON.parse(raw) as { status: string; sentAt: string; txHash: string | null };
    if (pending.status !== 'sending') return;
    const deps = await this.deps(record);
    await reconcileTransfers(deps);
    const since = Date.parse(pending.sentAt) - 60_000;
    const transfers = (await deps.store.transfers()).filter(
      (t) => t.ref === 'polymarket-deposit' && Date.parse(t.createdAt) >= since
    );
    const sent = transfers.find((t) => t.state === 'executed' && t.txHash);
    if (sent) {
      await pm.store.put(
        'pm-deposit',
        JSON.stringify({ ...pending, status: 'sent', txHash: sent.txHash })
      );
    } else if (transfers.every((t) => t.state === 'failed' && t.neverSent)) {
      await pm.store.put('pm-deposit', '');
    }
  }

  private async status(record: KeyRecord) {
    const approved = await this.storage.get<Approved>('approved');
    if (!approved) throw NOT_CONNECTED();
    const deps = await this.deps(record);
    const spent = spentUsdSince({
      transfers: await deps.store.transfers(),
      since: approved.approvedAt
    });
    const sessions = await getSessions({ deps });
    const plan = planFromJson(approved.plan);
    return {
      allowanceUsd: plan.allowanceUsd,
      spentUsd: spent,
      remainingUsd: Math.max(0, Math.round((plan.allowanceUsd - spent) * 100) / 100),
      expiresAt: plan.expiresAt,
      expired: Date.parse(plan.expiresAt) <= this.now().getTime(),
      chains: plan.chains.map((chain) => ({
        chain: chainLabel(chain.chainId),
        tokens: chain.grants.map((g) => g.symbol),
        active: sessions.some((s) => s.chainId === chain.chainId && !s.expired)
      }))
    };
  }

  private resolveSend(record: KeyRecord, req: Omit<Extract<KeyRequest, { op: 'send' }>, 'wallet'>) {
    const chainId = req.chain ? parseChain(req.chain) : 137;
    if (chainId === undefined) {
      throw new MoneyError({ code: 'invalid_input', message: `Unknown chain: ${req.chain}.` });
    }
    const token =
      resolveSupportedSymbol({ chainId, symbol: req.token }) ??
      (isAddress(req.token) ? findSupportedToken({ chainId, address: req.token }) : undefined);
    if (!token) {
      throw new MoneyError({
        code: 'not_covered',
        message: `${req.token} on ${chainLabel(chainId)} isn't one of the tokens this connection can send.`
      });
    }
    if (!isAddress(req.to)) {
      throw new MoneyError({
        code: 'invalid_input',
        message: `Not an address: "${req.to}". Give a 0x address.`
      });
    }
    const to: Address = getAddress(req.to);
    if (to.toLowerCase() === record.wallet) {
      throw new MoneyError({ code: 'invalid_input', message: "That's this wallet's own address." });
    }
    return { chainId, token, to, amount: tokenUnits(req.amount, token.decimals) };
  }

  private async send(record: KeyRecord, req: Extract<KeyRequest, { op: 'send' }>) {
    const { chainId, token, to, amount } = this.resolveSend(record, req);
    const deps = await this.deps(record);
    const bridged =
      token.kind === 'usd' ? await ensureOn(deps, { chainId, symbol: token.symbol, amount }) : null;
    const result = await transfer({
      chainId,
      token: token.address,
      to,
      amount,
      purpose: 'send',
      deps
    });
    const network = findNetworkById(chainId);
    return {
      sent: { amount: req.amount, token: token.symbol, chain: chainLabel(chainId), to },
      ...(bridged ? { bridged } : {}),
      usd: result.usd,
      txHash: result.txHash,
      ...(network
        ? { explorerUrl: `${network.explorerUrl.replace(/\/+$/, '')}/tx/${result.txHash}` }
        : {})
    };
  }
}

function memoryStorage() {
  const data = new Map<string, string>();
  return {
    get: (k: string) => data.get(k) ?? null,
    set: (k: string, v: string) => void data.set(k, v),
    delete: (k: string) => void data.delete(k)
  };
}

/** A connection's key, by the id kept in its grant. */
export function agentKey(ns: DurableObjectNamespace, keyId: string) {
  const stub = ns.get(ns.idFromName(keyId));
  return async (req: KeyRequest): Promise<KeyResponse> => {
    const res = await stub.fetch('https://agent-key/', {
      method: 'POST',
      body: JSON.stringify(req)
    });
    if (!res.ok) throw new Error(`agent key answered ${res.status}`);
    return (await res.json()) as KeyResponse;
  };
}
