import { useEffect, useState } from 'react';
import { z } from 'zod/v4';

import type { CvcForm } from './approve/ApproveCvc.js';

import { LoginHeading } from '../login/LoginHeading.js';
import { LoginShell } from '../login/LoginShell.js';
import { Ack, errorMessage, parseBody, post } from './api.js';
import { ApproveActions } from './approve/ApproveActions.js';
import { ApproveCodeForm } from './approve/ApproveCodeForm.js';
import { ApproveCvc } from './approve/ApproveCvc.js';
import { ApproveEmailForm } from './approve/ApproveEmailForm.js';
import { ApproveLoading } from './approve/ApproveLoading.js';
import { ApproveRequest } from './approve/ApproveRequest.js';
import { ApproveResign } from './approve/ApproveResign.js';
import { ApproveResult } from './approve/ApproveResult.js';
import { ApproveRunning } from './approve/ApproveRunning.js';
import { ErrorNote } from './connect/ErrorNote.js';
import { currentSession } from './signin.js';

// Set while a Google sign-in for an approval is out at the relay: the sign-in
// id and the approval page to come back to.
export const APPROVE_KEY = 'agentconnect_approve';

export function isApproveReturn(): boolean {
  try {
    return !!sessionStorage.getItem(APPROVE_KEY);
  } catch {
    return false;
  }
}

// Signing in on the approval page: keeps the owner signed in to their wallet
// until they answer, since some requests run from it.
function ApproveSignIn({ base, onSignedIn }: { base: string; onSignedIn: (c: string) => void }) {
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [c, setC] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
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
  return (
    <div className="flex flex-col gap-3">
      {!c ? (
        <ApproveEmailForm
          email={email}
          busy={busy}
          setEmail={setEmail}
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => {
              setC(
                (
                  await post(
                    `${base}/signin/email/start`,
                    { email: email.trim() },
                    z.looseObject({ c: z.string() })
                  )
                ).c
              );
            });
          }}
          onGoogle={() =>
            void run(async () => {
              const r = await post(
                `${base}/signin/google/start`,
                {},
                z.looseObject({ c: z.string(), url: z.string() })
              );
              sessionStorage.setItem(
                APPROVE_KEY,
                JSON.stringify({
                  c: r.c,
                  path: window.location.pathname + window.location.search
                })
              );
              window.location.assign(r.url);
            })
          }
        />
      ) : (
        <ApproveCodeForm
          email={email}
          code={code}
          busy={busy}
          setCode={setCode}
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => {
              await post(`${base}/signin/email/finish`, { c, code: code.trim() }, Ack);
              onSignedIn(c);
            });
          }}
        />
      )}
      {error && <ErrorNote>{error}</ErrorNote>}
    </div>
  );
}

const ActionSchema = z.looseObject({
  actionId: z.string(),
  status: z.enum(['pending', 'running', 'done', 'failed', 'declined', 'expired']),
  title: z.string(),
  details: z.array(z.looseObject({ label: z.string(), value: z.string() })),
  appName: z.string(),
  expiresAt: z.string(),
  // It runs from the owner's wallet: approving needs a sign-in on this page.
  ownerSignIn: z.boolean().optional(),
  // A card payment that needs a security code: the card to put it on, and the vault to save it to.
  cvc: z
    .looseObject({
      cardId: z.string(),
      collect: z.looseObject({ vaultId: z.string(), environment: z.string() })
    })
    .optional(),
  error: z.looseObject({ error: z.string(), code: z.string().optional() }).optional(),
  // A card payment's outcome line (order number, the store's message).
  result: z.looseObject({ message: z.string().optional() }).optional().catch(undefined)
});
export type Action = z.infer<typeof ActionSchema>;

