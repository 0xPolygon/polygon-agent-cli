import { useEffect, useRef, useState } from 'react';

import type { FieldStates, SaveFailure } from '../dashboard/cards.js';

import { fetchCollectToken, fetchCvcToken } from '../dashboard/cards-api.js';
import {
  createdCardId,
  CVC_SAVE_FAILED,
  cvcSaveFailure,
  fieldsFailure,
  vaultFailure
} from '../dashboard/cards.js';

// Pinned: the form API differs between major versions.
const SCRIPT_URL = 'https://js.verygoodvault.com/vgs-collect/4.0.2/vgs-collect.js';

interface CollectFieldOptions {
  placeholder?: string;
  ariaLabel?: string;
  validations?: string[];
  css?: Record<string, string | Record<string, string>>;
}

// Only what this site calls; the rest of the library is left untyped on purpose.
interface CollectForm {
  cardholderNameField(selector: string, options?: CollectFieldOptions): unknown;
  cardNumberField(selector: string, options?: CollectFieldOptions): unknown;
  cardExpirationDateField(selector: string, options?: CollectFieldOptions): unknown;
  cardCVCField(selector: string, options?: CollectFieldOptions): unknown;
  createCard(
    payload: { data: { cardholder: object }; meta: Record<string, string> },
    onResponse: (status: number, body: unknown) => void,
    onInvalidFields: (fields: unknown) => void
  ): unknown;
  // Needs the cards:update scope; resolves with the vault's HTTP reply ({ status, data }).
  updateCard(options: { cardId: string }): Promise<unknown>;
}

interface SessionOptions {
  vaultId: string;
  env: string;
  formId: string;
  authHandler: () => Promise<string>;
  stateCallback: (state: FieldStates) => void;
}

declare global {
  interface Window {
    VGSCollect?: { session(options: SessionOptions): Promise<CollectForm> };
  }
}

let scriptLoad: Promise<void> | null = null;

function loadScript(): Promise<void> {
  scriptLoad ??= new Promise<void>((resolve, reject) => {
    const el = document.createElement('script');
    el.src = SCRIPT_URL;
    el.async = true;
    el.onload = () => resolve();
    el.onerror = () => {
      scriptLoad = null;
      el.remove();
      reject(new Error('The card form could not be loaded.'));
    };
    document.head.appendChild(el);
  });
  return scriptLoad;
}

export interface CollectMounts {
  holder: string;
  number: string;
  expiry: string;
  cvc: string;
}

export interface CollectConnection {
  vaultId: string;
  environment: string;
}

// Each field is an iframe from VGS, so the page's stylesheet and fonts don't reach the input:
// `inherit` resolves to the iframe's own default (a serif), and the app font has to be loaded again inside it.
const FIELD_CSS = {
  'font-family': '"Fustat", ui-sans-serif, system-ui, sans-serif',
  'font-size': '14px',
  color: '#0f172a',
  '&::placeholder': { color: '#94a3b8' },
  '@font-face': {
    'font-family': 'Fustat',
    'font-style': 'normal',
    'font-weight': '400',
    'font-display': 'swap',
    src: 'url(https://fonts.gstatic.com/s/fustat/v4/NaPZcZ_aHO9Iy5tLSPJCgSm1ZA.woff2) format("woff2")'
  }
};

// Collect's own CVC rules include `required`, which fails the whole save when it is left empty.
const OPTIONAL_CVC = ['/^(\\d{3,4})?$/'];

async function openSession({
  connection,
  authHandler,
  stateCallback
}: {
  connection: CollectConnection;
  authHandler: () => Promise<string>;
  stateCallback: (state: FieldStates) => void;
}): Promise<CollectForm> {
  await loadScript();
  const collect = window.VGSCollect;
  if (!collect) throw new Error('The card form could not be loaded.');
  return collect.session({
    vaultId: connection.vaultId,
    env: connection.environment,
    formId: 'default',
    authHandler,
    stateCallback
  });
}

