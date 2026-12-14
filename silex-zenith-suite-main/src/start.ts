import { createStart, createMiddleware } from "@tanstack/react-start";

import { renderErrorPage } from "./lib/error-page";

function isApiOrServerFnRequest(request?: Request): boolean {
  if (!request) return false;
  const accept = (request.headers?.get("accept") || "").toLowerCase();
  const contentType = (request.headers?.get("content-type") || "").toLowerCase();
  const url = request.url || "";
  return (
    url.includes("/_serverFn") ||
    url.includes("/_server") ||
    url.includes("/api/") ||
    accept.includes("application/json") ||
    contentType.includes("application/json") ||
    request.headers?.has("x-tsr-serverfn") ||
    request.headers?.has("x-ts-server-fn") ||
    request.headers?.has("x-tanstack-start-server-fn")
  );
}

const errorMiddleware = createMiddleware().server(async ({ next, request }) => {
  try {
    return await next();
  } catch (error) {
    if (error != null && typeof error === "object" && "statusCode" in error) {
      throw error;
    }
    console.error(error);

    // Ensure API routes and server function RPC calls receive structured JSON errors,
    // preventing raw HTML error documents from leaking into client state or banners.
    if (isApiOrServerFnRequest(request)) {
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
  }
});

export const startInstance = createStart(() => ({
  requestMiddleware: [errorMiddleware],
}));
