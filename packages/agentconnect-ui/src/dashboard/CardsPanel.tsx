import { Plus } from 'lucide-react';
import { useEffect, useState } from 'react';

import { RadioGroup, Skeleton, useToast } from '@polygonlabs/design-system';

import type { Card, CollectConfig } from './cards-api.js';

import { StatusBanner } from '../components/StatusBanner.js';
import { AddCardModal } from './AddCardModal.js';
import { CardRow } from './CardRow.js';
import { fetchCards, removeCard, setDefaultCard } from './cards-api.js';
import { RemoveCardModal } from './RemoveCardModal.js';

interface CardsPanelProps {
  wallet: string;
}

const message = (e: unknown) =>
  e instanceof Error ? e.message : 'Something went wrong. Try again.';

/** The owner's saved payment cards, with the default one marked. */
export function CardsPanel({ wallet }: CardsPanelProps) {
  // Loaded on mount: switching tabs unmounts the panel, so a copy held higher up would go stale.
  const [cards, setCards] = useState<Card[] | null>(null);
  const [collect, setCollect] = useState<CollectConfig | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<Card | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const toast = useToast();

  useEffect(() => {
    let live = true;
    fetchCards().then(
      (s) => {
        if (!live) return;
        if (s.state === 'ready') {
          setCards(s.cards);
          setCollect(s.collect);
        } else {
          setLoadFailed(true);
        }
      },
      () => live && setLoadFailed(true)
    );
    return () => {
      live = false;
    };
  }, []);

  const run = async (fn: () => Promise<Card[]>, onFail: (m: string) => void) => {
    setBusy(true);
    setError(null);
    try {
      setCards(await fn());
      return true;
    } catch (e) {
      onFail(message(e));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const makeDefault = (id: string) => void run(() => setDefaultCard(id), setError);

  const confirmRemove = async (card: Card) => {
    const ok = await run(() => removeCard(card.id), setError);
    if (ok) setRemoving(null);
  };

  const saved = async () => {
    setAdding(false);
    toast.add({ title: 'Card saved', type: 'success', timeout: 2200 });
    await run(async () => {
      const latest = await fetchCards();
      return latest.state === 'ready' ? latest.cards : (cards ?? []);
    }, setError);
  };

  if (loadFailed) {
    return <span className="text-sm text-destructive">Couldn't load your cards.</span>;
  }
  if (!cards || !collect) {
    return (
      <div className="flex flex-col gap-2">
        <Skeleton className="h-10 w-full rounded-xl" />
        <Skeleton className="h-10 w-full rounded-xl" />
      </div>
    );
  }

  const current = cards.find((c) => c.default)?.id ?? '';

  return (
    <div className="flex flex-col gap-2">
      <div className="mb-3">
        <StatusBanner>
          Save a card so your agent can ask to pay with it. Every purchase needs your approval
          first, and you can remove a card at any time.
        </StatusBanner>
      </div>
      <RadioGroup
        value={current}
        onValueChange={(v) => typeof v === 'string' && v !== current && makeDefault(v)}
        className="flex flex-col gap-2"
      >
        {cards.map((c) => (
          <CardRow key={c.id} card={c} busy={busy} onRemove={() => setRemoving(c)} />
        ))}
      </RadioGroup>
      <button
        type="button"
        onClick={() => setAdding(true)}
        className="flex h-10 items-center justify-between rounded-xl border border-dashed border-border-input px-3 text-sm text-muted hover:text-primary"
      >
        Add a card
        <Plus className="size-4" aria-hidden />
      </button>
      <span className="text-xs text-muted">
        Card network verification (Visa, Mastercard) is coming soon.
      </span>
      {error && !removing && <span className="text-sm text-destructive">{error}</span>}
      {adding && (
        <AddCardModal
          collect={collect}
          wallet={wallet}
          onSaved={() => void saved()}
          onClose={() => setAdding(false)}
        />
      )}
      {removing && (
        <RemoveCardModal
          card={removing}
          removing={busy}
          error={error}
          onConfirm={() => void confirmRemove(removing)}
          onClose={() => {
            setRemoving(null);
            setError(null);
          }}
        />
      )}
    </div>
  );
}
