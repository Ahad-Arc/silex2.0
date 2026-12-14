import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { and, desc, eq, isNull } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type * as schema from "@/db/schema";
import {
  clientContacts,
  clients,
  invoiceItems,
  invoices,
  payments,
  users,
  workspaceSettings,
  workspaces,
} from "@/db/schema";
import { getDb } from "@/db";
import { getServerAuthContext } from "@/lib/supabase/server-context";
import { requireWorkspaceAccess } from "@/lib/auth/workspace";
import { buildInvoicePdfBytes } from "@/lib/pdf/invoice-pdf";
import {
  SILEX_STORAGE_BUCKETS,
  SupabaseStorageProvider,
  type StorageProvider,
  type UploadObjectParams,
  type UploadObjectResult,
} from "@/lib/storage";

export const exportInvoicePdfInputSchema = z.object({
  invoiceId: z.string().min(1, "Invoice ID is required"),
  workspaceId: z.string().optional(),
});

export interface ExportInvoicePdfResult {
  downloadUrl: string;
  expiresAt: string;
  fileName: string;
  storagePath: string;
  sizeBytes: number;
}

export interface InvoiceExportStorageAdapter
  extends Pick<StorageProvider, "getSignedDownloadUrl"> {
  uploadObject(params: UploadObjectParams): Promise<UploadObjectResult>;
}

export interface ExportInvoicePdfDependencies {
  getServerAuthContext?: typeof getServerAuthContext;
  requireWorkspaceAccess?: typeof requireWorkspaceAccess;
  getDb?: typeof getDb;
  createStorageProvider?: () => InvoiceExportStorageAdapter;
}

/**
 * Core batched server-side PDF invoice exporter (testable with injected deps).
 */
