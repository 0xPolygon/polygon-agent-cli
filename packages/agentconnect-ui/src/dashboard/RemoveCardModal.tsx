import { Trash2 } from 'lucide-react';

import { Button } from '@polygonlabs/design-system';

import type { Card } from './cards-api.js';

import { ModalShell } from '../components/ModalShell.js';
import { brandLabel, masked } from './cards.js';

interface RemoveCardModalProps {
  card: Card;
  removing: boolean;
  error: string | null;
  onConfirm: () => void;
  onClose: () => void;
}

export function RemoveCardModal({
  card,
  removing,
  error,
  onConfirm,
  onClose
}: RemoveCardModalProps) {
  return (
    <ModalShell
      icon={Trash2}
      title="Remove this card?"
      description={`${brandLabel(card.brand)} ${masked(card.last4)} will be deleted. Your agent won't be able to pay with it.`}
      onClose={onClose}
      action={
        <div className="flex flex-col gap-2">
          {error && <span className="text-sm text-destructive">{error}</span>}
          <Button
            type="button"
            variant="destructive"
            size="lg"
            disabled={removing}
            onClick={onConfirm}
            className="w-full justify-center"
          >
            {removing ? 'Removing…' : 'Remove'}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="lg"
            disabled={removing}
            onClick={onClose}
            className="w-full justify-center"
          >
            Cancel
          </Button>
        </div>
      }
    >
      {null}
    </ModalShell>
  );
}
