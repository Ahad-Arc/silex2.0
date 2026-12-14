/**
 * SILEX 2.0 — Safe URL & Connection String Normalization Utilities
 *
 * Client- and server-safe helpers that prevent raw `TypeError: Invalid URL string.`
 * failures across Cloudflare Workers, TanStack Start, PostgreSQL connection strings,
 * and user-entered website URLs.
 */

export const DEFAULT_APP_ORIGIN = "https://silex-zenith-suite.silex-zenith.workers.dev";

/**
 * Trims whitespace and strips matching outer single or double quotes
 * (e.g., `"https://example.com"` -> `https://example.com`).
 */
export function stripWrappingQuotes(value: string): string {
  let trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/**
 * Extracts a safe HTTP(S) origin from an incoming Request, falling back to
 * `x-forwarded-host` / `host` headers or the canonical Workers origin.
 */
export function getRequestOriginSafe(
  request?: Request | { url?: string; headers?: Headers | Record<string, string | undefined> },
): string {
  if (request?.url) {
    const raw = stripWrappingQuotes(request.url);
    if (/^https?:\/\//i.test(raw)) {
      try {
        return new URL(raw).origin;
      } catch {
        // Fall through to headers
      }
    }
  }

  const headers = request?.headers;
  if (headers) {
    const getHeader = (name: string): string | undefined => {
      if (typeof (headers as Headers).get === "function") {
        return (headers as Headers).get(name) ?? undefined;
      }
      const rec = headers as Record<string, string | undefined>;
      return rec[name] ?? rec[name.toLowerCase()];
    };

    const rawHost = (getHeader("x-forwarded-host") || getHeader("host") || "").split(",")[0]?.trim();
    if (rawHost) {
      const rawProto = (getHeader("x-forwarded-proto") || "https").split(",")[0]?.trim().toLowerCase();
      const proto = rawProto === "http" || rawProto === "https" ? rawProto : "https";
      try {
        return new URL(`${proto}://${rawHost}`).origin;
      } catch {
        // Ignore malformed host header
      }
    }
  }

  if (typeof window !== "undefined" && window.location?.origin) {
    return window.location.origin;
  }

  return DEFAULT_APP_ORIGIN;
}

/**
 * Parses an absolute or relative URL safely without throwing `Invalid URL string.`.
 */
export function parseUrlSafe(
  rawUrl: string | null | undefined,
  fallbackBase?: string | Request,
): URL | null {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  const cleaned = stripWrappingQuotes(rawUrl);
  if (!cleaned) return null;

  try {
    return new URL(cleaned);
  } catch {
    const base =
      typeof fallbackBase === "string"
        ? fallbackBase
        : getRequestOriginSafe(fallbackBase);
    try {
      return new URL(cleaned, base);
    } catch {
      return null;
    }
  }
}

/**
 * Normalizes optional user-entered website URLs (e.g. `example.com` -> `https://example.com`).
 * Returns `null` for empty/whitespace values; throws a clean validation Error if malformed.
 */
export function normalizeWebsiteUrl(rawUrl: string | null | undefined): string | null {
  if (rawUrl == null || typeof rawUrl !== "string") return null;
  const cleaned = stripWrappingQuotes(rawUrl);
  if (!cleaned) return null;

  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(cleaned);
  const candidate = hasScheme ? cleaned : `https://${cleaned.replace(/^\/+/, "")}`;

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error("Please enter a valid website URL (e.g. https://example.com).");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Website URL must use http:// or https://.");
  }

  if (!parsed.hostname || !parsed.hostname.includes(".")) {
    // Allow localhost in development while rejecting broken single-word strings
    if (parsed.hostname !== "localhost") {
      throw new Error("Please enter a valid domain name (e.g. example.com).");
    }
  }

  return hasScheme ? parsed.toString() : candidate;
}

function describeSafeUrlPrefix(cleaned: string): string {
  const keyPrefixMatch = /^([a-zA-Z0-9_]+)\s*=/.exec(cleaned);
  if (keyPrefixMatch) {
    return `detected prefix "${keyPrefixMatch[1]}=..."`;
  }
  const schemePrefixMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/?)/.exec(cleaned);
  if (schemePrefixMatch) {
    return `detected scheme "${schemePrefixMatch[1]}"`;
  }
  const safeSnippet = cleaned.slice(0, 12).replace(/[^a-zA-Z0-9_.-]/g, "?");
  return `detected prefix "${safeSnippet}..." (length ${cleaned.length})`;
}

