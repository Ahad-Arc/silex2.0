import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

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

/**
 * Server Function: exportInvoicePdfFn
 * Renders an invoice to PDF using pure-JS `pdf-lib`, uploads to `silex-exports`,
 * and returns a signed download URL.
 */
export const exportInvoicePdfFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => exportInvoicePdfInputSchema.parse(data))
  .handler(async ({ data }): Promise<ExportInvoicePdfResult> => {
    if (typeof window !== "undefined") {
      throw new Error(
        "[SILEX Security Guard] exportInvoicePdfFn cannot be executed in browser context.",
      );
    }
    const { exportInvoicePdfCore } = await import("./invoice-export.server");
    return exportInvoicePdfCore(data);
  });
