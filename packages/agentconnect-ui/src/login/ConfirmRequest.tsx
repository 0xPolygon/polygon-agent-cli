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
      <LoginHeading title="Did you start this sign-in?">
        <p className="m-0 text-sm text-muted">
          Signing in gives the agent that made this link access to your wallet. It asks{' '}
          {requestSummary(context)}.
        </p>
        <p className="m-0 text-sm font-bold text-primary">
          If someone else sent you this link, don&apos;t continue. They would get the access, not
          you.
        </p>
      </LoginHeading>
      <div className="flex flex-col gap-3">
        <Button type="button" size="lg" onClick={onContinue} className="w-full justify-center">
          Yes, I started it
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
