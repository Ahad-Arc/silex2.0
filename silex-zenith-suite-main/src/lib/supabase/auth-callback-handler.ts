import {
  parseCookieHeader,
  serializeCookieHeader,
  type CookieOptions,
} from "@supabase/ssr";
import { getDb } from "@/db";
import { initCloudflareWorkersEnv } from "@/lib/server-env";
import { acceptPendingInvitationsCore } from "@/lib/server-functions/workspaces-invitations.server";
import { sanitizeRedirectPath } from "./protected-route";
import { createSupabaseServerClient, type CookieAdapter } from "./server";
import { ensureAppUserFromAuth } from "./server-context";

interface PendingCookie {
  name: string;
  value: string;
  options: CookieOptions;
}

export function parseRequestCookies(
  cookieHeader: string | null,
): Array<{ name: string; value: string }> {
  if (!cookieHeader) return [];
  return parseCookieHeader(cookieHeader).map((c) => ({
    name: c.name,
    value: c.value ?? "",
  }));
}

export function serializeSetCookieHeader(
  name: string,
  value: string,
  options: CookieOptions = {},
): string {
  return serializeCookieHeader(name, value, {
    path: "/",
    ...options,
  });
}

function buildLoginErrorRedirectUrl(
  origin: string,
  errorCode: string,
  errorDescription: string,
  extra?: { redirect?: string | null; inviteToken?: string | null },
): string {
  const target = new URL("/auth", origin);
  target.searchParams.set("error", errorCode || "oauth_error");
  target.searchParams.set("error_description", errorDescription);
  if (extra?.redirect && extra.redirect !== "/app") {
    target.searchParams.set("redirect", extra.redirect);
  }
  if (extra?.inviteToken) {
    target.searchParams.set("invite_token", extra.inviteToken);
  }
  return target.toString();
}

function createRedirectWithCookies(
  location: string,
  cookies: Iterable<PendingCookie>,
  isHttps: boolean,
): Response {
  const headers = new Headers({
    Location: location,
    "Cache-Control": "private, no-cache, no-store, must-revalidate, max-age=0",
  });
  for (const c of cookies) {
    const safeOptions: CookieOptions = {
      path: "/",
      sameSite: "lax",
      httpOnly: false,
      ...c.options,
      ...(c.options?.secure && !isHttps ? { secure: false } : {}),
    };
    headers.append("Set-Cookie", serializeSetCookieHeader(c.name, c.value, safeOptions));
  }
  return new Response(null, { status: 302, headers });
}

async function autoAcceptPendingInvitesBestEffort(
  authUser: Parameters<typeof ensureAppUserFromAuth>[0],
  inviteToken?: string,
) {
  try {
    const database = getDb();
    if (!database) return;

    const appUser = await ensureAppUserFromAuth(authUser, database);
    await acceptPendingInvitationsCore({
      database,
      userId: appUser.id,
      email: appUser.email || authUser.email || "",
      inviteToken,
    });
  } catch (err) {
    console.warn("[SILEX Auth Callback Invite Notice]", err);
  }
}

/**
 * Handles OAuth / PKCE callback GET requests (`?code=...` or `?error=...`) on the server,
 * exchanging the code for a session and attaching Supabase auth cookies to the 302 redirect.
 * Returns `null` when no query `code` or `error` is present so client-side hash fragment
 * callbacks (`#access_token=...` / `#error=...`) can render normally.
 */
export async function handleAuthCallbackGet(request: Request): Promise<Response | null> {
  const url = new URL(request.url);
  const isHttps = url.protocol === "https:";
  const rawRedirect = url.searchParams.get("redirect") || url.searchParams.get("redirectTo");
  const nextRedirect = sanitizeRedirectPath(rawRedirect, "/app");
  const inviteToken =
    url.searchParams.get("invite_token") || url.searchParams.get("invitation") || undefined;

  const queryError = url.searchParams.get("error");
  const queryErrorDescription = url.searchParams.get("error_description");
  if (queryError || queryErrorDescription) {
    const message = queryErrorDescription || queryError || "Authentication failed.";
    return createRedirectWithCookies(
      buildLoginErrorRedirectUrl(url.origin, queryError || "oauth_error", message, {
        redirect: nextRedirect,
        inviteToken,
      }),
      [],
      isHttps,
    );
  }

  const code = url.searchParams.get("code");
  if (!code) {
    return null;
  }

  await initCloudflareWorkersEnv();

  // Maintain a mutable cookie jar so intermediate PKCE cleanup + session writes stay consistent
  const cookieJar = new Map<string, string>();
  for (const c of parseRequestCookies(request.headers.get("cookie"))) {
    cookieJar.set(c.name, c.value);
  }
  const pendingCookies = new Map<string, PendingCookie>();

  const cookieAdapter: CookieAdapter = {
    getAll: () => Array.from(cookieJar.entries(), ([name, value]) => ({ name, value })),
    setAll: (cookiesToSet) => {
      for (const item of cookiesToSet) {
        if (item.options?.maxAge === 0 || item.value === "") {
          cookieJar.delete(item.name);
        } else {
          cookieJar.set(item.name, item.value);
        }
        pendingCookies.set(`${item.name}:${item.options?.domain ?? ""}`, item);
      }
    },
  };

  try {
    const supabase = createSupabaseServerClient(cookieAdapter);
    const { data, error } = await supabase.auth.exchangeCodeForSession(code);

    if (error || !data?.session) {
      const errMsg = error?.message || "Failed to complete OAuth sign-in.";
      return createRedirectWithCookies(
        buildLoginErrorRedirectUrl(url.origin, error?.code || "exchange_failed", errMsg, {
          redirect: nextRedirect,
          inviteToken,
        }),
        pendingCookies.values(),
        isHttps,
      );
    }

    if (data.user) {
      await autoAcceptPendingInvitesBestEffort(data.user, inviteToken);
    }

    const destination = new URL(nextRedirect, url.origin).toString();
    return createRedirectWithCookies(destination, pendingCookies.values(), isHttps);
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : "Authentication failed";
    return createRedirectWithCookies(
      buildLoginErrorRedirectUrl(url.origin, "callback_exception", errMsg, {
        redirect: nextRedirect,
        inviteToken,
      }),
      pendingCookies.values(),
      isHttps,
    );
  }
}
