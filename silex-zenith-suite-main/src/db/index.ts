import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema";
import {
  getRequestEvent,
  getServerBinding,
  getServerSecret,
  isCloudflareWorkerRuntime,
} from "@/lib/server-env";
import { getRequestContext } from "@/lib/request-context";
import { normalizePostgresUrl, stripWrappingQuotes } from "@/lib/url-utils";

/**
 * SILEX 2.0 Server-Side Drizzle ORM Instance & Cloudflare Workers Database Client
 *
 * CRITICAL ARCHITECTURE RULES:
 * 1. Lazily initializes per-request on Cloudflare Workers using `cloudflare:workers` `env`,
 *    `getRequestEvent()?.context?.cloudflare?.env`, or `process.env`.
 * 2. Uses `prepare: false` for compatibility with Supabase Transaction Pooler (PgBouncer).
 * 3. Reuses a single connection within a Cloudflare Worker request (`h3Event`) while avoiding
 *    cross-request socket sharing (`Cannot perform I/O on behalf of a different request`).
 * 4. Uses a global singleton pool in Node.js (local dev / `tsx` tests).
 * 5. Never throws at module boot time so Worker cold starts succeed before secrets bind.
 */

const globalForDb = globalThis as unknown as {
  conn: postgres.Sql | undefined;
  db: PostgresJsDatabase<typeof schema> | undefined;
  url: string | undefined;
};

const REQUEST_DB_KEY = "__silex_request_db__";

interface RequestDbHolder {
  conn: postgres.Sql;
  db: PostgresJsDatabase<typeof schema>;
  url: string;
}

