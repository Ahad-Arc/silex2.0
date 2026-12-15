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
import {
  COMMAND_SEARCH_CATEGORY_LIMIT,
  escapeIlikePattern,
  normalizeSearchQuery,
  type CommandSearchClientItem,
  type CommandSearchDocumentItem,
  type CommandSearchInvoiceItem,
  type CommandSearchProjectItem,
  type CommandSearchResults,
} from "./command-search";

export {
  COMMAND_SEARCH_CATEGORY_LIMIT,
  commandSearchInputSchema,
  escapeIlikePattern,
  normalizeSearchQuery,
  type CommandSearchClientItem,
  type CommandSearchDocumentItem,
  type CommandSearchInput,
  type CommandSearchInvoiceItem,
  type CommandSearchProjectItem,
  type CommandSearchResults,
} from "./command-search";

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

export async function runSearchWorkspaceEntities(data: {
  query?: string;
  workspaceId?: string;
}): Promise<CommandSearchResults> {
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
}
