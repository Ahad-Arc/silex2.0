/**
 * SILEX 2.0 Supabase Configuration Helper
 * Safely resolves Supabase URL and Anon Key across client and server runtimes,
 * including Cloudflare Workers runtime env bindings.
 */

import { getServerSecret } from "@/lib/server-env";
import { stripWrappingQuotes } from "@/lib/url-utils";

export function getSupabaseEnv() {
  const runtimePublicEnv =
    typeof globalThis !== "undefined"
      ? (
          globalThis as {
            __SILEX_PUBLIC_ENV__?: { supabaseUrl?: string; supabaseAnonKey?: string };
          }
        ).__SILEX_PUBLIC_ENV__
      : undefined;

  // Check Vite / import.meta.env, then SSR-injected runtime public config
  let url =
    (typeof import.meta !== "undefined" && import.meta.env
      ? import.meta.env.VITE_SUPABASE_URL
      : undefined) || runtimePublicEnv?.supabaseUrl;
  let anonKey =
    (typeof import.meta !== "undefined" && import.meta.env
      ? import.meta.env.VITE_SUPABASE_ANON_KEY
      : undefined) || runtimePublicEnv?.supabaseAnonKey;

  // Fallback to Cloudflare Worker secrets or process.env
  if (!url) {
    url =
      getServerSecret("VITE_SUPABASE_URL") ||
      getServerSecret("NEXT_PUBLIC_SUPABASE_URL") ||
      getServerSecret("SUPABASE_URL");
  }
  if (!anonKey) {
    anonKey =
      getServerSecret("VITE_SUPABASE_ANON_KEY") ||
      getServerSecret("NEXT_PUBLIC_SUPABASE_ANON_KEY") ||
      getServerSecret("SUPABASE_ANON_KEY") ||
      getServerSecret("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY") ||
      getServerSecret("SUPABASE_PUBLISHABLE_KEY");
  }

  const cleanedUrl = typeof url === "string" ? stripWrappingQuotes(url) : "";
  const cleanedAnonKey = typeof anonKey === "string" ? stripWrappingQuotes(anonKey) : "";

  if (!cleanedUrl || !cleanedAnonKey) {
    if (typeof window !== "undefined") {
      console.warn(
        "[SILEX Supabase] Missing VITE_SUPABASE_URL or VITE_SUPABASE_ANON_KEY in environment variables.",
      );
    }
  }

  return {
    supabaseUrl: cleanedUrl,
    supabaseAnonKey: cleanedAnonKey,
  };
}
