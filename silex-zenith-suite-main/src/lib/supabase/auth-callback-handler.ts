import type { CookieOptions } from "@supabase/ssr";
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
  const result: Array<{ name: string; value: string }> = [];
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex <= 0) continue;
    const name = trimmed.slice(0, eqIndex).trim();
    const rawValue = trimmed.slice(eqIndex + 1).trim();
    let value = rawValue;
    try {
      value = decodeURIComponent(rawValue);
    } catch {
      // Keep raw value if not valid percent-encoding
    }
    result.push({ name, value });
  }
  return result;
}

export function serializeSetCookieHeader(
  name: string,
  value: string,
  options: CookieOptions = {},
): string {
  const segments = [`${name}=${encodeURIComponent(value)}`];
  segments.push(`Path=${options.path || "/"}`);

  if (typeof options.maxAge === "number") {
    segments.push(`Max-Age=${Math.floor(options.maxAge)}`);
  }
  if (options.expires instanceof Date && !Number.isNaN(options.expires.getTime())) {
    segments.push(`Expires=${options.expires.toUTCString()}`);
  }
  if (options.domain) {
    segments.push(`Domain=${options.domain}`);
  }
  if (options.sameSite) {
    const s =
      options.sameSite === true
        ? "Strict"
        : typeof options.sameSite === "string"
          ? options.sameSite.charAt(0).toUpperCase() + options.sameSite.slice(1).toLowerCase()
          : "";
    if (s) segments.push(`SameSite=${s}`);
  }
  if (options.secure) {
    segments.push("Secure");
  }
  if (options.httpOnly) {
    segments.push("HttpOnly");
  }
  return segments.join("; ");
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

function createRedirectWithCookies(location: string, cookies: PendingCookie[]): Response {
  const headers = new Headers({
    Location: location,
    "Cache-Control": "private, no-cache, no-store, must-revalidate, max-age=0",
  });
  for (const c of cookies) {
    headers.append("Set-Cookie", serializeSetCookieHeader(c.name, c.value, c.options));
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
    );
  }

  const code = url.searchParams.get("code");
  if (!code) {
    return null;
  }

  await initCloudflareWorkersEnv();

  const requestCookies = parseRequestCookies(request.headers.get("cookie"));
  const pendingCookies: PendingCookie[] = [];

  const cookieAdapter: CookieAdapter = {
    getAll: () => requestCookies,
    setAll: (cookiesToSet) => {
      pendingCookies.push(...cookiesToSet);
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
        pendingCookies,
      );
    }

    if (data.user) {
      await autoAcceptPendingInvitesBestEffort(data.user, inviteToken);
    }

    const destination = new URL(nextRedirect, url.origin).toString();
    return createRedirectWithCookies(destination, pendingCookies);
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : "Authentication failed";
    return createRedirectWithCookies(
      buildLoginErrorRedirectUrl(url.origin, "callback_exception", errMsg, {
        redirect: nextRedirect,
        inviteToken,
      }),
      pendingCookies,
    );
  }
}
