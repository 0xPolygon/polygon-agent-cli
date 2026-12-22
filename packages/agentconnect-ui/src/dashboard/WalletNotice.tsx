import { Button } from '@polygonlabs/design-system';

interface WalletNoticeProps {
  address: string;
  // Signed in here, but to another wallet.
  otherSession: boolean;
  onSignIn: () => void;
}

/** Above a wallet the visitor isn't signed in to: whose it is, and how to use it. */
export function WalletNotice({ address, otherSession, onSignIn }: WalletNoticeProps) {
  return (
    <div
      role="status"
      className="flex flex-col gap-3 rounded-xl bg-background-info px-4 py-3.5 text-sm text-slate-600 md:flex-row md:items-center md:justify-between"
    >
      <span className="min-w-0">
        {otherSession
          ? "This isn't the wallet you're signed in to. Viewing "
          : "You're not signed in. Viewing "}
        <span className="font-mono text-[13px] break-all">{address}</span>. To add money, sign in
        the same way you did for this wallet: Google or an email code.
      </span>
      <Button type="button" size="sm" onClick={onSignIn} className="shrink-0 justify-center">
        Sign in
      </Button>
    </div>
  );
}
