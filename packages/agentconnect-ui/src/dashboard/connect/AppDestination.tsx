interface AppDestinationProps {
  localAgent: boolean;
  // The website access goes to, when the app isn't on this computer.
  host: string | null;
}

/** Where access really goes. The app picked its own name, so the name proves nothing. */
export function AppDestination({ localAgent, host }: AppDestinationProps) {
  return (
    <p className="m-0 text-sm leading-snug text-muted">
      {host ? (
        <>
          Access goes to <span className="font-bold break-all text-primary">{host}</span>. Apps
          choose their own name, so only continue if you know this site.
        </>
      ) : localAgent ? (
        <>
          Access goes to an app on <span className="font-bold text-primary">this computer</span>.
          Only continue if you just started this yourself.
        </>
      ) : (
        "We can't tell where access goes. Don't continue unless you just started this yourself."
      )}
    </p>
  );
}
