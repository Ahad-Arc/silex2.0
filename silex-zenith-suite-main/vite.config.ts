// @lovable.dev/vite-tanstack-config already includes the following — do NOT add them manually
// or the app will break with duplicate plugins:
//   - TanStack devtools (dev-only, first), tanstackStart, viteReact, tailwindcss, tsConfigPaths,
//     nitro (build-only using cloudflare as a default target), VITE_* env injection, @ path alias,
//     React/TanStack dedupe, error logger plugins, and sandbox detection (port/host/strictPort).
// You can pass additional config via defineConfig({ vite: { ... }, etc... }) if needed.
import { defineConfig } from "@lovable.dev/vite-tanstack-config";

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
      // In local Vite dev (`serve`) or client browser builds, stub `cloudflare:workers`
      // so `vite:import-analysis` never fails. Production SSR / Nitro builds keep
      // `cloudflare:workers` external for Cloudflare `workerd`.
      if (isServe || options?.ssr === false || this.environment?.name === "client") {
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

export default defineConfig({
  plugins: [cloudflareWorkersStubPlugin()],
  tanstackStart: {
    // Redirect TanStack Start's bundled server entry to src/server.ts (our SSR error wrapper).
    // nitro/vite builds from this
    server: { entry: "server" },
  },
});
