"use client";

import type { SignInProvider } from "@open-inspect/shared/sign-in-provider";
import { useEffect, useRef, useState } from "react";
import { signIn } from "@/lib/auth-session";
import { Button } from "@/components/ui/button";
import { ErrorBanner } from "@/components/ui/error-banner";
import { GitHubIcon, GoogleIcon, KeyIcon } from "@/components/ui/icons";

const PROVIDER_PRESENTATION = {
  github: {
    label: "GitHub",
    icon: GitHubIcon,
    variant: "primary",
  },
  google: {
    label: "Google",
    icon: GoogleIcon,
    variant: "outline",
  },
  teleport: {
    label: "Teleport",
    icon: KeyIcon,
    variant: "primary",
  },
} as const satisfies Record<
  SignInProvider,
  {
    label: string;
    icon: typeof GitHubIcon;
    variant: "primary" | "outline";
  }
>;

export function SignInProviderButtons({
  providers,
  returnTo,
}: {
  providers: readonly SignInProvider[];
  /** A same-origin path to return to once signed in; the home page when omitted. */
  returnTo?: string;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const autoSignInStarted = useRef(false);

  async function handleSignIn(provider: SignInProvider) {
    setError(null);
    setPending(true);
    try {
      await signIn(provider, returnTo);
    } catch {
      setError("Could not start sign in. Please try again.");
      setPending(false);
    }
  }

  // Behind Teleport App Access the person is already authenticated; when
  // Teleport is the only way in, sign in at once. The button stays as a retry.
  const onlyTeleport = providers.length === 1 && providers[0] === "teleport";
  useEffect(() => {
    if (!onlyTeleport || autoSignInStarted.current) return;
    autoSignInStarted.current = true;
    void handleSignIn("teleport");
    // handleSignIn is recreated each render; the ref keeps this to one attempt.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onlyTeleport]);

  return (
    <div className="flex flex-col items-stretch gap-3" aria-busy={pending}>
      {error && <ErrorBanner role="alert">{error}</ErrorBanner>}
      {pending && (
        <p role="status" className="sr-only">
          Starting sign in
        </p>
      )}
      {providers.map((provider) => {
        const presentation = PROVIDER_PRESENTATION[provider];
        const Icon = presentation.icon;
        return (
          <Button
            key={provider}
            type="button"
            variant={presentation.variant}
            className="gap-2 px-6 py-3"
            disabled={pending}
            onClick={() => void handleSignIn(provider)}
          >
            <Icon className="w-5 h-5" />
            Sign in with {presentation.label}
          </Button>
        );
      })}
    </div>
  );
}
