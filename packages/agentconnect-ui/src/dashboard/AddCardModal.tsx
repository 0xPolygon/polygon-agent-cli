import { CreditCard } from 'lucide-react';
import { useState } from 'react';

import { Button, Label, Spinner } from '@polygonlabs/design-system';

import type { CollectConfig } from './cards-api.js';

import { ModalShell } from '../components/ModalShell.js';
import { useVgsCollect } from '../hooks/useVgsCollect.js';
import { saveCard } from './cards-api.js';
import { canSaveCard } from './cards.js';

interface AddCardModalProps {
  collect: CollectConfig;
  wallet: string;
  onSaved: () => void;
  onClose: () => void;
}

const MOUNTS = {
  holder: '#vgs-card-holder',
  number: '#vgs-card-number',
  expiry: '#vgs-card-expiry',
  cvc: '#vgs-card-cvc'
};

// Matches the design system's Input; VGS renders each field in its own iframe, which
// keeps the browser's 300x150 default size unless it is told to fill the box.
const FIELD_BOX =
  'h-10 rounded-xl border border-border-input bg-white px-3 [&_iframe]:block [&_iframe]:size-full';

export function AddCardModal({ collect, wallet, onSaved, onClose }: AddCardModalProps) {
  const { status, states, createCard } = useVgsCollect({ connection: collect, mounts: MOUNTS });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      // The card goes browser to VGS; the worker is told only the id.
      await saveCard(await createCard(wallet));
      onSaved();
    } catch (e) {
      const detail = e instanceof Error && e.message ? e.message : 'Try again.';
      setError(`We couldn't save this card. Nothing was charged. ${detail}`);
      setSaving(false);
    }
  };

  const field = (label: string, id: string) => (
    <div className="flex flex-col gap-1.5">
      <Label className="text-sm font-medium">{label}</Label>
      <div id={id} className={FIELD_BOX} />
    </div>
  );

  return (
    <ModalShell
      icon={CreditCard}
      title="Add a card"
      description="Your card details go straight to our card vault. We never see them."
      onClose={onClose}
      action={
        <div className="flex flex-col gap-2">
          {error && (
            <span role="alert" className="text-sm text-destructive">
              {error}
            </span>
          )}
          <Button
            type="button"
            size="lg"
            disabled={saving || status !== 'ready' || !canSaveCard(states)}
            onClick={() => void save()}
            className="w-full justify-center"
          >
            {saving ? <Spinner /> : 'Save'}
          </Button>
        </div>
      }
    >
      {status === 'failed' && (
        <span className="text-sm text-destructive">
          The card form couldn't load. Close this and try again in a moment.
        </span>
      )}
      {field('Name on card', 'vgs-card-holder')}
      {field('Card number', 'vgs-card-number')}
      {field('Expiry', 'vgs-card-expiry')}
      {field('CVC (optional)', 'vgs-card-cvc')}
    </ModalShell>
  );
}
