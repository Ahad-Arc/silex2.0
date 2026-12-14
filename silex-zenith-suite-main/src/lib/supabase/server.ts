import { createServerClient, type CookieOptions } from "@supabase/ssr";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { getCookies, setCookie, getRequestHeader } from "@tanstack/react-start/server";
import { getSupabaseEnv } from "./config";
import { getServerSecret } from "@/lib/server-env";
import { getRequestContext } from "@/lib/request-context";
import { parseUrlSafe } from "@/lib/url-utils";

if (typeof globalThis !== "undefined") {
  (globalThis as unknown as { __silex_getRequestHeader?: unknown }).__silex_getRequestHeader = getRequestHeader;
}

export interface CookieAdapter {
  getAll: () => Array<{ name: string; value: string }>;
  setAll?: (
    cookiesToSet: Array<{
      name: string;
      value: string;
      options: CookieOptions;
    }>,
  ) => void;
}

function createCappedRequestFetch(maxRetries = 1): typeof fetch {
  const localAttempts = new Map<string, number>();

  return async (input, init) => {
    const method = (
      init?.method ||
      (typeof Request !== "undefined" && input instanceof Request ? input.method : "GET")
    ).toUpperCase();
    const rawUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const key = `${method}:${rawUrl.split("?")[0]}`;

    const reqCtx = getRequestContext();
    const counter = reqCtx?.fetchAttemptCounts ?? localAttempts;
    const count = (counter.get(key) ?? 0) + 1;
    counter.set(key, count);

    if (count > maxRetries + 1) {
      throw new Error(
        `SUBREQUEST_CAP_EXCEEDED: Aborted excessive retry loop (${count} attempts) to ${rawUrl.split("?")[0]}.`,
      );
    }

    return fetch(input, init);
  };
}

/**
 * Creates or retrieves a request-scoped server-side Supabase client for SSR & server functions.
 * Uses @supabase/ssr with custom or standard cookie adapters and caps retry subrequests.
 */
export function createSupabaseServerClient(cookieAdapter?: CookieAdapter) {
  const reqCtx = !cookieAdapter ? getRequestContext() : undefined;
  if (reqCtx?.supabaseClient) {
    return reqCtx.supabaseClient as ReturnType<typeof createServerClient>;
  }

  const { supabaseUrl, supabaseAnonKey } = getSupabaseEnv();
  if (!supabaseUrl || !supabaseAnonKey) {
    throw new Error(
      "[SILEX Supabase] Missing required Supabase environment variables: VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY must be provided.",
    );
  }
  const parsedSupabaseUrl = parseUrlSafe(supabaseUrl);
  if (!parsedSupabaseUrl || (parsedSupabaseUrl.protocol !== "https:" && parsedSupabaseUrl.protocol !== "http:")) {
    throw new Error(
      `[SILEX Supabase] Configured SUPABASE_URL is invalid ("${supabaseUrl}"). Verify secret formatting without surrounding quotes.`,
    );
  }

  // Check if an incoming Authorization header was provided
  let authHeader: string | undefined;
  try {
    const raw = getRequestHeader("authorization");
    if (raw) authHeader = raw;
  } catch {
    // Outside of active Start server request context
  }

  const client = createServerClient(supabaseUrl, supabaseAnonKey, {
    global: {
      fetch: createCappedRequestFetch(1),
      ...(authHeader ? { headers: { Authorization: authHeader } } : {}),
    },
    cookies: {
      getAll() {
        if (cookieAdapter) {
          return cookieAdapter.getAll();
        }
        const ambient = (globalThis as unknown as { __silex_cookie_adapter?: CookieAdapter })
          ?.__silex_cookie_adapter;
        if (ambient) {
          return ambient.getAll();
        }
        try {
          const cookies = getCookies();
          if (cookies) {
            return Object.entries(cookies).map(([name, value]) => ({
              name,
              value: value ?? "",
            }));
          }
        } catch {
          // Outside of active Start server request context (e.g. CLI, tests, build)
        }
        return [];
      },
      setAll(cookiesToSet) {
        if (cookieAdapter?.setAll) {
          try {
            cookieAdapter.setAll(cookiesToSet);
          } catch {
            // Ignored if called from a read-only context
          }
          return;
        }
        const ambient = (globalThis as unknown as { __silex_cookie_adapter?: CookieAdapter })
          ?.__silex_cookie_adapter;
        if (ambient?.setAll) {
          try {
            ambient.setAll(cookiesToSet);
          } catch {
            // Ignored
          }
          return;
        }
        try {
          for (const { name, value, options } of cookiesToSet) {
            setCookie(name, value, options);
          }
        } catch {
          // Outside of active Start server request context
        }
      },
    },
  });

  if (reqCtx) {
    reqCtx.supabaseClient = client;
  }

  return client;
}

/**
 * Lazily initializes a server-only Supabase Admin client using `SUPABASE_SERVICE_ROLE_KEY`.
 * Resolves secrets per-request from Cloudflare Worker `env` or `process.env`.
 * Returns null if `SUPABASE_URL` or `SUPABASE_SERVICE_ROLE_KEY` is unconfigured.
 */
export function createSupabaseAdminClient(): SupabaseClient | null {
  if (typeof window !== "undefined") {
    throw new Error(
      "[SILEX Security Guard] createSupabaseAdminClient must NEVER be invoked in browser context.",
    );
  }

  const { supabaseUrl } = getSupabaseEnv();
  const resolvedUrl = supabaseUrl || getServerSecret("SUPABASE_URL");
  const serviceRoleKey = getServerSecret("SUPABASE_SERVICE_ROLE_KEY");

  if (!resolvedUrl || !serviceRoleKey) {
    return null;
  }

  const parsedAdminUrl = parseUrlSafe(resolvedUrl);
  if (!parsedAdminUrl || (parsedAdminUrl.protocol !== "https:" && parsedAdminUrl.protocol !== "http:")) {
    throw new Error(
      `[SILEX Supabase Admin] Configured SUPABASE_URL is invalid. Verify secret formatting.`,
    );
  }

  return createClient(parsedAdminUrl.origin, serviceRoleKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
  });
}

export const getSupabaseAdminClient = createSupabaseAdminClient;
