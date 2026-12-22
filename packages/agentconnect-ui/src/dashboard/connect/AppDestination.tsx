import type { ReactNode } from 'react';

interface AppDestinationProps {
  clientName: string | null;
  localAgent: boolean;
  // The website access goes to, when the app isn't on this computer.
  host: string | null;
}

function destination({ clientName, localAgent, host }: AppDestinationProps): ReactNode {
  if (host) {
    return (
      <>
        Access goes to <span className="font-bold break-all text-primary">{host}</span>.{' '}
        {clientName ? `This app calls itself ${clientName}, but apps` : 'Apps'} choose their own
        name. Only continue if you know this site.
      </>
    );
  }
  if (localAgent) {
    return (
      <>
        Access goes to an app on <span className="font-bold text-primary">this computer</span>. Only
        continue if you just started this yourself.
      </>
    );
  }
  return "We can't tell where access goes. Don't continue unless you just started this yourself.";
}

/** Where access really goes. The app picked its own name, so the name proves nothing. */
export function AppDestination(props: AppDestinationProps) {
  return <p className="m-0 text-sm leading-snug text-muted">{destination(props)}</p>;
}
