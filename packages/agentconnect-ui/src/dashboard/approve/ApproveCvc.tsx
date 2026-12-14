import { useEffect } from 'react';

import { Label } from '@polygonlabs/design-system';

import type { CollectConnection } from '../../hooks/useVgsCollect.js';

import { useVgsCvc } from '../../hooks/useVgsCollect.js';
import { canApproveWithCvc } from '../cards.js';

export interface CvcForm {
  // Approve opens once the code is complete; save puts it on the card at VGS.
  canApprove: boolean;
  save: (cardId: string) => Promise<void>;
}

interface ApproveCvcProps {
  connection: CollectConnection;
  tokenUrl: string;
  onChange: (form: CvcForm | null) => void;
}

const MOUNT = '#vgs-approve-cvc';

// Matches the design system's Input; the field is an iframe that must be told to fill the box.
const FIELD_BOX =
  'h-10 rounded-xl border border-border-input bg-white px-3 [&_iframe]:block [&_iframe]:size-full';

export function ApproveCvc({ connection, tokenUrl, onChange }: ApproveCvcProps) {
  const { status, states, updateCard } = useVgsCvc({ connection, mount: MOUNT, tokenUrl });
  const canApprove = status === 'ready' && canApproveWithCvc(states);

  useEffect(() => {
    onChange({ canApprove, save: updateCard });
    return () => onChange(null);
  }, [canApprove, status]);

  return (
    <div className="flex flex-col gap-1.5">
      <Label className="text-sm font-medium">Security code (CVC)</Label>
      <div id="vgs-approve-cvc" className={FIELD_BOX} />
      <span className="text-sm text-muted">Used for this payment only. We never see it.</span>
      {status === 'failed' && (
        <span role="alert" className="text-sm text-destructive">
          We couldn't open the security code field. Try again.
        </span>
      )}
    </div>
  );
}
