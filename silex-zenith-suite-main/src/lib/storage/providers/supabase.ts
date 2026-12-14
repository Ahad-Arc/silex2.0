/**
 * SILEX 2.0 — Supabase Storage Provider (Optional Production Adapter)
 *
 * Production adapter for Supabase Storage buckets (silex-documents, silex-avatars).
 * Gracefully handles unprovisioned bucket states without throwing or blocking local development.
 */

import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type {
  DeleteObjectParams,
  DeleteObjectResult,
  SignedDownloadUrlParams,
  SignedDownloadResult,
  SignedUploadUrlParams,
  SignedUploadResult,
  StorageProvider,
  StorageStatusInfo,
  UploadObjectParams,
  UploadObjectResult,
  DownloadObjectParams,
  DownloadObjectResult,
} from "../types";
import {
  ALLOWED_DOCUMENT_MIME_TYPES,
  MAX_DOCUMENT_ATTACHMENT_SIZE_BYTES,
  SILEX_STORAGE_BUCKETS,
  isPublicStorageBucket,
} from "../types";
import { verifyStoragePathTenantOwnership } from "../validation";
import { getSupabaseEnv } from "@/lib/supabase/config";
import { getServerSecret } from "@/lib/server-env";

function formatSupabaseStorageError(bucketName: string, rawMessage?: string): string {
  const msg = rawMessage?.trim() || "";
  const lower = msg.toLowerCase();
  if (lower.includes("bucket not found") || lower.includes("not found")) {
    return `SUPABASE_BUCKET_MISSING: Supabase Storage bucket "${bucketName}" was not found. Create the "${bucketName}" bucket in Supabase Dashboard -> Storage (or run storage bucket migrations).`;
  }
  return `SUPABASE_STORAGE_ERROR: ${msg || "Storage operation failed."}`;
}

export class SupabaseStorageProvider implements StorageProvider {
  readonly mode = "supabase" as const;
  readonly providerName = "Supabase Cloud Storage";

  private client: SupabaseClient | null = null;
  private defaultBucket: string;

  constructor(bucket: string = SILEX_STORAGE_BUCKETS.DOCUMENTS) {
    this.defaultBucket = bucket;
  }

  private getClient(): SupabaseClient | null {
    if (this.client) return this.client;

    const { supabaseUrl, supabaseAnonKey } = getSupabaseEnv();
    const serviceRoleKey = getServerSecret("SUPABASE_SERVICE_ROLE_KEY");

    const apiKey = serviceRoleKey || supabaseAnonKey;
    if (supabaseUrl && apiKey) {
      try {
        this.client = createClient(supabaseUrl, apiKey, {
          auth: { persistSession: false },
        });
      } catch {
        this.client = null;
      }
    }
    return this.client;
  }

  get isConfigured(): boolean {
    return this.getClient() !== null;
  }

  getStorageStatus(): StorageStatusInfo {
    return {
      mode: "supabase",
      isConfigured: this.isConfigured,
      providerName: this.providerName,
      bucket: this.defaultBucket,
      maxFileSizeBytes: MAX_DOCUMENT_ATTACHMENT_SIZE_BYTES,
      allowedMimeTypes: ALLOWED_DOCUMENT_MIME_TYPES,
      notice: this.isConfigured
        ? "Supabase Cloud Storage is configured and ready for physical file uploads."
        : "Supabase credentials are not fully configured. Cloud storage is currently inactive.",
    };
  }

