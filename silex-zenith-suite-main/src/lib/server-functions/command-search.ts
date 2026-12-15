import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { and, desc, eq, ilike, isNull, or } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type * as schema from "@/db/schema";
import { getDb } from "@/db";
import { clientContacts, clients } from "@/db/schema/crm";
import { documents } from "@/db/schema/documents";
import { invoices } from "@/db/schema/finance";
import { projects } from "@/db/schema/projects";
import { requireWorkspaceAccess } from "@/lib/auth/workspace";
import { getServerAuthContext } from "@/lib/supabase/server-context";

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
 * Testable core helper that runs a single `Promise.all` batch across
 * clients, projects, invoices, and documents scoped strictly to `workspaceId`
 * and `deleted_at IS NULL`.
 */
export async function searchWorkspaceEntitiesCore(params: {
  database: PostgresJsDatabase<typeof schema>;
  workspaceId: string;
  query?: string;
}): Promise<CommandSearchResults> {
  const normalizedQuery = normalizeSearchQuery(params.query);
  const isFiltered = normalizedQuery.length >= 2;
  const pattern = isFiltered ? `%${escapeIlikePattern(normalizedQuery)}%` : "";
  const wsId = params.workspaceId;

  const clientWhere = isFiltered
    ? and(
        eq(clients.workspaceId, wsId),
        isNull(clients.deletedAt),
        or(
          ilike(clients.companyName, pattern),
          ilike(clients.website, pattern),
          ilike(clientContacts.firstName, pattern),
          ilike(clientContacts.lastName, pattern),
          ilike(clientContacts.email, pattern),
        ),
      )
    : and(eq(clients.workspaceId, wsId), isNull(clients.deletedAt));

  const projectWhere = isFiltered
    ? and(
        eq(projects.workspaceId, wsId),
        isNull(projects.deletedAt),
        or(
          ilike(projects.name, pattern),
          ilike(projects.code, pattern),
          ilike(projects.description, pattern),
        ),
      )
    : and(eq(projects.workspaceId, wsId), isNull(projects.deletedAt));

  const invoiceWhere = isFiltered
    ? and(
        eq(invoices.workspaceId, wsId),
        isNull(invoices.deletedAt),
        or(
          ilike(invoices.invoiceNumber, pattern),
          ilike(invoices.notes, pattern),
          ilike(invoices.status, pattern),
        ),
      )
    : and(eq(invoices.workspaceId, wsId), isNull(invoices.deletedAt));

  const documentWhere = isFiltered
    ? and(
        eq(documents.workspaceId, wsId),
        isNull(documents.deletedAt),
        ilike(documents.title, pattern),
      )
    : and(eq(documents.workspaceId, wsId), isNull(documents.deletedAt));

  const [rawClientRows, rawProjectRows, rawInvoiceRows, rawDocumentRows] = await Promise.all([
    params.database
      .select({
        id: clients.id,
        companyName: clients.companyName,
        status: clients.status,
        contactFirstName: clientContacts.firstName,
        contactLastName: clientContacts.lastName,
        contactIsPrimary: clientContacts.isPrimary,
      })
      .from(clients)
      .leftJoin(
        clientContacts,
        and(
          eq(clientContacts.clientId, clients.id),
          eq(clientContacts.workspaceId, wsId),
          isNull(clientContacts.deletedAt),
        ),
      )
      .where(clientWhere)
      .orderBy(desc(clients.updatedAt))
      .limit(COMMAND_SEARCH_CATEGORY_LIMIT * 3),

    params.database
      .select({
        id: projects.id,
        name: projects.name,
        status: projects.status,
        clientId: projects.clientId,
      })
      .from(projects)
      .where(projectWhere)
      .orderBy(desc(projects.updatedAt))
      .limit(COMMAND_SEARCH_CATEGORY_LIMIT),

    params.database
      .select({
        id: invoices.id,
        invoiceNumber: invoices.invoiceNumber,
        status: invoices.status,
        totalCents: invoices.totalCents,
        currency: invoices.currency,
      })
      .from(invoices)
      .where(invoiceWhere)
      .orderBy(desc(invoices.updatedAt))
      .limit(COMMAND_SEARCH_CATEGORY_LIMIT),

    params.database
      .select({
        id: documents.id,
        title: documents.title,
        isTemplate: documents.isTemplate,
      })
      .from(documents)
      .where(documentWhere)
      .orderBy(desc(documents.updatedAt))
      .limit(COMMAND_SEARCH_CATEGORY_LIMIT),
  ]);

  // Deduplicate joined client rows while preferring the primary contact name
  const clientMap = new Map<string, CommandSearchClientItem & { _hasPrimary: boolean }>();
  for (const row of rawClientRows) {
    const fullContactName = [row.contactFirstName, row.contactLastName]
      .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
      .join(" ")
      .trim();
    const contactName = fullContactName.length > 0 ? fullContactName : null;
    const existing = clientMap.get(row.id);

    if (!existing) {
      if (clientMap.size >= COMMAND_SEARCH_CATEGORY_LIMIT) {
        continue;
      }
      clientMap.set(row.id, {
        id: row.id,
        companyName: row.companyName,
        contactName,
        status: row.status,
        route: `/app/clients/${row.id}`,
        _hasPrimary: Boolean(row.contactIsPrimary),
      });
    } else if (!existing._hasPrimary && row.contactIsPrimary && contactName) {
      existing.contactName = contactName;
      existing._hasPrimary = true;
    } else if (!existing.contactName && contactName) {
      existing.contactName = contactName;
    }
  }

  const clientResults: CommandSearchClientItem[] = Array.from(clientMap.values()).map(
    ({ _hasPrimary: _ignored, ...rest }) => rest,
  );

  const projectResults: CommandSearchProjectItem[] = rawProjectRows
    .slice(0, COMMAND_SEARCH_CATEGORY_LIMIT)
    .map((p) => ({
      id: p.id,
      name: p.name,
      status: p.status,
      clientId: p.clientId ?? null,
      route: p.clientId ? `/app/clients/${p.clientId}` : "/app/projects",
    }));

  const invoiceResults: CommandSearchInvoiceItem[] = rawInvoiceRows
    .slice(0, COMMAND_SEARCH_CATEGORY_LIMIT)
    .map((inv) => ({
      id: inv.id,
      invoiceNumber: inv.invoiceNumber,
      status: inv.status,
      totalCents: Number(inv.totalCents ?? 0),
      currency: inv.currency || "USD",
      route: `/app/invoices/${inv.id}`,
    }));

  const documentResults: CommandSearchDocumentItem[] = rawDocumentRows
    .slice(0, COMMAND_SEARCH_CATEGORY_LIMIT)
    .map((doc) => ({
      id: doc.id,
      title: doc.title,
      type: doc.isTemplate ? "template" : "document",
      route: `/app/documents/${doc.id}`,
    }));

  return {
    query: normalizedQuery,
    isFiltered,
    clients: clientResults,
    projects: projectResults,
    invoices: invoiceResults,
    documents: documentResults,
  };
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

    await getServerAuthContext();
    const auth = await requireWorkspaceAccess({ workspaceId: data.workspaceId });

    const database = getDb();
    if (!database) {
      throw new Error(
        "DATABASE_ERROR: Database client is unconfigured or uninitialized on the server.",
      );
    }

    return searchWorkspaceEntitiesCore({
      database,
      workspaceId: auth.workspaceId,
      query: data.query,
    });
  });