export async function exportInvoicePdfCore(
  input: { invoiceId: string; workspaceId?: string },
  deps: ExportInvoicePdfDependencies = {},
): Promise<ExportInvoicePdfResult> {
  const resolveAuth = deps.getServerAuthContext ?? getServerAuthContext;
  const resolveWorkspace = deps.requireWorkspaceAccess ?? requireWorkspaceAccess;
  const resolveDb = deps.getDb ?? getDb;

  await resolveAuth();
  const auth = await resolveWorkspace({ workspaceId: input.workspaceId });

  const database = resolveDb() as PostgresJsDatabase<typeof schema> | null;
  if (!database) {
    throw new Error("DATABASE_ERROR: Database client is uninitialized.");
  }

  // Batch 1 (parallel): Invoice + Client + Primary Contact + Workspace + Owner Email,
  // alongside Line Items, Payments, and Workspace Settings.
  const [invoiceRows, itemRows, paymentRows, settingsRows] = await Promise.all([
    database
      .select({
        invoice: invoices,
        client: clients,
        contact: clientContacts,
        workspace: workspaces,
        owner: {
          email: users.email,
        },
      })
      .from(invoices)
      .leftJoin(
        clients,
        and(eq(invoices.clientId, clients.id), eq(clients.workspaceId, auth.workspaceId)),
      )
      .leftJoin(
        clientContacts,
        and(
          eq(clientContacts.clientId, clients.id),
          eq(clientContacts.workspaceId, auth.workspaceId),
          eq(clientContacts.isPrimary, true),
          isNull(clientContacts.deletedAt),
        ),
      )
      .leftJoin(workspaces, eq(invoices.workspaceId, workspaces.id))
      .leftJoin(users, eq(workspaces.ownerId, users.id))
      .where(
        and(
          eq(invoices.id, input.invoiceId),
          eq(invoices.workspaceId, auth.workspaceId),
          isNull(invoices.deletedAt),
        ),
      )
      .limit(1),
    database
      .select()
      .from(invoiceItems)
      .where(
        and(
          eq(invoiceItems.invoiceId, input.invoiceId),
          eq(invoiceItems.workspaceId, auth.workspaceId),
        ),
      )
      .orderBy(invoiceItems.position),
    database
      .select()
      .from(payments)
      .where(
        and(
          eq(payments.invoiceId, input.invoiceId),
          eq(payments.workspaceId, auth.workspaceId),
        ),
      )
      .orderBy(desc(payments.paidAt)),
    database
      .select()
      .from(workspaceSettings)
      .where(eq(workspaceSettings.workspaceId, auth.workspaceId))
      .limit(1),
  ]);

  if (invoiceRows.length === 0) {
    throw new Error("NOT_FOUND: Invoice not found or access denied.");
  }

  const { invoice, client, contact, workspace, owner } = invoiceRows[0];
  const wsSettings = settingsRows[0] ?? null;

  const safeInvoiceNumber =
    invoice.invoiceNumber.replace(/[^a-zA-Z0-9._-]/g, "_") || invoice.id;
  const fileName = `${safeInvoiceNumber}.pdf`;
  const storagePath = `workspaces/${auth.workspaceId}/invoices/${safeInvoiceNumber}-${Date.now()}.pdf`;

  const pdfBytes = await buildInvoicePdfBytes({
    invoice: {
      id: invoice.id,
      invoiceNumber: invoice.invoiceNumber,
      status: invoice.status,
      currency: invoice.currency || wsSettings?.defaultCurrency || "USD",
      subtotalCents: invoice.subtotalCents || 0,
      taxCents: invoice.taxCents || 0,
      discountCents: invoice.discountCents || 0,
      totalCents: invoice.totalCents || 0,
      amountPaidCents: invoice.amountPaidCents || 0,
      issueDate: invoice.issueDate.toISOString(),
      dueDate: invoice.dueDate.toISOString(),
      notes: invoice.notes ?? null,
      terms: invoice.terms ?? null,
    },
    workspace: {
      name: workspace?.name || auth.workspace?.name || "SILEX Workspace",
      contactEmail: owner?.email || null,
      taxId: wsSettings?.taxId ?? null,
    },
    client: client
      ? {
          companyName: client.companyName,
          contactName: contact ? `${contact.firstName} ${contact.lastName}`.trim() : null,
          contactEmail: contact?.email ?? null,
          contactPhone: contact?.phone ?? null,
          website: client.website ?? null,
          billingAddress: client.billingAddress ?? null,
        }
      : null,
    items: itemRows.map((item) => ({
      description: item.description,
      quantity: Number(item.quantity),
      unitPriceCents: item.unitPriceCents,
      amountCents: item.amountCents,
    })),
    payments: paymentRows.map((p) => ({
      amountCents: p.amountCents,
      currency: p.currency,
      paymentMethod: p.paymentMethod,
      paidAt: p.paidAt.toISOString(),
      transactionReference: p.transactionReference ?? null,
    })),
  });

  const storage = deps.createStorageProvider
    ? deps.createStorageProvider()
    : new SupabaseStorageProvider(SILEX_STORAGE_BUCKETS.EXPORTS);

  const uploadResult = await storage.uploadObject({
    workspaceId: auth.workspaceId,
    storagePath,
    data: pdfBytes,
    contentType: "application/pdf",
    bucket: SILEX_STORAGE_BUCKETS.EXPORTS,
    upsert: true,
  });

  if (!uploadResult.success) {
    throw new Error(
      uploadResult.error ||
        `STORAGE_UPLOAD_FAILED: Failed to upload invoice PDF to ${SILEX_STORAGE_BUCKETS.EXPORTS}.`,
    );
  }

  const signedDownload = await storage.getSignedDownloadUrl({
    workspaceId: auth.workspaceId,
    storagePath,
    bucket: SILEX_STORAGE_BUCKETS.EXPORTS,
    expiresInSeconds: 3600,
  });

  if (!signedDownload.success || !signedDownload.isAvailable || !signedDownload.downloadUrl) {
    throw new Error(
      signedDownload.error ||
        signedDownload.notice ||
        `STORAGE_DOWNLOAD_FAILED: Failed to create signed URL in ${SILEX_STORAGE_BUCKETS.EXPORTS}.`,
    );
  }

  return {
    downloadUrl: signedDownload.downloadUrl,
    expiresAt:
      signedDownload.expiresAt || new Date(Date.now() + 3600 * 1000).toISOString(),
    fileName,
    storagePath,
    sizeBytes: pdfBytes.byteLength,
  };
}

/**
 * Server Function: exportInvoicePdfFn
 * Renders an invoice to PDF using pure-JS `pdf-lib`, uploads to `silex-exports`,
 * and returns a signed download URL.
 */
export const exportInvoicePdfFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => exportInvoicePdfInputSchema.parse(data))
  .handler(async ({ data }): Promise<ExportInvoicePdfResult> => {
    return exportInvoicePdfCore(data);
  });
