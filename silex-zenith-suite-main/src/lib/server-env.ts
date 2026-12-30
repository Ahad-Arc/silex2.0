/**
 * SILEX 2.0 Server Environment & Cloudflare Worker Secret Resolver
 *
 * Resolves configuration secrets lazily per-request across:
 * 1. `cloudflare:workers` `env` binding (workerd runtime)
 * 2. `getRequestEvent()?.context?.cloudflare?.env` (TanStack Start / Nitro / H3 request event)
 * 3. Nitro / Cloudflare global bindings (`globalThis.__env__`, `globalThis.__CF_WORKER_ENV__`)
 * 4. `process.env` fallback (Node.js, local development, tests)
 */

import { stripWrappingQuotes } from "./url-utils";
import { getRequestContext } from "./request-context";

// Shared global symbol for TanStack Start / H3 request event storage
const GLOBAL_EVENT_STORAGE_KEY = Symbol.for("tanstack-start:event-storage");

let dynamicCfEnv: Record<string, unknown> | undefined;
let cfInitPromise: Promise<void> | undefined;

export interface RequestEventLike {
  req?: {
    runtime?: {
      name?: string;
      cloudflare?: {
        env?: Record<string, unknown>;
        context?: unknown;
      };
    };
  };
  runtime?: {
    name?: string;
    cloudflare?: {
      env?: Record<string, unknown>;
    };
  };
  context?: {
    cloudflare?: {
      env?: Record<string, unknown>;
    };
    env?: Record<string, unknown>;
  };
  [key: string]: unknown;
}

/**
 * Detects whether code is executing inside a Cloudflare Workers (`workerd`) isolate.
 */
export function isCloudflareWorkerRuntime(): boolean {
  if (typeof window !== "undefined") return false;
  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  if (ua === "Cloudflare-Workers" || ua.includes("Cloudflare")) {
    return true;
  }
  if (
    dynamicCfEnv !== undefined ||
    (typeof globalThis !== "undefined" && Boolean((globalThis as any).__CF_WORKER_ENV__))
  ) {
    return true;
  }
  if (
    typeof globalThis !== "undefined" &&
    ("__env__" in globalThis ||
      "WebSocketPair" in globalThis ||
      Boolean((globalThis as any).caches?.default))
  ) {
    return true;
  }
  try {
    const storage = (globalThis as any)[GLOBAL_EVENT_STORAGE_KEY];
    const store = storage?.getStore?.();
    const h3Event = (store?.h3Event ?? store?.event ?? store) as RequestEventLike | undefined;
    if (
      h3Event?.context?.cloudflare?.env ||
      h3Event?.req?.runtime?.name === "cloudflare" ||
      h3Event?.req?.runtime?.cloudflare?.env ||
      h3Event?.runtime?.cloudflare?.env
    ) {
      return true;
    }
  } catch {
    // Ignore AsyncLocalStorage probe errors
  }
  if (typeof process !== "undefined" && Boolean(process.env?.VERCEL)) {
    return false;
  }
  if (typeof process === "undefined") {
    return true;
  }
  return false;
}

/**
 * Lazily loads `cloudflare:workers` `env` without using `eval` / `new Function`
 * (which are blocked in Cloudflare Workers V8 isolates) and without breaking
 * Vite browser bundles or Node.js `tsx` test suites.
 */
