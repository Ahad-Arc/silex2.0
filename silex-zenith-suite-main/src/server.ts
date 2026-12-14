import "./lib/error-capture";

import { AsyncLocalStorage } from "node:async_hooks";
import { consumeLastCapturedError } from "./lib/error-capture";
import { renderErrorPage } from "./lib/error-page";
import { getDb } from "@/db";
import { processOutboxBatchFn } from "@/lib/automation/processor";
import { processWebhookDeliveryBatchFn } from "@/lib/automation/dispatcher";
import { verifyWorkerCronAuthorization } from "@/lib/server-functions/automation";
import { initCloudflareWorkersEnv, setCloudflareWorkerEnv } from "@/lib/server-env";
import {
  closeRequestDbClients,
  getRequestContext,
  registerRequestContextStorage,
  runWithRequestContext,
} from "@/lib/request-context";
import { getRequestOriginSafe, parseUrlSafe } from "@/lib/url-utils";

registerRequestContextStorage(AsyncLocalStorage);

export interface CloudflareWorkerEnv extends Record<string, unknown> {
  HYPERDRIVE?: {
    connectionString: string;
  };
}

type ServerEntry = {
  fetch: (request: Request, env: unknown, ctx: unknown) => Promise<Response> | Response;
};

let serverEntryPromise: Promise<ServerEntry> | undefined;

async function getServerEntry(): Promise<ServerEntry> {
  if (!serverEntryPromise) {
    serverEntryPromise = import("@tanstack/react-start/server-entry").then(
      (m) => (m.default ?? m) as ServerEntry,
    );
  }
  return serverEntryPromise;
}

function isApiOrServerFnRequest(request?: Request): boolean {
  if (!request) return false;
  const accept = (request.headers.get("accept") || "").toLowerCase();
  const contentType = (request.headers.get("content-type") || "").toLowerCase();
  const url = request.url || "";
  return (
    url.includes("/_serverFn") ||
    url.includes("/_server") ||
    url.includes("/api/") ||
    accept.includes("application/json") ||
    contentType.includes("application/json") ||
    request.headers.has("x-tsr-serverfn") ||
    request.headers.has("x-ts-server-fn") ||
    request.headers.has("x-tanstack-start-server-fn")
  );
}

function extractWorkerEnv(request?: Request, env?: unknown): CloudflareWorkerEnv | undefined {
  if (env && typeof env === "object") return env as CloudflareWorkerEnv;
  const reqEnv = (request as any)?.runtime?.cloudflare?.env;
  if (reqEnv && typeof reqEnv === "object") return reqEnv as CloudflareWorkerEnv;
  const globalEnv = (globalThis as any).__env__;
  if (globalEnv && typeof globalEnv === "object") return globalEnv as CloudflareWorkerEnv;
  return undefined;
}

/**
 * Handles HTTP requests targeting automation worker triggers:
 * `/api/v1/automation/worker` or `/api/v1/cron/worker`
 */
export async function handleWorkerEndpointRequest(request: Request): Promise<Response | null> {
  const url = parseUrlSafe(request.url, request);
  if (!url) {
    return null;
  }

  if (url.pathname !== "/api/v1/automation/worker" && url.pathname !== "/api/v1/cron/worker") {
    return null;
  }

  if (request.method !== "POST" && request.method !== "GET") {
    return new Response(JSON.stringify({ error: "METHOD_NOT_ALLOWED" }), {
      status: 405,
      headers: { "content-type": "application/json" },
    });
  }

  const authHeader = request.headers.get("authorization") || request.headers.get("Authorization");
  const isAuthorized = verifyWorkerCronAuthorization(authHeader);

  if (!isAuthorized) {
    return new Response(
      JSON.stringify({
        error: "UNAUTHORIZED_WORKER_TRIGGER",
        message: "Worker execution requires a valid 'Authorization: Bearer <CRON_SECRET>' header.",
      }),
      {
        status: 401,
        headers: { "content-type": "application/json" },
      },
    );
  }

  try {
    const database = getDb();
    if (!database) {
      throw new Error("DATABASE_ERROR: Database client is unconfigured or uninitialized on the server.");
    }

    const outboxResult = await processOutboxBatchFn(10, database);
    const webhookResult = await processWebhookDeliveryBatchFn(10, database);

    return new Response(
      JSON.stringify({
        ok: true,
        timestamp: new Date().toISOString(),
        outbox: outboxResult,
        webhooks: webhookResult,
      }),
      {
        status: 200,
        headers: { "content-type": "application/json" },
      },
    );
  } catch (err: any) {
    console.error("[WORKER_ENDPOINT_ERROR]", err);
    return new Response(
      JSON.stringify({
        error: "WORKER_EXECUTION_ERROR",
        message: err?.message || "Worker execution failed.",
      }),
      {
        status: 500,
        headers: { "content-type": "application/json" },
      },
    );
  }
}

