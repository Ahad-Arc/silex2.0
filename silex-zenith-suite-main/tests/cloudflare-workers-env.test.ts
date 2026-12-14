import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import path from "node:path";
import {
  getRequestEvent,
  getServerSecret,
  isCloudflareWorkerRuntime,
  setCloudflareWorkerEnv,
} from "../src/lib/server-env";
import {
  db,
  formatSafeDatabaseError,
  getDatabaseUrl,
  getDb,
  isHyperdriveUrl,
  resolvePostgresSslOption,
} from "../src/db/index";
import {
  closeRequestDbClients,
  getRequestContext,
  runWithRequestContext,
} from "../src/lib/request-context";
import {
  getStorageProvider,
  resolveStorageProvider,
  resetStorageProvider,
} from "../src/lib/storage";
import {
  DEFAULT_APP_ORIGIN,
  getRequestOriginSafe,
  normalizePostgresUrl,
  normalizeWebsiteUrl,
  parseUrlSafe,
  stripWrappingQuotes,
} from "../src/lib/url-utils";

const ALS_KEY = Symbol.for("tanstack-start:event-storage");

async function runTests() {
  console.log("=== Running Cloudflare Workers Env & Lazy DB Tests ===");

  const originalEnv = { ...process.env };
  const originalGlobalEnv = (globalThis as any).__env__;
  const originalCfEnv = (globalThis as any).__CF_WORKER_ENV__;

  try {
    // 1. Clean baseline in Node.js (non-Worker)
    delete process.env.DATABASE_URL;
    delete (globalThis as any).__env__;
    delete (globalThis as any).__CF_WORKER_ENV__;

    assert.equal(
      isCloudflareWorkerRuntime(),
      false,
      "Should return false in standard Node.js runtime without Worker globals",
    );
    assert.equal(getDatabaseUrl(), "", "getDatabaseUrl() should return empty string when unset");
    assert.equal(getDb(), null, "getDb() should lazily return null when DATABASE_URL is unset");

    // 2. Proxy trap throws descriptive DATABASE_ERROR when unconfigured
    assert.throws(
      () => (db as any).select,
      /Database client is unconfigured or uninitialized on the server/,
      "db Proxy should throw descriptive DATABASE_ERROR when DATABASE_URL is unset",
    );

    // 3. Simulate Cloudflare Workers with nodejs_compat (`process.versions.node` is truthy!)
    (globalThis as any).__env__ = {
      DATABASE_URL: "postgres://cf-user:secret@pooler.supabase.com:6543/postgres\r\n",
      SUPABASE_URL: "https://cf-runtime.supabase.co",
    };

    assert.equal(
      isCloudflareWorkerRuntime(),
      true,
      "Should detect Cloudflare Worker runtime via __env__ even when process.versions.node exists (nodejs_compat)",
    );
    assert.equal(
      getServerSecret("DATABASE_URL"),
      "postgres://cf-user:secret@pooler.supabase.com:6543/postgres",
      "getServerSecret() should read __env__ and trim trailing CR/LF from Wrangler secrets",
    );

    // 4. Test AsyncLocalStorage h3Event with Nitro req.runtime.cloudflare.env precedence
    const als = ((globalThis as any)[ALS_KEY] ??= new AsyncLocalStorage());

    const req1Db = await als.run(
      {
        h3Event: {
          req: {
            runtime: {
              name: "cloudflare",
              cloudflare: {
                env: {
                  DATABASE_URL: "postgres://req1-user:secret@pooler.supabase.com:6543/postgres",
                  GEMINI_API_KEY: "gem-from-request-runtime",
                },
              },
            },
          },
        },
      },
      async () => {
        const event = getRequestEvent();
        assert.ok(event?.context?.cloudflare?.env, "getRequestEvent should normalize req.runtime.cloudflare.env onto context.cloudflare.env");
        assert.equal(getServerSecret("GEMINI_API_KEY"), "gem-from-request-runtime");
        assert.equal(
          getDatabaseUrl(),
          "postgres://req1-user:secret@pooler.supabase.com:6543/postgres",
        );

        const first = getDb();
        const second = getDb();
        assert.ok(first, "getDb() should lazily construct Drizzle client from request env");
        assert.equal(first, second, "getDb() should reuse the same client within the same request");
        return first;
      },
    );

    // Second isolated request should get a fresh per-request client (no cross-request socket reuse)
    const req2Db = await als.run(
      {
        h3Event: {
          context: {
            cloudflare: {
              env: {
                DATABASE_URL: "postgres://req1-user:secret@pooler.supabase.com:6543/postgres",
              },
            },
          },
        },
      },
      async () => {
        const first = getDb();
        assert.ok(first, "Second request should lazily initialize its own DB client");
        return first;
      },
    );

    assert.notEqual(
      req1Db,
      req2Db,
      "Cloudflare Worker requests must NOT share postgres sockets across distinct request events",
    );

    // 5. Verify setCloudflareWorkerEnv handles non-enumerable Proxy env safely
    const proxyEnv = new Proxy(
      {},
      {
        get(_t, prop) {
          if (prop === "CRON_SECRET") return "cron-proxy-secret";
          return undefined;
        },
        ownKeys() {
          throw new Error("Non-enumerable binding");
        },
      },
    );
    delete (globalThis as any).__env__;
    setCloudflareWorkerEnv(proxyEnv);
    assert.equal(getServerSecret("CRON_SECRET"), "cron-proxy-secret");

    // 6. Verify source guarantees: literal cloudflare:workers SSR import + prepare: false + auth auto-provisioning
    const serverEnvSrc = fs.readFileSync(
      path.join(process.cwd(), "src/lib/server-env.ts"),
      "utf8",
    );
    assert.ok(
      serverEnvSrc.includes('import(/* @vite-ignore */ "cloudflare:workers")'),
      "server-env.ts must support literal import(\"cloudflare:workers\") in SSR builds",
    );

    const serverCtxSrc = fs.readFileSync(
      path.join(process.cwd(), "src/lib/supabase/server-context.ts"),
      "utf8",
    );
    assert.ok(
      serverCtxSrc.includes("await initCloudflareWorkersEnv()"),
      "server-context.ts must await initCloudflareWorkersEnv() before reading DB/Supabase secrets",
    );
    assert.ok(
      serverCtxSrc.includes("ensureAppUserFromAuth") && serverCtxSrc.includes(".onConflictDoUpdate"),
      "server-context.ts must auto-provision missing user profiles via upsert",
    );

    // 7. Verify storage boundary on Cloudflare Workers (no node:fs, defaults to Supabase)
    const storageIndexSrc = fs.readFileSync(
      path.join(process.cwd(), "src/lib/storage/index.ts"),
      "utf8",
    );
    assert.equal(
      storageIndexSrc.includes("./providers/local\""),
      false,
      "storage/index.ts must not statically import ./providers/local",
    );

    const localProviderSrc = fs.readFileSync(
      path.join(process.cwd(), "src/lib/storage/providers/local.ts"),
      "utf8",
    );
    assert.equal(
      /from\s+["'](?:node:)?fs(?:\/promises)?["']|from\s+["'](?:node:)?path["']/.test(
        localProviderSrc,
      ),
      false,
      "storage/providers/local.ts must not have static node:fs or node:path imports",
    );

    resetStorageProvider();
    (globalThis as any).__env__ = {
      SUPABASE_URL: "https://cf-runtime.supabase.co",
      SUPABASE_SERVICE_ROLE_KEY: "service-role-test",
    };
    assert.equal(
      getStorageProvider().mode,
      "supabase",
      "getStorageProvider() should default to Supabase on Cloudflare Workers",
    );
    assert.throws(
      () => getStorageProvider("local"),
      /LOCAL_STORAGE_UNAVAILABLE/,
      "getStorageProvider('local') must throw on Cloudflare Workers",
    );
    await assert.rejects(
      () => resolveStorageProvider("local"),
      /LOCAL_STORAGE_UNAVAILABLE/,
      "resolveStorageProvider('local') must reject on Cloudflare Workers",
    );

    // 8. Verify URL & PostgreSQL connection string normalization helpers
    assert.equal(stripWrappingQuotes('  "https://example.com"  '), "https://example.com");
    assert.equal(normalizeWebsiteUrl("acme.com"), "https://acme.com");
    assert.equal(normalizeWebsiteUrl("  "), null);
    assert.equal(
      normalizePostgresUrl('  "postgresql://postgres.ref:p@ss#1@pooler.supabase.com:6543/postgres" '),
      "postgresql://postgres.ref:p%40ss%231@pooler.supabase.com:6543/postgres",
    );
    assert.equal(
      normalizePostgresUrl(
        "postgres://postgres.ref:sec/ret?1@aws-0-us-east-1.pooler.supabase.com:6543/my%20db?pgbouncer=true&connection_limit=1",
      ),
      "postgres://postgres.ref:sec%2Fret%3F1@aws-0-us-east-1.pooler.supabase.com:6543/my%20db?pgbouncer=true&connection_limit=1",
    );
    assert.equal(
      normalizePostgresUrl("postgresql://user:pass@[::1]:5432/postgres?sslmode=require"),
      "postgresql://user:pass@[::1]:5432/postgres?sslmode=require",
    );
    assert.equal(
      normalizePostgresUrl("postgresql://user:pass@h1:5432,h2:5432/postgres"),
      "postgresql://user:pass@h1:5432,h2:5432/postgres",
    );
    assert.throws(
      () => normalizePostgresUrl("   "),
      /DATABASE_CONFIG_ERROR.*empty or unset/,
    );
    assert.throws(
      () => normalizePostgresUrl("https://project.supabase.co"),
      (err: Error) =>
        /DATABASE_CONFIG_ERROR/.test(err.message) &&
        err.message.includes("https://") &&
        !err.message.includes("project.supabase.co"),
    );
    assert.throws(
      () => normalizePostgresUrl("DATABASE_URL=postgresql://user:secretpass@host/db"),
      (err: Error) =>
        /DATABASE_CONFIG_ERROR/.test(err.message) &&
        err.message.includes("DATABASE_URL=") &&
        !err.message.includes("secretpass"),
    );
    assert.equal(
      getRequestOriginSafe({
        url: "/_serverFn/123",
        headers: new Headers({ "x-forwarded-host": "app.silex.dev", "x-forwarded-proto": "https" }),
      }),
      "https://app.silex.dev",
    );
    assert.equal(getRequestOriginSafe({ url: "/_serverFn/123" }), DEFAULT_APP_ORIGIN);
    assert.equal(
      parseUrlSafe("/app/projects")?.toString(),
      `${DEFAULT_APP_ORIGIN}/app/projects`,
    );

    // 9. Verify Supabase Pooler SSL resolution & safe DB error formatting
    assert.equal(
      resolvePostgresSslOption(
        "postgresql://postgres.ref:pass@aws-0-us-east-1.pooler.supabase.com:6543/postgres",
        true,
      ),
      "require",
      "Supabase Pooler connections should default to ssl: 'require'",
    );
    assert.equal(
      resolvePostgresSslOption(
        "postgresql://postgres:pass@aws-0-us-east-1.pooler.supabase.com:6543/postgres?sslmode=disable",
        true,
      ),
      false,
      "Explicit sslmode=disable must disable SSL",
    );
    assert.equal(
      resolvePostgresSslOption("postgresql://postgres:pass@localhost:5432/postgres", false),
      undefined,
      "Localhost in Node dev should not force SSL when unconfigured",
    );
    assert.equal(
      resolvePostgresSslOption("postgresql://postgres:pass@localhost:5432/postgres", true),
      "require",
      "Cloudflare Worker runtime should enforce ssl: 'require' unless sslmode=disable",
    );
    const wrappedErr = new Error("Failed query: select * from users", {
      cause: Object.assign(new Error('relation "users" does not exist'), {
        code: "42P01",
      }),
    });
    const safeFormatted = formatSafeDatabaseError(wrappedErr);
    assert.ok(
      safeFormatted.message.includes("[42P01]") &&
        safeFormatted.message.includes('relation "users" does not exist'),
      "formatSafeDatabaseError should surface underlying Postgres error code and message",
    );

    // 10. Verify per-request AsyncLocalStorage memoization & cleanup
    (globalThis as any).__env__ = {
      DATABASE_URL: "postgresql://cf-user:secret@pooler.supabase.com:6543/postgres",
    };
    const [ctxA, ctxB] = await Promise.all([
      runWithRequestContext({ env: (globalThis as any).__env__ }, async () => {
        const ctx = getRequestContext();
        assert.ok(ctx, "runWithRequestContext should provide active request context");
        const d1 = getDb();
        const d2 = getDb();
        assert.ok(d1 && d1 === d2, "Multiple getDb() calls in one request must share one client");
        assert.equal(ctx.dbHolders.size, 1, "Request context should track active DB holder");
        await closeRequestDbClients(ctx);
        assert.equal(ctx.dbHolders.size, 0, "closeRequestDbClients must clear tracked pools");
        return d1;
      }),
      runWithRequestContext({ env: (globalThis as any).__env__ }, async () => {
        const ctx = getRequestContext();
        const d = getDb();
        await closeRequestDbClients(ctx);
        return d;
      }),
    ]);
    assert.notEqual(ctxA, ctxB, "Concurrent requests must not share request-scoped DB instances");

    const serverSrc = fs.readFileSync(path.join(process.cwd(), "src/server.ts"), "utf8");
    assert.ok(
      serverSrc.includes("runWithRequestContext") &&
        serverSrc.includes("closeRequestDbClients") &&
        serverSrc.includes("waitUntil"),
      "src/server.ts must wrap fetch in runWithRequestContext and schedule DB cleanup via waitUntil",
    );

    const dbSrc = fs.readFileSync(path.join(process.cwd(), "src/db/index.ts"), "utf8");
    assert.ok(
      dbSrc.includes("connect_timeout: isWorker ? 5 : 10") &&
        dbSrc.includes("backoff: () => 5") &&
        dbSrc.includes("fetch_types: false"),
      "src/db/index.ts must cap Worker connect timeout, reconnect backoff, and disable pg_type introspection",
    );

    // 11. Verify Cloudflare Hyperdrive binding precedence & local SSL bypass
    const hyperdriveUrl =
      "postgresql://postgres:hd_secret@abcd1234.hyperdrive.local:5432/postgres";
    assert.equal(isHyperdriveUrl(hyperdriveUrl), true);
    assert.equal(
      resolvePostgresSslOption(hyperdriveUrl, true),
      undefined,
      "*.hyperdrive.local must not force external TLS in Worker isolates",
    );

    await runWithRequestContext(
      {
        env: {
          HYPERDRIVE: { connectionString: hyperdriveUrl },
          DATABASE_URL: "postgresql://fallback:pass@pooler.supabase.com:6543/postgres",
        },
      },
      async () => {
        assert.equal(
          getDatabaseUrl(),
          hyperdriveUrl,
          "getDatabaseUrl() should prefer env.HYPERDRIVE.connectionString over DATABASE_URL",
        );
        const hdDb = getDb();
        assert.ok(hdDb, "getDb() should initialize Drizzle client using Hyperdrive URI");
        await closeRequestDbClients(getRequestContext());
      },
    );

    console.log("✅ All Cloudflare Workers Env & Lazy DB tests passed!");
  } finally {
    process.env = originalEnv;
    if (originalGlobalEnv === undefined) {
      delete (globalThis as any).__env__;
    } else {
      (globalThis as any).__env__ = originalGlobalEnv;
    }
    if (originalCfEnv === undefined) {
      delete (globalThis as any).__CF_WORKER_ENV__;
    } else {
      (globalThis as any).__CF_WORKER_ENV__ = originalCfEnv;
    }
  }
}

runTests().catch((err) => {
  console.error("❌ Cloudflare Workers Env test failed:", err);
  process.exit(1);
});