export function initCloudflareWorkersEnv(): Promise<void> {
  if (typeof window !== "undefined") {
    return Promise.resolve();
  }
  if (dynamicCfEnv) {
    return Promise.resolve();
  }
  if (typeof process !== "undefined" && Boolean(process.env?.VERCEL) && !isCloudflareWorkerRuntime()) {
    return Promise.resolve();
  }
  const isDev =
    typeof import.meta !== "undefined" && Boolean((import.meta as any).env?.DEV);
  const isSsrBuild =
    typeof import.meta !== "undefined" && Boolean((import.meta as any).env?.SSR);
  if (isDev && !isCloudflareWorkerRuntime()) {
    return Promise.resolve();
  }
  if (!isSsrBuild && !isCloudflareWorkerRuntime()) {
    return Promise.resolve();
  }
  if (!cfInitPromise) {
    const loadCfWorkers = () => import(/* @vite-ignore */ "cloudflare:workers");

    cfInitPromise = Promise.resolve()
      .then(() => loadCfWorkers())
      .then((mod: any) => {
        if (mod && mod.env && typeof mod.env === "object") {
          dynamicCfEnv = mod.env as Record<string, unknown>;
        }
      })
      .catch(() => {
        // Ignore when `cloudflare:workers` is unavailable in non-workerd environments
      });
  }
  return cfInitPromise;
}

// Kick off non-blocking initialization in SSR / Cloudflare Workers runtime
if (
  typeof window === "undefined" &&
  !(typeof process !== "undefined" && Boolean(process.env?.VERCEL)) &&
  !(typeof import.meta !== "undefined" && Boolean((import.meta as any).env?.DEV)) &&
  ((typeof import.meta !== "undefined" && Boolean((import.meta as any).env?.SSR)) ||
    isCloudflareWorkerRuntime())
) {
  void initCloudflareWorkersEnv();
}

/**
 * Ingests Cloudflare Worker `env` bindings from fetch/scheduled/request context.
 */
export function setCloudflareWorkerEnv(env: unknown): void {
  if (!env || typeof env !== "object") return;

  (globalThis as any).__CF_WORKER_ENV__ = env;
  if (!(globalThis as any).__env__) {
    (globalThis as any).__env__ = env;
  }

  if (typeof process !== "undefined" && process.env) {
    try {
      for (const [key, val] of Object.entries(env as Record<string, unknown>)) {
        if (typeof val === "string" && !process.env[key]) {
          process.env[key] = val;
        }
      }
    } catch {
      // Ignore non-enumerable Proxy env bindings
    }
  }
}

/**
 * Retrieves the current TanStack Start / Nitro H3 request event from AsyncLocalStorage.
 * Normalizes Nitro's `req.runtime.cloudflare.env` onto `event.context.cloudflare.env`.
 */
export function getRequestEvent(): RequestEventLike | null {
  try {
    const storage = (globalThis as any)[GLOBAL_EVENT_STORAGE_KEY];
    const store = storage?.getStore?.();
    const h3Event = (store?.h3Event ?? store?.event ?? store) as RequestEventLike | undefined;
    if (h3Event && typeof h3Event === "object") {
      const runtimeEnv =
        h3Event?.context?.cloudflare?.env ??
        h3Event?.req?.runtime?.cloudflare?.env ??
        h3Event?.runtime?.cloudflare?.env ??
        (globalThis as any).__env__ ??
        (globalThis as any).__CF_WORKER_ENV__;
      if (runtimeEnv && (!h3Event.context || !h3Event.context.cloudflare?.env)) {
        h3Event.context = h3Event.context || {};
        h3Event.context.cloudflare = {
          ...(h3Event.context.cloudflare || {}),
          env: runtimeEnv as Record<string, unknown>,
        };
      }
      return h3Event;
    }
  } catch {
    // Outside active request AsyncLocalStorage context
  }
  return null;
}

function readSecretFromEnvRecord(envRecord: unknown, key: string): string | undefined {
  if (!envRecord || typeof envRecord !== "object") return undefined;
  const val = (envRecord as Record<string, unknown>)[key];
  if (typeof val !== "string") return undefined;
  const cleaned = stripWrappingQuotes(val);
  return cleaned.length > 0 ? cleaned : undefined;
}

/**
 * Resolves an arbitrary Cloudflare Worker binding object (e.g., `HYPERDRIVE`, `ASSETS`, KV)
 * across request context, `cloudflare:workers` `env`, Nitro request event, and global bindings.
 */
