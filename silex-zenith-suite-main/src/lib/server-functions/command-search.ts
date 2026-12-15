import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

export const COMMAND_SEARCH_CATEGORY_LIMIT = 5;

export const commandSearchInputSchema = z.object({
  query: z.string().max(120).optional().default(""),
  workspaceId: z.string().optional(),
});

export type CommandSearchInput = z.infer<typeof commandSearchInputSchema>;

export interface CommandSearchClientItem {
  id: string;
  companyName: string;
  contactName: string | null;
  status: string;
  route: string;
}

export interface CommandSearchProjectItem {
  id: string;
  name: string;
  status: string;
  clientId: string | null;
  route: string;
}

export interface CommandSearchInvoiceItem {
  id: string;
  invoiceNumber: string;
  status: string;
  totalCents: number;
  currency: string;
  route: string;
}

export interface CommandSearchDocumentItem {
  id: string;
  title: string;
  type: "document" | "template";
  route: string;
}

export interface CommandSearchResults {
  query: string;
  isFiltered: boolean;
  clients: CommandSearchClientItem[];
  projects: CommandSearchProjectItem[];
  invoices: CommandSearchInvoiceItem[];
  documents: CommandSearchDocumentItem[];
}

/**
 * Strips control characters, trims whitespace, and caps length for safe search queries.
 */
export function normalizeSearchQuery(rawQuery: string | null | undefined): string {
  if (!rawQuery || typeof rawQuery !== "string") {
    return "";
  }
  return rawQuery
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .trim()
    .slice(0, 100);
}

/**
 * Escapes SQL LIKE wildcards so literal `%`, `_`, and `\` search predictably.
 */
export function escapeIlikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/**
 * Server Function: searchWorkspaceEntitiesFn
 * Performs a single batched, workspace-isolated search across Clients, Projects,
 * Invoices, and Documents, returning top recent records when query < 2 chars.
 */
export const searchWorkspaceEntitiesFn = createServerFn({ method: "GET" })
  .validator((data?: unknown) => commandSearchInputSchema.parse(data ?? {}))
  .handler(async ({ data }): Promise<CommandSearchResults> => {
    if (typeof window !== "undefined") {
      throw new Error(
        "[SILEX Security Guard] searchWorkspaceEntitiesFn cannot be executed in browser context.",
      );
    }

    const { runSearchWorkspaceEntities } = await import("./command-search.server");
    return runSearchWorkspaceEntities(data);
  });
