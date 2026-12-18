import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  handleAuthCallbackGet,
  parseRequestCookies,
  serializeSetCookieHeader,
} from "../src/lib/supabase/auth-callback-handler";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");
const srcDir = path.resolve(rootDir, "src");

test("1. COOKIE PARSING & SERIALIZATION — Preserves Supabase SSR cookie flags", () => {
  const parsed = parseRequestCookies(
    "sb-ref-auth-token-code-verifier=abc%2F123%3D; theme=dark; empty=",
  );
  assert.deepEqual(parsed, [
    { name: "sb-ref-auth-token-code-verifier", value: "abc/123=" },
    { name: "theme", value: "dark" },
    { name: "empty", value: "" },
  ]);

  const header = serializeSetCookieHeader("sb-ref-auth-token", "tok+123", {
    path: "/",
    maxAge: 3600,
    sameSite: "lax",
    httpOnly: false,
    secure: true,
  });
  assert.ok(header.includes("sb-ref-auth-token=tok%2B123"));
  assert.ok(header.includes("Path=/"));
  assert.ok(header.includes("Max-Age=3600"));
  assert.ok(header.includes("SameSite=Lax"));
  assert.ok(header.includes("Secure"));
  assert.equal(header.includes("HttpOnly"), false);
});

test("2. AUTH CALLBACK GET HANDLER — Redirects OAuth errors cleanly to /auth", async () => {
  const req = new Request(
    "https://silex-zenith-suite.silex-zenith.workers.dev/auth/callback?error=access_denied&error_description=User%20cancelled%20login&redirect=%2Fapp%2Fclients",
  );
  const res = await handleAuthCallbackGet(req);
  assert.ok(res, "Error callback must return a Response");
  assert.equal(res.status, 302);
  const loc = new URL(res.headers.get("location")!);
  assert.equal(loc.pathname, "/auth");
  assert.equal(loc.searchParams.get("error"), "access_denied");
  assert.equal(loc.searchParams.get("error_description"), "User cancelled login");
  assert.equal(loc.searchParams.get("redirect"), "/app/clients");
});

test("3. AUTH CALLBACK GET HANDLER — Returns null when no code or error query exists (hash fallback)", async () => {
  const req = new Request("https://silex-zenith-suite.silex-zenith.workers.dev/auth/callback");
  const res = await handleAuthCallbackGet(req);
  assert.equal(res, null);
});

test("4. AUTH CALLBACK GET HANDLER — Surfaces code exchange failures back to /auth", async () => {
  const prevUrl = process.env.VITE_SUPABASE_URL;
  const prevKey = process.env.VITE_SUPABASE_ANON_KEY;
  process.env.VITE_SUPABASE_URL = prevUrl || "https://example.supabase.co";
  process.env.VITE_SUPABASE_ANON_KEY = prevKey || "test-anon-key";

  try {
    const req = new Request(
      "http://localhost:8787/auth/callback?code=sample-code-123",
    );
    const res = await handleAuthCallbackGet(req);
    assert.ok(res, "Code callback must return a redirect Response");
    assert.equal(res.status, 302);
    const loc = new URL(res.headers.get("location")!);
    assert.equal(loc.pathname, "/auth");
    assert.ok(loc.searchParams.get("error"));
    assert.ok(loc.searchParams.get("error_description"));
  } finally {
    if (prevUrl === undefined) delete process.env.VITE_SUPABASE_URL;
    else process.env.VITE_SUPABASE_URL = prevUrl;
    if (prevKey === undefined) delete process.env.VITE_SUPABASE_ANON_KEY;
    else process.env.VITE_SUPABASE_ANON_KEY = prevKey;
  }
});

test("5. OAUTH & DEV STUB INVARIANTS — PKCE race guard, /auth error UI, and vite dev stub", () => {
  const clientSrc = fs.readFileSync(path.join(srcDir, "lib/supabase/client.ts"), "utf-8");
  assert.ok(
    clientSrc.includes("detectSessionInUrl: false"),
    "client.ts must disable detectSessionInUrl to avoid double PKCE code_verifier consumption",
  );

  const authSrc = fs.readFileSync(path.join(srcDir, "routes/auth.tsx"), "utf-8");
  assert.ok(
    authSrc.includes("search.error_description || search.error") &&
      authSrc.includes("hashParams.get(\"error_description\")"),
    "auth.tsx must surface OAuth error params from both query and hash",
  );
  assert.ok(
    authSrc.includes("oauthProvider") && authSrc.includes("if (!data?.url)"),
    "auth.tsx must track OAuth loading state and guard against missing redirect URLs",
  );

  for (const rel of [
    "lib/server-functions/workspaces.ts",
    "lib/server-functions/onboarding.ts",
    "lib/server-functions/billing.ts",
  ]) {
    const src = fs.readFileSync(path.join(srcDir, rel), "utf-8");
    assert.equal(
      /import\s+\{[^}]+\}\s+from\s+["']node:crypto["']/.test(src),
      false,
      `${rel} must not use top-level named imports from node:crypto (prevents Vite dev browser-external crash)`,
    );
  }

  const loginSrc = fs.readFileSync(path.join(srcDir, "routes/login.tsx"), "utf-8");
  assert.ok(
    loginSrc.includes('to: "/auth"'),
    "login.tsx must redirect /login requests cleanly to /auth",
  );

  const viteSrc = fs.readFileSync(path.join(rootDir, "vite.config.ts"), "utf-8");
  assert.ok(
    viteSrc.includes("cloudflareWorkersStubPlugin") && viteSrc.includes("cloudflare:workers"),
    "vite.config.ts must stub cloudflare:workers for Vite dev & client builds",
  );
});