export function getServerBinding<T = unknown>(key: string): T | undefined {
  if (typeof window !== "undefined") {
    return undefined;
  }

  const readFromRecord = (rec: unknown): T | undefined => {
    if (!rec || typeof rec !== "object") return undefined;
    const val = (rec as Record<string, unknown>)[key];
    return val !== undefined && val !== null ? (val as T) : undefined;
  };

  const reqCtxEnv = getRequestContext()?.env;
  const fromReqCtx = readFromRecord(reqCtxEnv);
  if (fromReqCtx !== undefined) {
    return fromReqCtx;
  }

  const fromCfWorkers = readFromRecord(dynamicCfEnv);
  if (fromCfWorkers !== undefined) {
    return fromCfWorkers;
  }

  try {
    const event = getRequestEvent();
    const cfEnv =
      event?.context?.cloudflare?.env ??
      event?.req?.runtime?.cloudflare?.env ??
      event?.runtime?.cloudflare?.env;
    const fromEventCf = readFromRecord(cfEnv);
    if (fromEventCf !== undefined) {
      return fromEventCf;
    }
  } catch {
    // Ignore context lookup errors
  }

  const fromNitroEnv = readFromRecord((globalThis as any).__env__);
  if (fromNitroEnv !== undefined) {
    return fromNitroEnv;
  }

  const fromAmbientEnv = readFromRecord((globalThis as any).__CF_WORKER_ENV__);
  if (fromAmbientEnv !== undefined) {
    return fromAmbientEnv;
  }

  return undefined;
}

/**
 * Resolves a server secret lazily per-request with strict fallback order:
 * 1. `cloudflare:workers` `env`
 * 2. `getRequestEvent()?.context?.cloudflare?.env` (and `req.runtime.cloudflare.env`)
 * 3. `globalThis.__env__` / `globalThis.__CF_WORKER_ENV__` (Nitro Cloudflare runtime)
 * 4. `process.env` (Node.js runtime, local dev, `tsx` tests)
 */
export function getServerSecret(key: string, fallback?: string): string {
  if (typeof window !== "undefined") {
    return fallback ?? "";
  }

  // 1. Check `cloudflare:workers` env binding
  const fromCfWorkers = readSecretFromEnvRecord(dynamicCfEnv, key);
  if (fromCfWorkers !== undefined) {
    return fromCfWorkers;
  }

  // 2. Check active TanStack Start / Nitro request event context
  try {
    const event = getRequestEvent();
    const cfEnv =
      event?.context?.cloudflare?.env ??
      event?.req?.runtime?.cloudflare?.env ??
      event?.runtime?.cloudflare?.env;
    const fromEventCf = readSecretFromEnvRecord(cfEnv, key);
    if (fromEventCf !== undefined) {
      return fromEventCf;
    }

    const fromGenericEvent = readSecretFromEnvRecord(event?.context?.env, key);
    if (fromGenericEvent !== undefined) {
      return fromGenericEvent;
    }
  } catch {
    // Ignore context lookup errors
  }

  // 3. Check Nitro/Cloudflare global runtime env bindings
  try {
    const fromNitroEnv = readSecretFromEnvRecord((globalThis as any).__env__, key);
    if (fromNitroEnv !== undefined) {
      return fromNitroEnv;
    }

    const fromAmbientEnv = readSecretFromEnvRecord((globalThis as any).__CF_WORKER_ENV__, key);
    if (fromAmbientEnv !== undefined) {
      return fromAmbientEnv;
    }
  } catch {
    // Ignore global lookup errors
  }

  // 4. Fallback to process.env (Node.js runtime, tests, Vite local dev)
  if (typeof process !== "undefined" && process.env) {
    const fromProcess = readSecretFromEnvRecord(process.env, key);
    if (fromProcess !== undefined) {
      return fromProcess;
    }
  }

  return fallback ?? "";
}

/**
 * Checks whether a server secret is configured and non-empty.
 */
export function hasServerSecret(key: string): boolean {
  return getServerSecret(key).length > 0;
}