/**
 * Normalizes and validates a PostgreSQL connection string for `postgres.js`.
 * Supports `postgresql://` and `postgres://`, Supabase pooler query params,
 * IPv6 hosts, multi-host lists, and unencoded special characters in passwords/db names.
 */
export function normalizePostgresUrl(rawUrl: string): string {
  const cleaned = stripWrappingQuotes(rawUrl);
  if (!cleaned) {
    throw new Error(
      "DATABASE_CONFIG_ERROR: DATABASE_URL is empty or unset in the worker/server environment.",
    );
  }

  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//i.exec(cleaned);
  if (
    !schemeMatch ||
    (schemeMatch[1].toLowerCase() !== "postgresql" &&
      schemeMatch[1].toLowerCase() !== "postgres")
  ) {
    throw new Error(
      `DATABASE_CONFIG_ERROR: DATABASE_URL is present (${describeSafeUrlPrefix(cleaned)}) but does not start with postgresql:// or postgres://.`,
    );
  }

  const scheme = schemeMatch[1].toLowerCase();
  const rest = cleaned.slice(schemeMatch[0].length);

  const validateParsed = (candidate: string): string | null => {
    try {
      const restCandidate = candidate.slice(`${scheme}://`.length);
      const authorityPart = restCandidate.split(/[/?#]/)[0] ?? "";
      const httpProbeRest = authorityPart.includes(",")
        ? restCandidate.replace(
            /^([^@]*@)?([^/?#]+)/,
            (_m, u = "", h: string) => `${u}${h.split(",")[0]}`,
          )
        : restCandidate;
      const parsed = new URL(`${scheme}://${httpProbeRest}`);
      if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
        return null;
      }
      // Validate via http:// as well so non-special-scheme quirks across JS runtimes never misparse host/port
      const httpParsed = new URL(`http://${httpProbeRest}`);
      const hasHostParam = Boolean(httpParsed.searchParams.get("host"));
      if (!httpParsed.hostname && !hasHostParam) {
        return null;
      }
      return candidate;
    } catch {
      return null;
    }
  };

  // Handle userinfo + host/IPv6/multi-host + optional path/query/hash
  // Authority ends before `/`, `?`, or `#` in the host section.
  const userInfoMatch =
    /^(.+)@((?:\[[0-9a-fA-F:]+\]|[^/?#,@:\s]+)(?::\d+)?(?:,(?:\[[0-9a-fA-F:]+\]|[^/?#,@:\s]+)(?::\d+)?)*)?((?:\/[^?#]*)?)((?:\?[^#]*)?)((?:#.*)?)$/.exec(
      rest,
    );
  if (userInfoMatch) {
    const userInfo = userInfoMatch[1];
    const hostSection = userInfoMatch[2] ?? "";
    const dbPath = encodePathPreservingSlashes(userInfoMatch[3] ?? "");
    const query = userInfoMatch[4] ?? "";
    const hash = userInfoMatch[5] ?? "";

    if (hostSection || query.includes("host=")) {
      const colonIdx = userInfo.indexOf(":");
      const encodedUserInfo =
        colonIdx >= 0
          ? `${encodeURIComponent(decodeURIComponentSafe(userInfo.slice(0, colonIdx)))}:${encodeURIComponent(decodeURIComponentSafe(userInfo.slice(colonIdx + 1)))}`
          : encodeURIComponent(decodeURIComponentSafe(userInfo));

      const rebuilt = `${scheme}://${encodedUserInfo}@${hostSection}${dbPath}${query}${hash}`;
      const rebuiltValid = validateParsed(rebuilt);
      if (rebuiltValid) {
        return rebuiltValid;
      }
    }
  }

  const directValid = validateParsed(cleaned);
  if (directValid) {
    return directValid;
  }

  throw new Error(
    `DATABASE_CONFIG_ERROR: DATABASE_URL has a valid ${scheme}:// scheme but could not be parsed (missing host or malformed authority/query).`,
  );
}

function encodePathPreservingSlashes(rawPath: string): string {
  if (!rawPath) return "";
  return rawPath
    .split("/")
    .map((segment) => (segment ? encodeURIComponent(decodeURIComponentSafe(segment)) : ""))
    .join("/");
}

function decodeURIComponentSafe(val: string): string {
  try {
    return decodeURIComponent(val);
  } catch {
    return val;
  }
}