/** Mounts VGS Collect's hosted fields, so card details go from the browser to VGS and never through us. */
export function useVgsCollect({
  connection,
  mounts
}: {
  connection: CollectConnection;
  mounts: CollectMounts;
}) {
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [states, setStates] = useState<FieldStates>({});
  const formRef = useRef<CollectForm | null>(null);

  useEffect(() => {
    let cancelled = false;
    const nodes = Object.values(mounts).map((s) => document.querySelector(s));
    void (async () => {
      try {
        const form = await openSession({
          connection,
          authHandler: () => fetchCollectToken().then((t) => t.accessToken),
          stateCallback: (s) => !cancelled && setStates({ ...s })
        });
        if (cancelled) return;
        // Placeholders are format hints only: the labels sit above the boxes.
        const options = { css: FIELD_CSS };
        form.cardholderNameField(mounts.holder, {
          ...options,
          placeholder: '',
          ariaLabel: 'Name on card'
        });
        form.cardNumberField(mounts.number, { ...options, placeholder: '1234 1234 1234 1234' });
        form.cardExpirationDateField(mounts.expiry, { ...options, placeholder: 'MM / YY' });
        form.cardCVCField(mounts.cvc, {
          ...options,
          placeholder: '123',
          validations: OPTIONAL_CVC
        });
        formRef.current = form;
        setStatus('ready');
      } catch (e) {
        console.warn(e);
        if (!cancelled) setStatus('failed');
      }
    })();
    return () => {
      cancelled = true;
      formRef.current = null;
      nodes.forEach((n) => n?.replaceChildren());
    };
  }, [connection.vaultId, connection.environment]);

  /** Resolves to the VGS card id; a failure carries VGS's status and codes, never card data. */
  const createCard = (wallet: string): Promise<string> =>
    new Promise((resolve, reject) => {
      const form = formRef.current;
      if (!form) return reject(new Error('The card form is not ready.'));
      const fail = ({ message, detail }: SaveFailure) => {
        console.warn('VGS Collect did not create the card', detail);
        reject(new Error(message));
      };
      const pending = form.createCard(
        { data: { cardholder: {} }, meta: { owner_wallet: wallet } },
        // Every HTTP reply lands here, errors included.
        (status, body) => {
          const id = createdCardId(status, body);
          if (id) resolve(id);
          else fail(vaultFailure(status, body));
        },
        (fields) => fail(fieldsFailure(fields))
      );
      // Collect also returns a promise that rejects on invalid fields; the callbacks above already handle it.
      void Promise.resolve(pending).catch(() => undefined);
    });

  return { status, states, createCard };
}

/**
 * Mounts one security code field on the approval page. The code goes from the
 * browser to VGS as an update of the saved card; this site never sees it.
 */
export function useVgsCvc({
  connection,
  mount,
  tokenUrl
}: {
  connection: CollectConnection;
  mount: string;
  tokenUrl: string;
}) {
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [states, setStates] = useState<FieldStates>({});
  const formRef = useRef<CollectForm | null>(null);

  useEffect(() => {
    let cancelled = false;
    const node = document.querySelector(mount);
    void (async () => {
      try {
        const form = await openSession({
          connection,
          authHandler: () => fetchCvcToken(tokenUrl),
          stateCallback: (s) => !cancelled && setStates({ ...s })
        });
        if (cancelled) return;
        // Collect's own CVC rules include `required`, which is what this field needs.
        form.cardCVCField(mount, {
          css: FIELD_CSS,
          placeholder: '123',
          ariaLabel: 'Security code'
        });
        formRef.current = form;
        setStatus('ready');
      } catch (e) {
        console.warn(e);
        if (!cancelled) setStatus('failed');
      }
    })();
    return () => {
      cancelled = true;
      formRef.current = null;
      node?.replaceChildren();
    };
  }, [connection.vaultId, connection.environment, tokenUrl]);

  /** Resolves once VGS has the new code on the card; a failure carries words for the owner, no card data. */
  const updateCard = async (cardId: string): Promise<void> => {
    const form = formRef.current;
    if (!form) throw new Error('The security code field is not ready.');
    let reply: unknown;
    try {
      reply = await form.updateCard({ cardId });
    } catch (e) {
      console.warn('VGS Collect did not update the card', e);
      throw new Error(CVC_SAVE_FAILED);
    }
    const failure = cvcSaveFailure(reply);
    if (failure) throw new Error(failure);
  };

  return { status, states, updateCard };
}
