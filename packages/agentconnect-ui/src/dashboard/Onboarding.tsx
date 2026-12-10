import { useEffect } from 'react';

import { CARDS_RETURN_KEY, CARDS_VIEW, postSignInPath, wantsCardsView } from './cards.js';
import { SignInArt } from './SignInArt.js';
import { SignInForm } from './SignInForm.js';

interface OnboardingProps {
  finishing?: boolean;
}

function remembered(): string | null {
  try {
    return sessionStorage.getItem(CARDS_RETURN_KEY);
  } catch {
    return null;
  }
}

export function Onboarding({ finishing = false }: OnboardingProps) {
  // The add-card link works for signed-out owners too: remember it across
  // sign-in, including the Google round trip back through /login.
  useEffect(() => {
    if (!wantsCardsView(window.location.search)) return;
    try {
      sessionStorage.setItem(CARDS_RETURN_KEY, CARDS_VIEW);
    } catch {
      // Without storage the owner lands on the dashboard and opens the tab.
    }
  }, []);

  const done = () => {
    const path = postSignInPath(remembered());
    try {
      sessionStorage.removeItem(CARDS_RETURN_KEY);
    } catch {
      // Nothing to clear.
    }
    window.location.assign(path);
  };

  return (
    <div className="relative flex min-h-[100dvh] flex-col overflow-hidden bg-gradient-to-r from-purple-100 to-purple-50 text-primary md:grid md:grid-cols-2 md:overflow-visible md:bg-none md:bg-white">
      <SignInArt />
      <div className="relative flex flex-1 items-center justify-center px-4 pt-[179px] pb-4 md:min-h-[100dvh] md:py-4">
        <div className="w-full max-w-[400px]">
          <SignInForm finishing={finishing} onSignedIn={done} />
        </div>
      </div>
    </div>
  );
}
