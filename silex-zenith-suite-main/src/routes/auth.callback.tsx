import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { getSupabaseBrowserClient, sanitizeRedirectPath } from "@/lib/supabase";
import { acceptWorkspaceInvitationFn } from "@/lib/server-functions/workspaces";
import { Loader2 } from "lucide-react";

export const Route = createFileRoute("/auth/callback")({
  server: {
    handlers: {
      GET: async ({ request, next }) => {
        const { handleAuthCallbackGet } = await import("@/lib/supabase/auth-callback-handler");
        const response = await handleAuthCallbackGet(request);
        return response ?? next();
      },
    },
  },
  component: AuthCallback,
});

function AuthCallback() {
  const navigate = useNavigate();
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    async function handleAuthCallback() {
      try {
        const supabase = getSupabaseBrowserClient();
        const urlParams = new URLSearchParams(window.location.search);
        const hash = window.location.hash.startsWith("#")
          ? window.location.hash.substring(1)
          : window.location.hash;
        const hashParams = new URLSearchParams(hash);

        const rawRedirect = urlParams.get("redirect") || hashParams.get("redirect");
        const nextRedirect = sanitizeRedirectPath(rawRedirect, "/app");
        const inviteToken =
          urlParams.get("invite_token") ||
          urlParams.get("invitation") ||
          hashParams.get("invite_token") ||
          hashParams.get("invitation") ||
          undefined;

        const redirectToAuthWithError = (errCode: string, message: string) => {
          navigate({
            to: "/auth",
            search: {
              error: errCode,
              error_description: message,
              ...(nextRedirect !== "/app" ? { redirect: nextRedirect } : {}),
              ...(inviteToken ? { invite_token: inviteToken } : {}),
            } as any,
            replace: true,
          });
        };

        // Check for error parameters in query or hash (e.g. user cancelled OAuth consent)
        const callbackError =
          urlParams.get("error_description") ||
          urlParams.get("error") ||
          hashParams.get("error_description") ||
          hashParams.get("error");

        if (callbackError) {
          console.error("[SILEX Auth Callback Error]", callbackError);
          setErrorMsg(callbackError);
          redirectToAuthWithError(
            urlParams.get("error") || hashParams.get("error") || "oauth_error",
            callbackError,
          );
          return;
        }

        const code = urlParams.get("code");

        if (code) {
          const { data: existingSession } = await supabase.auth.getSession();
          if (!existingSession.session) {
            const { error } = await supabase.auth.exchangeCodeForSession(code);
            if (error) {
              console.error("[SILEX Auth Callback Error]", error);
              setErrorMsg(error.message);
              redirectToAuthWithError(error.code || "exchange_failed", error.message);
              return;
            }
          }
        } else {
          // Handle hash-based token callbacks (implicit grant / email confirmation links)
          const accessToken = hashParams.get("access_token");
          const refreshToken = hashParams.get("refresh_token");
          if (accessToken && refreshToken) {
            const { error } = await supabase.auth.setSession({
              access_token: accessToken,
              refresh_token: refreshToken,
            });
            if (error) {
              console.error("[SILEX Auth Callback Set Session Error]", error);
              setErrorMsg(error.message);
              redirectToAuthWithError(error.code || "session_error", error.message);
              return;
            }
          }
        }

        // Verify session state
        const { data } = await supabase.auth.getSession();
        if (data.session) {
          // Auto-accept any pending workspace invitation matching token or user email
          try {
            const acceptRes = await acceptWorkspaceInvitationFn({
              data: { inviteToken },
            });
            if (acceptRes?.acceptedCount > 0 && typeof window !== "undefined") {
              window.dispatchEvent(new CustomEvent("silex_workspace_updated"));
            }
          } catch (inviteErr) {
            console.warn("[SILEX Invite Auto-Accept Notice]", inviteErr);
          }

          navigate({ to: nextRedirect as any, replace: true });
        } else {
          navigate({ to: "/auth", replace: true });
        }
      } catch (err) {
        console.error("[SILEX Auth Callback Exception]", err);
        setErrorMsg(err instanceof Error ? err.message : "Authentication failed");
      }
    }

    handleAuthCallback();
  }, [navigate]);

  return (
    <div className="flex min-h-screen items-center justify-center bg-background px-4">
      <div className="max-w-md text-center stagger">
        {errorMsg ? (
          <div className="rounded-2xl border border-destructive/40 bg-destructive/10 p-6 text-destructive">
            <h2 className="text-lg font-semibold">Authentication Failed</h2>
            <p className="mt-2 text-sm opacity-90">{errorMsg}</p>
            <button
              onClick={() => navigate({ to: "/auth", replace: true })}
              className="mt-4 rounded-xl bg-primary px-4 py-2 text-xs font-medium text-primary-foreground hover:bg-primary/90 transition"
            >
              Return to Sign in
            </button>
          </div>
        ) : (
          <div className="flex flex-col items-center gap-3">
            <Loader2 className="h-8 w-8 animate-spin text-primary" />
            <p className="text-sm font-medium text-muted-foreground">Completing authentication…</p>
          </div>
        )}
      </div>
    </div>
  );
}