// h3 swallows in-handler throws into a normal 500 Response with body
// {"unhandled":true,"message":"HTTPError"} — try/catch alone never fires for those.
async function normalizeCatastrophicSsrResponse(
  response: Response,
  request?: Request,
): Promise<Response> {
  if (response.status < 500) return response;
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) return response;

  const body = await response.clone().text();
  if (!isH3SwallowedErrorBody(body)) return response;

  const err = consumeLastCapturedError() ?? new Error(`h3 swallowed SSR error: ${body}`);
  console.error(err);

  // Return clean JSON for server function RPCs and API endpoints rather than HTML error documents
  if (isApiOrServerFnRequest(request)) {
    const message = err instanceof Error ? err.message : "Internal Server Error";
    return new Response(JSON.stringify({ error: message, message }), {
      status: 500,
      headers: { "content-type": "application/json" },
    });
  }

  return new Response(renderErrorPage(), {
    status: 500,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

function isH3SwallowedErrorBody(body: string): boolean {
  try {
    const payload = JSON.parse(body) as { unhandled?: unknown; message?: unknown };
    return payload.unhandled === true && payload.message === "HTTPError";
  } catch {
    return false;
  }
}

export default {
  /**
   * Primary HTTP request handler (supports Nitro / Cloudflare Workers / TanStack Start SSR)
   */
  async fetch(request: Request, env: CloudflareWorkerEnv | unknown, ctx: unknown) {
    await initCloudflareWorkersEnv();
    const resolvedEnv = extractWorkerEnv(request, env);
    if (resolvedEnv) {
      if (!(globalThis as any).__env__) {
        (globalThis as any).__env__ = resolvedEnv;
      }
      setCloudflareWorkerEnv(resolvedEnv);
      const reqAny = request as any;
      if (!reqAny.runtime || typeof reqAny.runtime !== "object") {
        reqAny.runtime = { name: "cloudflare" };
      }
      reqAny.runtime.cloudflare = {
        ...(reqAny.runtime.cloudflare || {}),
        env: resolvedEnv,
        ...(ctx ? { context: ctx } : {}),
      };
    }

    let normalizedRequest = request;
    if (request.url && !/^https?:\/\//i.test(request.url)) {
      const safeUrl = parseUrlSafe(request.url, getRequestOriginSafe(request));
      if (safeUrl) {
        normalizedRequest = new Request(safeUrl.toString(), request);
      }
    }

    return await runWithRequestContext(
      { request: normalizedRequest, env: resolvedEnv ?? env },
      async () => {
        const reqCtx = getRequestContext();
        try {
          const workerResponse = await handleWorkerEndpointRequest(normalizedRequest);
          if (workerResponse) {
            return workerResponse;
          }

          const handler = await getServerEntry();
          const response = await handler.fetch(normalizedRequest, resolvedEnv ?? env, ctx);
          return await normalizeCatastrophicSsrResponse(response, normalizedRequest);
        } catch (error) {
          console.error(error);

          if (isApiOrServerFnRequest(normalizedRequest)) {
            const message = error instanceof Error ? error.message : "Internal Server Error";
            return new Response(JSON.stringify({ error: message, message }), {
              status: 500,
              headers: { "content-type": "application/json" },
            });
          }

          return new Response(renderErrorPage(), {
            status: 500,
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        } finally {
          const cleanupPromise = closeRequestDbClients(reqCtx);
          const cfCtx = ctx as { waitUntil?: (p: Promise<unknown>) => void } | undefined;
          const reqWaitUntil = (
            normalizedRequest as unknown as { waitUntil?: (p: Promise<unknown>) => void }
          )?.waitUntil;
          if (typeof cfCtx?.waitUntil === "function") {
            cfCtx.waitUntil(cleanupPromise);
          } else if (typeof reqWaitUntil === "function") {
            reqWaitUntil(cleanupPromise);
          } else {
            await cleanupPromise;
          }
        }
      },
    );
  },

  /**
   * Native Cloudflare Workers Scheduled Event Handler (Cron Triggers)
   */
  async scheduled(_event: { cron?: string; scheduledTime?: number }, env: unknown, _ctx: unknown) {
    await initCloudflareWorkersEnv();
    const resolvedEnv = extractWorkerEnv(undefined, env);
    if (resolvedEnv) {
      setCloudflareWorkerEnv(resolvedEnv);
    }

    console.log(`[WORKER_CRON] Cloudflare Cron Trigger executed at ${new Date().toISOString()}`);
    try {
      const database = getDb();
      if (!database) {
        console.error("[WORKER_CRON] Database handle uninitialized.");
        return;
      }
      const outboxResult = await processOutboxBatchFn(10, database);
      const webhookResult = await processWebhookDeliveryBatchFn(10, database);
      console.log(
        `[WORKER_CRON] Batch completed. Outbox: ${outboxResult.processedCount} processed, Webhooks: ${webhookResult.deliveredCount} delivered.`,
      );
    } catch (err) {
      console.error("[WORKER_CRON] Scheduled execution error:", err);
    }
  },
};
