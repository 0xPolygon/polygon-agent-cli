import { CreditCard, Trash2 } from 'lucide-react';

import { Button, Card, RadioGroupItem } from '@polygonlabs/design-system';

import type { Card as SavedCard } from './cards-api.js';

import { brandLabel, expiry, masked } from './cards.js';

interface CardRowProps {
  card: SavedCard;
  busy: boolean;
  onRemove: () => void;
}

export function CardRow({ card, busy, onRemove }: CardRowProps) {
  const name = `${brandLabel(card.brand)} ${masked(card.last4)}`;
  return (
    <Card variant="outline" className="flex items-center gap-3 h-10 rounded-xl px-3 py-0">
      <RadioGroupItem value={card.id} disabled={busy} aria-label={`Use ${name} by default`} />
      <CreditCard className="size-4 shrink-0" aria-hidden />
      <span className="flex min-w-0 flex-1 items-baseline gap-2">
        <span className="truncate text-sm font-medium">{name}</span>
        {card.expired ? (
          <span className="shrink-0 text-xs text-destructive">Expired</span>
        ) : (
          <span className="shrink-0 text-xs text-muted">
            Expires {expiry(card.expMonth, card.expYear)}
          </span>
        )}
      </span>
      <Button
        type="button"
        variant="ghost"
        iconOnly
        disabled={busy}
        aria-label={`Remove ${name}`}
        onClick={onRemove}
      >
        <Trash2 className="stroke-[1.5]" />
      </Button>
    </Card>
  );
}