  async getSignedUploadUrl(
    params: SignedUploadUrlParams
  ): Promise<SignedUploadResult> {
    const client = this.getClient();
    if (!client) {
      return {
        success: false,
        mode: "supabase",
        storagePath: params.storagePath,
        bucket: params.bucket || this.defaultBucket,
        error:
          "STORAGE_UNCONFIGURED: Supabase Storage client is uninitialized. Configure SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.",
      };
    }

    if (!verifyStoragePathTenantOwnership(params.storagePath, params.workspaceId)) {
      return {
        success: false,
        mode: "supabase",
        storagePath: params.storagePath,
        bucket: params.bucket || this.defaultBucket,
        error: "ACCESS_DENIED: Cross-tenant storage path access prohibited.",
      };
    }

    const bucketName = params.bucket || this.defaultBucket;

    try {
      const { data, error } = await client.storage
        .from(bucketName)
        .createSignedUploadUrl(params.storagePath);

      if (error || !data) {
        return {
          success: false,
          mode: "supabase",
          storagePath: params.storagePath,
          bucket: bucketName,
          error: formatSupabaseStorageError(
            bucketName,
            error?.message || "Failed to create signed upload URL. Verify bucket exists.",
          ),
        };
      }

      return {
        success: true,
        mode: "supabase",
        storagePath: params.storagePath,
        bucket: bucketName,
        uploadUrl: data.signedUrl,
        token: data.token,
      };
    } catch (err) {
      return {
        success: false,
        mode: "supabase",
        storagePath: params.storagePath,
        bucket: bucketName,
        error: `SUPABASE_STORAGE_EXCEPTION: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async getSignedDownloadUrl(
    params: SignedDownloadUrlParams
  ): Promise<SignedDownloadResult> {
    const client = this.getClient();
    if (!client) {
      return {
        success: false,
        mode: "supabase",
        storagePath: params.storagePath,
        isAvailable: false,
        error: "STORAGE_UNCONFIGURED: Supabase Storage client is uninitialized.",
      };
    }

    if (!verifyStoragePathTenantOwnership(params.storagePath, params.workspaceId)) {
      return {
        success: false,
        mode: "supabase",
        storagePath: params.storagePath,
        isAvailable: false,
        error: "ACCESS_DENIED: Cross-tenant storage path access prohibited.",
      };
    }

    const bucketName = params.bucket || this.defaultBucket;
    const expiresIn = params.expiresInSeconds || 3600;

    try {
      // Public buckets (e.g. silex-avatars) serve permanent public URLs instead of short-lived signed URLs
      if (isPublicStorageBucket(bucketName)) {
        const { data } = client.storage
          .from(bucketName)
          .getPublicUrl(params.storagePath);

        if (!data?.publicUrl) {
          return {
            success: false,
            mode: "supabase",
            storagePath: params.storagePath,
            isAvailable: false,
            error: formatSupabaseStorageError(
              bucketName,
              "Failed to generate public URL.",
            ),
          };
        }

        return {
          success: true,
          mode: "supabase",
          storagePath: params.storagePath,
          downloadUrl: data.publicUrl,
          isAvailable: true,
        };
      }

      // Private buckets (silex-documents, silex-exports) require time-limited signed URLs
      const { data, error } = await client.storage
        .from(bucketName)
        .createSignedUrl(params.storagePath, expiresIn);

      if (error || !data) {
        return {
          success: false,
          mode: "supabase",
          storagePath: params.storagePath,
          isAvailable: false,
          error: formatSupabaseStorageError(
            bucketName,
            error?.message || "Failed to generate signed download URL.",
          ),
        };
      }

      return {
        success: true,
        mode: "supabase",
        storagePath: params.storagePath,
        downloadUrl: data.signedUrl,
        isAvailable: true,
        expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString(),
      };
    } catch (err) {
      return {
        success: false,
        mode: "supabase",
        storagePath: params.storagePath,
        isAvailable: false,
        error: `SUPABASE_STORAGE_EXCEPTION: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async deleteObject(params: DeleteObjectParams): Promise<DeleteObjectResult> {
    const client = this.getClient();
    if (!client) {
      return { success: false, error: "STORAGE_UNCONFIGURED: Supabase client uninitialized." };
    }

    if (!verifyStoragePathTenantOwnership(params.storagePath, params.workspaceId)) {
      return { success: false, error: "ACCESS_DENIED: Cross-tenant storage path access prohibited." };
    }

    const bucketName = params.bucket || this.defaultBucket;

    try {
      const { error } = await client.storage
        .from(bucketName)
        .remove([params.storagePath]);

      if (error) {
        return { success: false, error: formatSupabaseStorageError(bucketName, error.message) };
      }

      return { success: true };
    } catch (err) {
      return {
        success: false,
        error: `SUPABASE_STORAGE_EXCEPTION: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async uploadObject(params: UploadObjectParams): Promise<UploadObjectResult> {
    const client = this.getClient();
    const bucketName = params.bucket || this.defaultBucket;
    if (!client) {
      return {
        success: false,
        storagePath: params.storagePath,
        bucket: bucketName,
        error:
          "STORAGE_UNCONFIGURED: Supabase Storage client is uninitialized. Configure SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.",
      };
    }

    if (!verifyStoragePathTenantOwnership(params.storagePath, params.workspaceId)) {
      return {
        success: false,
        storagePath: params.storagePath,
        bucket: bucketName,
        error: "ACCESS_DENIED: Cross-tenant storage path access prohibited.",
      };
    }

    try {
      const { error } = await client.storage
        .from(bucketName)
        .upload(params.storagePath, params.data, {
          contentType: params.contentType,
          upsert: params.upsert ?? true,
        });

      if (error) {
        return {
          success: false,
          storagePath: params.storagePath,
          bucket: bucketName,
          error: formatSupabaseStorageError(bucketName, error.message),
        };
      }

      return {
        success: true,
        storagePath: params.storagePath,
        bucket: bucketName,
      };
    } catch (err) {
      return {
        success: false,
        storagePath: params.storagePath,
        bucket: bucketName,
        error: `SUPABASE_STORAGE_EXCEPTION: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async downloadObject(params: DownloadObjectParams): Promise<DownloadObjectResult> {
    const client = this.getClient();
    const bucketName = params.bucket || this.defaultBucket;
    if (!client) {
      return {
        success: false,
        storagePath: params.storagePath,
        bucket: bucketName,
        error:
          "STORAGE_UNCONFIGURED: Supabase Storage client is uninitialized. Configure SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.",
      };
    }

    if (!verifyStoragePathTenantOwnership(params.storagePath, params.workspaceId)) {
      return {
        success: false,
        storagePath: params.storagePath,
        bucket: bucketName,
        error: "ACCESS_DENIED: Cross-tenant storage path access prohibited.",
      };
    }

    try {
      const { data, error } = await client.storage
        .from(bucketName)
        .download(params.storagePath);

      if (error || !data) {
        return {
          success: false,
          storagePath: params.storagePath,
          bucket: bucketName,
          error: formatSupabaseStorageError(
            bucketName,
            error?.message || "Failed to download object from storage.",
          ),
        };
      }

      const arrayBuffer = await data.arrayBuffer();
      return {
        success: true,
        storagePath: params.storagePath,
        bucket: bucketName,
        data: new Uint8Array(arrayBuffer),
      };
    } catch (err) {
      return {
        success: false,
        storagePath: params.storagePath,
        bucket: bucketName,
        error: `SUPABASE_STORAGE_EXCEPTION: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
}
