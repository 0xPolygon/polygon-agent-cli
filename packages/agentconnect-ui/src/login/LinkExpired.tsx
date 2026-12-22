import { LoginCommand } from './LoginCommand.js';
import { LoginHeading } from './LoginHeading.js';

export function LinkExpired({ used = false }: { used?: boolean }) {
  return (
    <LoginHeading title={used ? 'This link has already been used' : 'This link has expired'}>
      <p className="m-0 text-sm text-muted">
        Run <LoginCommand /> again to get a fresh link.
      </p>
    </LoginHeading>
  );
}