/** Approving answers at once and the action runs in the background; the page follows it to a result. */
export function Approve({ finishing = false }: { finishing?: boolean }) {
  const [returning] = useState(() => {
    if (!finishing) return null;
    try {
      const r = JSON.parse(sessionStorage.getItem(APPROVE_KEY) ?? 'null') as {
        c: string;
        path: string;
      } | null;
      sessionStorage.removeItem(APPROVE_KEY);
      return r;
    } catch {
      return null;
    }
  });
  const params = new URLSearchParams(
    returning ? new URL(returning.path, window.location.origin).search : window.location.search
  );
  const path = `/api/actions/${encodeURIComponent(params.get('k') ?? '')}/${encodeURIComponent(params.get('a') ?? '')}`;
  const [signedIn, setSignedIn] = useState<boolean | null>(null);
  // The sign-in on this page, kept for approving.
  const [c, setC] = useState<string | null>(null);
  const [action, setAction] = useState<Action | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The security code field, once mounted.
  const [cvcForm, setCvcForm] = useState<CvcForm | null>(null);

  const load = async () => {
    const res = await fetch(path);
    const data: unknown = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(errorMessage(data) ?? 'This request was not found.');
    setAction(parseBody(ActionSchema, data, 'This request was not found.'));
  };

  useEffect(() => {
    void (async () => {
      if (returning) {
        try {
          await post(
            `${path}/signin/google/finish`,
            { c: returning.c, callbackUrl: window.location.href },
            Ack
          );
          setC(returning.c);
        } catch (e) {
          setError(e instanceof Error ? e.message : 'That sign-in did not work.');
        }
        window.history.replaceState(null, '', returning.path);
      }
      const s = await currentSession();
      setSignedIn(!!s);
      if (s) await load().catch((e: Error) => setError(e.message));
    })();
    // Runs once, on load.
  }, []);

  // Follows a running action to its result.
  useEffect(() => {
    if (action?.status !== 'running') return;
    const timer = setTimeout(() => void load().catch(() => {}), 2000);
    return () => clearTimeout(timer);
  }, [action]);

  const signedInHere = async (id: string) => {
    setC(id);
    setSignedIn(true);
    await load().catch((e: Error) => setError(e.message));
  };

  const decide = async (approve: boolean) => {
    setBusy(true);
    setError(null);
    try {
      // The code goes browser to VGS first; the worker is only told it was entered.
      const cvcCardId = approve ? action?.cvc?.cardId : undefined;
      if (cvcCardId) {
        if (!cvcForm) throw new Error('The security code field is not ready.');
        await cvcForm.save(cvcCardId);
      }
      const res = await fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          approve,
          ...(cvcCardId ? { cvcEntered: true } : {}),
          ...(c ? { c } : {})
        })
      });
      const data: unknown = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(errorMessage(data) ?? 'Something went wrong. Try again.');
      setAction(parseBody(ActionSchema, data));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Something went wrong. Try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <LoginShell>
      {signedIn === false ? (
        <>
          <LoginHeading title="Sign in to review your agent's request" />
          <ApproveSignIn base={path} onSignedIn={(id) => void signedInHere(id)} />
        </>
      ) : !action ? (
        <ApproveLoading error={error} />
      ) : (
        <>
          <ApproveRequest action={action} />
          {action.status === 'pending' && action.ownerSignIn && !c ? (
            <ApproveResign busy={busy} onDecline={() => void decide(false)}>
              <ApproveSignIn base={path} onSignedIn={(id) => setC(id)} />
            </ApproveResign>
          ) : action.status === 'pending' ? (
            <>
              {action.cvc && (
                <ApproveCvc
                  connection={action.cvc.collect}
                  tokenUrl={`${path}/cvc-token`}
                  onChange={setCvcForm}
                />
              )}
              <ApproveActions
                busy={busy}
                canApprove={!action.cvc || !!cvcForm?.canApprove}
                onDecide={(approve) => void decide(approve)}
              />
            </>
          ) : action.status === 'running' ? (
            <ApproveRunning appName={action.appName} />
          ) : (
            <ApproveResult
              status={action.status}
              appName={action.appName}
              failure={action.status === 'failed' ? action.error?.error : undefined}
              unconfirmed={action.error?.code === 'payment_unconfirmed'}
              outcome={action.status === 'done' ? action.result?.message : undefined}
            />
          )}
        </>
      )}
      {error && <ErrorNote>{error}</ErrorNote>}
    </LoginShell>
  );
}
