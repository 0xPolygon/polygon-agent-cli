import { ArrowLeftRight, Ban, Eye, Send, TrendingUp } from 'lucide-react';
import { useEffect, useState } from 'react';
import { z } from 'zod/v4';

import { LoginShell } from '../login/LoginShell.js';
import { Ack, errorMessage, parseBody, post } from './api.js';
import { ConnectConsent } from './connect/ConnectConsent.js';
import { ConnectLoading } from './connect/ConnectLoading.js';
import { ConnectSignIn } from './connect/ConnectSignIn.js';
import { ErrorNote } from './connect/ErrorNote.js';
import { usd } from './connect/usd.js';

// Set while a Google sign-in for connecting an agent is out at the relay. The
// relay returns to the static `/login`; this tells that page whose return it is.
export const CONNECT_KEY = 'agentconnect_mcp_connect';

export function isConnectReturn(): boolean {
  try {
    return !!sessionStorage.getItem(CONNECT_KEY);
  } catch {
    return false;
  }
}

const SpendingSchema = z.looseObject({
  defaultUsd: z.number(),
  defaultDays: z.number(),
  minUsd: z.number(),
  maxUsd: z.number(),
  maxDays: z.number()
});

const EmailSchema = z
  .string()
  .nullish()
  .transform((e) => e ?? null);

const AppSchema = z.looseObject({
  // The agent runs on this machine; once allowed, the dashboard opens in front.
  localAgent: z.boolean().default(false),
  // Otherwise, the website its sign-in goes to.
  redirectHost: z.string().nullable().default(null),
  // Each spend waits for the owner's approval.
  asksEachTime: z.boolean().default(false)
});
type App = z.infer<typeof AppSchema>;

const ConsentSchema = AppSchema.extend({
  email: EmailSchema,
  // Set when the agent may move money: the allowance the owner approves.
  spending: SpendingSchema.optional()
});
type Consent = z.infer<typeof ConsentSchema>;

// The connect link's own state. `spending: true` is an older worker's way of
// saying the agent asks to spend.
const ConnectInfoSchema = AppSchema.extend({
  clientName: z.string().optional(),
  signedIn: z.boolean().optional(),
  email: EmailSchema,
  spending: z.union([SpendingSchema, z.literal(true)]).optional()
});

const SEES = { icon: Eye, text: 'See your email address, balance and what you hold' };

// What the agent gets, in the owner's words.
const READ_ONLY = [SEES, { icon: Ban, text: "It can't send or withdraw your money" }];

function spendingPermissions(params: {
  allowanceUsd: number;
  days: number;
  asksEachTime: boolean;
}) {
  const { allowanceUsd, days, asksEachTime } = params;
  const period = days === 1 ? 'a day' : `${days} days`;
  const upTo = `up to ${usd(allowanceUsd)} over ${period}`;
  return [
    SEES,
    {
      icon: Send,
      text: asksEachTime
        ? `Send and pay ${upTo}, once you approve each payment`
        : `Send and pay ${upTo}, without asking you each time`
    },
    { icon: ArrowLeftRight, text: 'Swap and bridge tokens within that limit' },
    {
      icon: TrendingUp,
      text: 'Trade with everything in your Polymarket account, outside that limit'
    }
  ];
}

