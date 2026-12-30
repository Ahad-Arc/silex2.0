// @lovable.dev/vite-tanstack-config already includes the following — do NOT add them manually
// or the app will break with duplicate plugins:
//   - TanStack devtools (dev-only, first), tanstackStart, viteReact, tailwindcss, tsConfigPaths,
//     nitro (build-only using cloudflare as a default target), VITE_* env injection, @ path alias,
//     React/TanStack dedupe, error logger plugins, and sandbox detection (port/host/strictPort).
// You can pass additional config via defineConfig({ vite: { ... }, etc... }) if needed.
import { defineConfig } from "@lovable.dev/vite-tanstack-config";
import { loadEnv } from "vite";

const isVercelBuild = Boolean(process.env.VERCEL);

function resolveBuildPublicSupabaseDefines(mode: string): Record<string, string> {
  const allEnv = {
    ...loadEnv(mode, process.cwd(), ""),
    ...process.env,
  };
  const defines: Record<string, string> = {};

  const resolvedUrl =
    allEnv.VITE_SUPABASE_URL ||
    allEnv.NEXT_PUBLIC_SUPABASE_URL ||
    allEnv.SUPABASE_URL;
  if (!allEnv.VITE_SUPABASE_URL && resolvedUrl) {
    defines["import.meta.env.VITE_SUPABASE_URL"] = JSON.stringify(resolvedUrl);
  }

  const resolvedAnonKey =
    allEnv.VITE_SUPABASE_ANON_KEY ||
    allEnv.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
    allEnv.SUPABASE_ANON_KEY ||
    allEnv.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
    allEnv.SUPABASE_PUBLISHABLE_KEY;
  if (!allEnv.VITE_SUPABASE_ANON_KEY && resolvedAnonKey) {
    defines["import.meta.env.VITE_SUPABASE_ANON_KEY"] = JSON.stringify(resolvedAnonKey);
  }

  return defines;
}

function cloudflareWorkersStubPlugin() {
  const virtualId = "\0virtual:cloudflare-workers-stub";
  let isServe = false;

  return {
    name: "silex:cloudflare-workers-stub",
    enforce: "pre" as const,
    configResolved(config: { command: string }) {
      isServe = config.command === "serve";
    },
    resolveId(
      this: { environment?: { name?: string } },
      id: string,
      _importer?: string,
      options?: { ssr?: boolean },
    ) {
      if (id !== "cloudflare:workers") {
        return null;
      }
      // In local Vite dev (`serve`), Vercel Node.js builds, or client browser builds,
      // stub `cloudflare:workers` so Vite/Node never fail resolving it. Production
      // Cloudflare SSR/Nitro builds keep `cloudflare:workers` external for `workerd`.
      if (
        isServe ||
        isVercelBuild ||
        options?.ssr === false ||
        this.environment?.name === "client"
      ) {
        return virtualId;
      }
      return null;
    },
    load(id: string) {
      if (id === virtualId) {
        return "export const env = undefined;\nexport default { env };\n";
      }
      return null;
    },
  };
}

export default defineConfig(({ mode }) => ({
  ...(isVercelBuild ? { nitro: { preset: "vercel" } } : {}),
  vite: {
    define: resolveBuildPublicSupabaseDefines(mode),
  },
  plugins: [cloudflareWorkersStubPlugin()],
  tanstackStart: {
    // Redirect TanStack Start's bundled server entry to src/server.ts (our SSR error wrapper).
    // nitro/vite builds from this
    server: { entry: "server" },
  },
}));
