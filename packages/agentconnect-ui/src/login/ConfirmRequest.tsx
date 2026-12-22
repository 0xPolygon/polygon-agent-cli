import { Button } from '@polygonlabs/design-system';

import type { LoginContext } from './machine.js';

import { LoginHeading } from './LoginHeading.js';
import { requestSummary } from './requestSummary.js';

interface ConfirmRequestProps {
  context?: LoginContext;
  onContinue: () => void;
  onCancel: () => void;
}

/** Before any sign-in: the owner says this request is their own. */
export function ConfirmRequest({ context, onContinue, onCancel }: ConfirmRequestProps) {
  return (
    <div className="flex flex-col gap-8">
      <LoginHeading title="Did you ask for this sign-in?">
        <p className="m-0 text-sm text-muted">
          Continue only if you just started it from your terminal or your agent.{' '}
          {requestSummary(context)}
        </p>
        <p className="m-0 text-sm font-bold text-primary">
          If someone sent you this link, cancel. Signing in would give their agent access to your
          wallet.
        </p>
      </LoginHeading>
      <div className="flex flex-col gap-3">
        <Button type="button" size="lg" onClick={onContinue} className="w-full justify-center">
          Yes, I asked for it
        </Button>
        <Button
          type="button"
          variant="outline"
          size="lg"
          onClick={onCancel}
          className="w-full justify-center border-slate-500"
        >
          No, cancel
        </Button>
      </div>
    </div>
  );
}