/** An MCP client asked for access to the agent wallet; allow or deny, the page goes back to the agent. */
export function Connect({ finishing = false }: { finishing?: boolean }) {
  const [id] = useState(() => {
    if (!finishing) return new URLSearchParams(window.location.search).get('c') ?? '';
    try {
      return sessionStorage.getItem(CONNECT_KEY) ?? '';
    } catch {
      return '';
    }
  });
  const [client, setClient] = useState<string | null>(null);
  const [app, setApp] = useState<App | null>(null);
  const [consent, setConsent] = useState<Consent | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(finishing);
  const [error, setError] = useState<string | null>(null);
  // Before sign-in: whether the agent will ask for an allowance.
  const [asksToSpend, setAsksToSpend] = useState(false);
  const [allowanceUsd, setAllowanceUsd] = useState(1000);
  const [days, setDays] = useState(30);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Something went wrong. Try again.');
    } finally {
      setBusy(false);
    }
  };
  const forgetReturn = () => {
    try {
      sessionStorage.removeItem(CONNECT_KEY);
    } catch {
      // nothing to clean up
    }
  };

  useEffect(() => {
    if (finishing) {
      void run(async () => {
        forgetReturn();
        const c = await post(
          '/api/connect/google/finish',
          { c: id, callbackUrl: window.location.href },
          ConsentSchema
        );
        window.history.replaceState(null, '', `/connect?c=${id}`);
        setConsent(c);
      });
    }
    void fetch(`/api/connect?c=${encodeURIComponent(id)}`)
      .then(async (r) => {
        const raw: unknown = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(errorMessage(raw) ?? 'Something went wrong. Try again.');
        const d = parseBody(ConnectInfoSchema, raw, 'This connect link expired.');
        setClient(d.clientName ?? 'Your agent');
        setApp(d);
        if (d.spending) setAsksToSpend(true);
        if (d.signedIn) {
          setConsent({
            email: d.email,
            localAgent: d.localAgent,
            redirectHost: d.redirectHost,
            asksEachTime: d.asksEachTime,
            ...(d.spending && d.spending !== true ? { spending: d.spending } : {})
          });
        }
      })
      .catch((e: Error) => setError(e.message))
      .finally(() => setLoaded(true));
    // Runs once, on load.
  }, []);

  const decide = (allow: boolean) => {
    // A local agent's own page only says it's done, so the dashboard comes
    // next. A new tab has to open now, while the click still allows one.
    const local = allow && consent?.localAgent === true;
    const home = local ? window.open('', '_blank') : null;
    return run(async () => {
      try {
        const { redirectTo } = await post(
          '/api/connect/decide',
          { c: id, allow, ...(allow && consent?.spending ? { allowanceUsd, days } : {}) },
          z.looseObject({ redirectTo: z.string() })
        );
        if (!local || redirectTo.startsWith('http')) {
          // This tab hands the agent its sign-in, behind the dashboard.
          home?.location.assign('/');
          window.location.assign(redirectTo);
          return;
        }
        // An app link opens the agent and leaves this page here: go home.
        home?.close();
        window.location.assign(redirectTo);
        setTimeout(() => window.location.assign('/'), 1500);
      } catch (e) {
        home?.close();
        throw e;
      }
    });
  };

  const name = client ?? 'Your agent';
  const midName = name === 'Your agent' ? 'your agent' : name;
  const spending = consent?.spending;
  const permissions = spending
    ? spendingPermissions({ allowanceUsd, days, asksEachTime: consent.asksEachTime })
    : READ_ONLY;
  const amountValid =
    !spending ||
    (Number.isFinite(allowanceUsd) &&
      allowanceUsd >= spending.minUsd &&
      allowanceUsd <= spending.maxUsd);

  // Once the consent screen knows the limits, start from its defaults.
  useEffect(() => {
    if (!spending) return;
    setAllowanceUsd(spending.defaultUsd);
    setDays(spending.defaultDays);
  }, [spending?.defaultUsd, spending?.defaultDays]);

  return (
    <LoginShell>
      {consent ? (
        <ConnectConsent
          name={name}
          midName={midName}
          email={consent.email}
          app={consent}
          permissions={permissions}
          spending={spending}
          allowanceUsd={allowanceUsd}
          days={days}
          busy={busy}
          amountValid={amountValid}
          setAllowanceUsd={setAllowanceUsd}
          setDays={setDays}
          onDecide={(allow) => void decide(allow)}
        />
      ) : (busy && finishing) || !loaded ? (
        <ConnectLoading finishing={finishing} />
      ) : (
        <ConnectSignIn
          midName={midName}
          app={app}
          asksToSpend={asksToSpend}
          sent={sent}
          email={email}
          code={code}
          busy={busy}
          setEmail={setEmail}
          setCode={setCode}
          onEmailSubmit={(e) => {
            e.preventDefault();
            void run(async () => {
              await post('/api/connect/email/start', { c: id, email: email.trim() }, Ack);
              setSent(true);
            });
          }}
          onCodeSubmit={(e) => {
            e.preventDefault();
            void run(async () =>
              setConsent(
                await post('/api/connect/email/finish', { c: id, code: code.trim() }, ConsentSchema)
              )
            );
          }}
          onGoogle={() =>
            void run(async () => {
              const { url } = await post(
                '/api/connect/google/start',
                { c: id },
                z.looseObject({ url: z.string() })
              );
              sessionStorage.setItem(CONNECT_KEY, id);
              window.location.assign(url);
            })
          }
        />
      )}

      {error && <ErrorNote>{error}</ErrorNote>}
    </LoginShell>
  );
}
