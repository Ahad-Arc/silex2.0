/**
 * Client-safe utility for extracting clean, human-readable error messages
 * from RPC server function errors, JSON payloads, or accidental HTML responses.
 */
export function cleanErrorMessage(
  err: unknown,
  fallback: string = "An unexpected error occurred.",
): string {
  if (!err) return fallback;

  let msg =
    err instanceof Error ? err.message : typeof err === "string" ? err : String(err);

  if (typeof msg !== "string") {
    return fallback;
  }

  const trimmed = msg.trim();
  if (!trimmed) return fallback;

  // Unwrap JSON error payloads returned from API/RPC handlers
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed) as {
        message?: unknown;
        error?: unknown;
      };
      if (typeof parsed?.message === "string" && parsed.message.trim()) {
        return cleanErrorMessage(parsed.message, fallback);
      }
      if (typeof parsed?.error === "string" && parsed.error.trim()) {
        return cleanErrorMessage(parsed.error, fallback);
      }
    } catch {
      // Not valid JSON; proceed with raw text checks
    }
  }

  // Guard against raw HTML error pages leaking into UI banners or toasts
  const lower = trimmed.toLowerCase();
  if (
    lower.includes("<!doctype html") ||
    lower.includes("<html") ||
    lower.includes("<body")
  ) {
    if (trimmed.includes("This page didn't load")) {
      return "The server encountered an error processing your request. Please verify your database connection and try again.";
    }
    const stripped = trimmed
      .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "")
      .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, "")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (stripped.length > 0 && stripped.length < 220) {
      return stripped;
    }
    return fallback;
  }

  return trimmed;
}