export function isHyperdriveUrl(connectionUrl: string): boolean {
  try {
    const withoutScheme = connectionUrl.replace(/^postgres(?:ql)?:\/\//i, "");
    const singleHostRest = withoutScheme.replace(
      /^([^@]*@)?([^/?#]+)/,
      (_m, u = "", h: string) => `${u}${h.split(",")[0]}`,
    );
    const hostname = new URL(`http://${singleHostRest}`).hostname.toLowerCase();
    return hostname === "hyperdrive.local" || hostname.endsWith(".hyperdrive.local");
  } catch {
    return false;
  }
}

/**
 * Resolves the database connection string, preferring Cloudflare Hyperdrive
 * (`env.HYPERDRIVE.connectionString`) on Workers and falling back to `DATABASE_URL`.
 */
export function getDatabaseUrl(): string {
  if (typeof window !== "undefined") {
    return "";
  }

  const hyperdrive = getServerBinding<{ connectionString?: unknown }>("HYPERDRIVE");
  if (hyperdrive && typeof hyperdrive.connectionString === "string") {
    const cleanedHyperdrive = stripWrappingQuotes(hyperdrive.connectionString);
    if (cleanedHyperdrive.length > 0) {
      return cleanedHyperdrive;
    }
  }

  const connectionString =
    getServerSecret("DATABASE_URL") ||
    getServerSecret("POSTGRES_URL") ||
    getServerSecret("POSTGRES_PRISMA_URL");
  if (!connectionString) {
    if (typeof process !== "undefined" && process.env?.NODE_ENV === "development") {
      console.warn(
        "[SILEX DB Warning] DATABASE_URL is not defined in server environment secrets. Database queries will fail until DATABASE_URL is configured.",
      );
    }
    return "";
  }

  return connectionString;
}

export function resolvePostgresSslOption(
  normalizedUrl: string,
  isWorker: boolean,
): boolean | "require" | "verify-full" | undefined {
  try {
    const withoutScheme = normalizedUrl.replace(/^postgres(?:ql)?:\/\//i, "");
    const singleHostRest = withoutScheme.replace(
      /^([^@]*@)?([^/?#]+)/,
      (_m, u = "", h: string) => `${u}${h.split(",")[0]}`,
    );
    const parsed = new URL(`http://${singleHostRest}`);
    const sslmode = parsed.searchParams.get("sslmode")?.toLowerCase();
    const sslParam = parsed.searchParams.get("ssl")?.toLowerCase();
    const hostname = parsed.hostname.toLowerCase();

    // Cloudflare Hyperdrive secures the upstream TLS tunnel at the edge and
    // communicates with the Worker isolate over a local *.hyperdrive.local socket.
    if (hostname === "hyperdrive.local" || hostname.endsWith(".hyperdrive.local")) {
      return undefined;
    }

    if (sslmode === "disable" || sslParam === "false") {
      return false;
    }
    if (sslmode === "verify-full") {
      return "verify-full";
    }
    if (
      sslmode === "require" ||
      sslmode === "prefer" ||
      sslmode === "allow" ||
      sslmode === "verify-ca" ||
      sslParam === "true"
    ) {
      return "require";
    }
    if (hostname.endsWith(".supabase.com") || hostname.endsWith(".supabase.co")) {
      return "require";
    }
    if (isWorker) {
      return "require";
    }
  } catch {
    // Fall back to default SSL behavior on Workers
    if (isWorker) return "require";
  }
  return undefined;
}

export function formatSafeDatabaseError(err: unknown): {
  code?: string;
  message: string;
  detail?: string;
  causeMessage?: string;
} {
  const chain: Array<Record<string, unknown>> = [];
  let current: unknown = err;
  for (let i = 0; i < 4 && current && typeof current === "object"; i++) {
    const rec = current as Record<string, unknown>;
    chain.push(rec);
    current = rec.cause;
  }

  let code: string | undefined;
  let primaryMessage = "";
  let causeMessage: string | undefined;
  let detail: string | undefined;

  for (const node of chain) {
    if (!code && typeof node.code === "string" && node.code.trim()) {
      code = node.code.trim();
    }
    if (!detail && typeof node.detail === "string" && node.detail.trim()) {
      detail = node.detail.trim();
    }
    if (typeof node.message === "string" && node.message.trim()) {
      if (!primaryMessage) {
        primaryMessage = node.message.trim();
      } else {
        causeMessage = node.message.trim();
      }
    }
  }

  const rawText = causeMessage && causeMessage !== primaryMessage
    ? `${causeMessage}`
    : primaryMessage || (typeof err === "string" ? err : "Unknown database error");

  const sanitized = rawText
    .replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, "[REDACTED_DB_URL]")
    .slice(0, 320);
  const sanitizedDetail = detail
    ? detail.replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, "[REDACTED_DB_URL]").slice(0, 160)
    : undefined;

  const formatted = [
    code ? `[${code}]` : "",
    sanitized,
    sanitizedDetail ? `(${sanitizedDetail})` : "",
  ]
    .filter(Boolean)
    .join(" ");

  return {
    code,
    message: formatted,
    detail: sanitizedDetail,
    causeMessage: causeMessage
      ? causeMessage.replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, "[REDACTED_DB_URL]")
      : undefined,
  };
}

function createPostgresDrizzleInstance(url: string, isWorker: boolean): RequestDbHolder {
  const maxConnectionsStr = getServerSecret("DB_MAX_CONNECTIONS");
  const parsedMax = Number(maxConnectionsStr || (isWorker ? 3 : 10));
  const normalizedUrl = normalizePostgresUrl(url);
  const usingHyperdrive = isHyperdriveUrl(normalizedUrl);
  const sslOption = usingHyperdrive
    ? undefined
    : normalizedUrl.includes("sslmode=disable")
      ? false
      : (resolvePostgresSslOption(normalizedUrl, isWorker) ?? (isWorker ? "require" : undefined));
  const maxPool =
    Number.isFinite(parsedMax) && parsedMax > 0
      ? isWorker
        ? Math.min(parsedMax, 3)
        : parsedMax
      : isWorker
        ? 3
        : 10;

  let conn: postgres.Sql;
  try {
    conn = postgres(normalizedUrl, {
      // CRITICAL for Cloudflare Workers & Supabase Transaction Pooler (PgBouncer)
      prepare: false,
      ...(sslOption !== undefined ? { ssl: sslOption } : {}),
      max: maxPool,
      idle_timeout: isWorker ? 5 : 20,
      connect_timeout: isWorker ? 5 : 10,
      ...(isWorker ? { backoff: () => 5, fetch_types: false } : {}),
    });
  } catch (err) {
    const safeErr = formatSafeDatabaseError(err);
    console.error("[SILEX_DB_INIT_ERROR]", safeErr);
    const wrapped = new Error(
      `DATABASE_CONFIG_ERROR: Failed to initialize PostgreSQL client (${safeErr.message}). Verify DATABASE_URL formatting.`,
    ) as Error & { code?: string; cause?: unknown };
    if (safeErr.code) wrapped.code = safeErr.code;
    wrapped.cause = err;
    throw wrapped;
  }

  const dbInstance = drizzle(conn, { schema });
  return { conn, db: dbInstance, url };
}

/**
 * Lazily retrieves or initializes the Drizzle ORM client.
 * - On Cloudflare Workers inside an active request: binds one lazy instance per request
 *   and registers it for cleanup via `ctx.waitUntil(sql.end({ timeout: 1 }))`.
 * - On Node.js (dev server / tests): reuses global singleton (or re-creates if URL changes).
 * Returns null if DATABASE_URL is currently unconfigured.
 */
export function getDb(): PostgresJsDatabase<typeof schema> | null {
  if (typeof window !== "undefined") {
    return null;
  }

  const url = getDatabaseUrl();
  if (!url) {
    return null;
  }

  const isWorker = isCloudflareWorkerRuntime();

  if (isWorker) {
    const reqCtx = getRequestContext();
    if (reqCtx) {
      const existing = reqCtx.dbHolders.get(url);
      if (existing) {
        return existing.db as PostgresJsDatabase<typeof schema>;
      }
      const holder = createPostgresDrizzleInstance(url, true);
      reqCtx.dbHolders.set(url, holder);
      return holder.db;
    }

    const event = getRequestEvent();
    if (event) {
      const existing = event[REQUEST_DB_KEY] as RequestDbHolder | undefined;
      if (existing && existing.url === url) {
        return existing.db;
      }
      const holder = createPostgresDrizzleInstance(url, true);
      event[REQUEST_DB_KEY] = holder;
      return holder.db;
    }

    // Worker scheduled/background execution outside an HTTP request event:
    // create an isolated client without sharing sockets across invocations
    return createPostgresDrizzleInstance(url, true).db;
  }

  // Node.js runtime (local dev, scripts, tsx test suites)
  if (globalForDb.db && globalForDb.url === url) {
    return globalForDb.db;
  }

  const holder = createPostgresDrizzleInstance(url, false);
  globalForDb.conn = holder.conn;
  globalForDb.db = holder.db;
  globalForDb.url = url;
  return globalForDb.db;
}

/**
 * Server-side Drizzle ORM database client proxy.
 * Lazily resolves the per-request (or Node singleton) database connection upon first operation.
 */
export const db: PostgresJsDatabase<typeof schema> = new Proxy(
  {} as unknown as PostgresJsDatabase<typeof schema>,
  {
    get(_target, prop, receiver) {
      // Ensure the proxy is not mistakenly treated as a thenable Promise
      if (prop === "then") {
        return undefined;
      }

      const client = getDb();
      if (!client) {
        throw new Error(
          "DATABASE_ERROR: Database client is unconfigured or uninitialized on the server. DATABASE_URL is empty or unset in the worker/server environment.",
        );
      }

      const value = Reflect.get(client, prop, client);
      if (typeof value === "function") {
        return value.bind(client);
      }
      return value;
    },
  },
);

export { schema };
