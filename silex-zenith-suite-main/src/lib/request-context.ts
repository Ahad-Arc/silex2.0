/**
 * SILEX 2.0 — Per-Request AsyncLocalStorage Context & Subrequest Memoization
 *
 * Prevents Cloudflare Workers "Too many subrequests by single Worker invocation" errors by:
 * 1. Memoizing Supabase Auth (`getUser()`) & DB user/workspace resolution per HTTP request.
 * 2. Sharing a single `postgres.js` client per request and closing it in `ctx.waitUntil()`.
 * 3. Capping repeated outbound `fetch()` retries within a single invocation.
 */

const REQUEST_CTX_STORAGE_KEY = Symbol.for("silex:request-context-storage");

export interface AsyncLocalStorageLike<T> {
  getStore(): T | undefined;
  run<R>(store: T, callback: () => R): R;
}

export interface RequestDbCleanupTarget {
  end(options?: { timeout?: number }): Promise<void>;
}

export interface SilexRequestContext {
  request?: Request;
  env?: unknown;
  supabaseClient?: unknown;
  authContextPromise?: Promise<unknown>;
  prefetchedWorkspaces?: Array<{ workspace: unknown; member: unknown }>;
  checkedPendingInvites?: boolean;
  dbHolders: Map<string, { conn: RequestDbCleanupTarget; db: unknown; url: string }>;
  fetchAttemptCounts: Map<string, number>;
}

/**
 * Registers an `AsyncLocalStorage` constructor onto `globalThis` (called by `src/server.ts`).
 */
export function registerRequestContextStorage(
  AsyncLocalStorageCtor: new <T>() => AsyncLocalStorageLike<T>,
): void {
  const g = globalThis as Record<symbol, unknown>;
  if (!g[REQUEST_CTX_STORAGE_KEY]) {
    g[REQUEST_CTX_STORAGE_KEY] = new AsyncLocalStorageCtor<SilexRequestContext>();
  }
}

function getStorage(): AsyncLocalStorageLike<SilexRequestContext> | undefined {
  if (typeof window !== "undefined") return undefined;

  const g = globalThis as Record<symbol, unknown>;
  let storage = g[REQUEST_CTX_STORAGE_KEY] as
    | AsyncLocalStorageLike<SilexRequestContext>
    | undefined;

  if (!storage) {
    try {
      const getBuiltinModule = (
        process as unknown as { getBuiltinModule?: (id: string) => unknown }
      )?.getBuiltinModule;
      const asyncHooks = getBuiltinModule?.("async_hooks") as
        | { AsyncLocalStorage?: new <T>() => AsyncLocalStorageLike<T> }
        | undefined;
      if (asyncHooks?.AsyncLocalStorage) {
        storage = new asyncHooks.AsyncLocalStorage<SilexRequestContext>();
        g[REQUEST_CTX_STORAGE_KEY] = storage;
      }
    } catch {
      // Outside Node/async_hooks runtime
    }
  }

  return storage;
}

export function createRequestContext(init?: {
  request?: Request;
  env?: unknown;
}): SilexRequestContext {
  return {
    request: init?.request,
    env: init?.env,
    dbHolders: new Map(),
    fetchAttemptCounts: new Map(),
  };
}

export function getRequestContext(): SilexRequestContext | undefined {
  try {
    return getStorage()?.getStore();
  } catch {
    return undefined;
  }
}

export function runWithRequestContext<R>(
  init: { request?: Request; env?: unknown },
  fn: () => R,
): R {
  const storage = getStorage();
  if (!storage) {
    return fn();
  }
  const ctx = createRequestContext(init);
  return storage.run(ctx, fn);
}

/**
 * Gracefully closes all `postgres.js` pools created during the current request.
 */
export async function closeRequestDbClients(
  ctx: SilexRequestContext | undefined = getRequestContext(),
): Promise<void> {
  if (!ctx || ctx.dbHolders.size === 0) return;

  const holders = [...ctx.dbHolders.values()];
  ctx.dbHolders.clear();

  await Promise.allSettled(
    holders.map((holder) => holder.conn.end({ timeout: 1 }).catch(() => {})),
  );
}
