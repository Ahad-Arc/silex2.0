/**
 * SILEX 2.0 — Storage Subsystem Entrypoint & Provider Factory
 *
 * Implements a clean vendor-neutral storage boundary.
 * Defaults safely to DisabledStorageProvider ($0 student mode) when physical
 * cloud storage is not provisioned. Supports LocalDevStorageProvider for local
 * development and SupabaseStorageProvider for production.
 */

import { DisabledStorageProvider } from "./providers/disabled";
import { SupabaseStorageProvider } from "./providers/supabase";
import { getServerSecret, isCloudflareWorkerRuntime } from "@/lib/server-env";
import type {
  DeleteObjectParams,
  DeleteObjectResult,
  SignedDownloadUrlParams,
  SignedDownloadResult,
  SignedUploadUrlParams,
  SignedUploadResult,
  StorageMode,
  StorageProvider,
  StorageStatusInfo,
} from "./types";

export * from "./types";
export * from "./validation";
export { DisabledStorageProvider } from "./providers/disabled";
export { SupabaseStorageProvider } from "./providers/supabase";

let activeProvider: StorageProvider | null = null;
let cachedModeKey: string | null = null;

function assertLocalStorageAllowed(): void {
  if (typeof window !== "undefined" || isCloudflareWorkerRuntime()) {
    throw new Error(
      "LOCAL_STORAGE_UNAVAILABLE: Local filesystem storage is not supported on Cloudflare Workers. Configure Supabase Storage or disabled mode.",
    );
  }
}

function createLocalStorageProviderSync(): StorageProvider {
  assertLocalStorageAllowed();
  const getBuiltinModule = (
    process as unknown as { getBuiltinModule?: (id: string) => unknown }
  )?.getBuiltinModule;
  const nodeModule = getBuiltinModule?.("module") as
    | { createRequire?: (url: string) => (id: string) => Record<string, unknown> }
    | undefined;
  const req = nodeModule?.createRequire?.(import.meta.url);
  if (!req) {
    throw new Error(
      "LOCAL_STORAGE_UNAVAILABLE: Unable to load LocalDevStorageProvider synchronously in this environment.",
    );
  }
  const mod = req("./providers/" + "local") as {
    LocalDevStorageProvider: new () => StorageProvider;
  };
  return new mod.LocalDevStorageProvider();
}

async function createLocalStorageProviderAsync(): Promise<StorageProvider> {
  assertLocalStorageAllowed();
  const localSpecifier = ["./providers", "local"].join("/");
  const mod = (await import(/* @vite-ignore */ localSpecifier)) as {
    LocalDevStorageProvider: new () => StorageProvider;
  };
  return new mod.LocalDevStorageProvider();
}

function resolveDefaultStorageMode(): StorageMode {
  const configuredMode = (
    getServerSecret("STORAGE_MODE") ||
    getServerSecret("VITE_STORAGE_MODE") ||
    ""
  )
    .trim()
    .toLowerCase();

  if (configuredMode === "disabled") {
    return "disabled";
  }

  if (configuredMode === "supabase") {
    return "supabase";
  }

  if (configuredMode === "local" && !isCloudflareWorkerRuntime()) {
    return "local";
  }

  const hasSupabaseUrl = Boolean(
    getServerSecret("SUPABASE_URL") || getServerSecret("VITE_SUPABASE_URL"),
  );
  const hasServiceRole = Boolean(getServerSecret("SUPABASE_SERVICE_ROLE_KEY"));

  if (isCloudflareWorkerRuntime() || (hasSupabaseUrl && hasServiceRole)) {
    return "supabase";
  }

  return "disabled";
}

/**
 * Resolves the active StorageProvider based on environment configuration.
 *
 * Evaluation Order:
 * 1. Explicit overrideMode (throws if "local" is requested on Cloudflare Workers)
 * 2. STORAGE_MODE / VITE_STORAGE_MODE ("disabled", "supabase", or Node-only "local")
 * 3. Cloudflare Workers runtime or configured SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY -> SupabaseStorageProvider
 * 4. Safe fallback -> DisabledStorageProvider ($0 invariant, metadata-only mode)
 */
export function getStorageProvider(overrideMode?: StorageMode): StorageProvider {
  if (overrideMode) {
    switch (overrideMode) {
      case "local":
        return createLocalStorageProviderSync();
      case "supabase":
        return new SupabaseStorageProvider();
      case "disabled":
      default:
        return new DisabledStorageProvider();
    }
  }

  const mode = resolveDefaultStorageMode();
  if (!isCloudflareWorkerRuntime() && activeProvider && cachedModeKey === mode) {
    return activeProvider;
  }

  let provider: StorageProvider;
  if (mode === "local") {
    provider = createLocalStorageProviderSync();
  } else if (mode === "supabase") {
    provider = new SupabaseStorageProvider();
  } else {
    provider = new DisabledStorageProvider();
  }

  if (!isCloudflareWorkerRuntime()) {
    activeProvider = provider;
    cachedModeKey = mode;
  }

  return provider;
}

/**
 * Async variant of getStorageProvider that uses a guarded Node-only dynamic import
 * for LocalDevStorageProvider without bundling disk filesystem modules in Cloudflare Workers.
 */
export async function resolveStorageProvider(
  overrideMode?: StorageMode,
): Promise<StorageProvider> {
  const mode = overrideMode ?? resolveDefaultStorageMode();
  switch (mode) {
    case "local":
      return createLocalStorageProviderAsync();
    case "supabase":
      return new SupabaseStorageProvider();
    case "disabled":
    default:
      return new DisabledStorageProvider();
  }
}

/**
 * Resets the cached active provider instance (primarily useful for test environments).
 */
export function resetStorageProvider(): void {
  activeProvider = null;
  cachedModeKey = null;
}

/**
 * Convenient wrapper for obtaining current storage status.
 */
export async function getStorageStatusInfo(
  overrideMode?: StorageMode,
): Promise<StorageStatusInfo> {
  const provider = await resolveStorageProvider(overrideMode);
  return provider.getStorageStatus();
}

/**
 * Convenient wrapper for requesting a signed upload URL.
 */
export async function requestSignedUploadUrl(
  params: SignedUploadUrlParams,
  overrideMode?: StorageMode,
): Promise<SignedUploadResult> {
  const provider = await resolveStorageProvider(overrideMode);
  return provider.getSignedUploadUrl(params);
}

/**
 * Convenient wrapper for requesting a signed download URL.
 */
export async function requestSignedDownloadUrl(
  params: SignedDownloadUrlParams,
  overrideMode?: StorageMode,
): Promise<SignedDownloadResult> {
  const provider = await resolveStorageProvider(overrideMode);
  return provider.getSignedDownloadUrl(params);
}

/**
 * Convenient wrapper for deleting a storage object.
 */
export async function deleteStorageObject(
  params: DeleteObjectParams,
  overrideMode?: StorageMode,
): Promise<DeleteObjectResult> {
  const provider = await resolveStorageProvider(overrideMode);
  return provider.deleteObject(params);
}
