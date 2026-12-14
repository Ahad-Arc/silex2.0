import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { and, desc, eq, isNull, or, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type * as schema from "@/db/schema";
import {
  attachments,
  clientContacts,
  clientNotes,
  clients,
  documents,
  invoices,
  payments,
  projects,
  tasks,
  users,
} from "@/db/schema";
import { getDb } from "@/db";
import { getServerAuthContext } from "@/lib/supabase/server-context";
import { requireWorkspaceAccess } from "@/lib/auth/workspace";
import { getAIConfig, getAIProvider, type AIProvider } from "@/lib/ai";
import {
  SILEX_STORAGE_BUCKETS,
  generateStoragePath,
  requestSignedUploadUrl,
  sanitizeFileName,
  validateAttachmentFile,
} from "@/lib/storage";

export const clientHubInputSchema = z.object({
  clientId: z.string().min(1, "Client ID is required"),
  workspaceId: z.string().optional(),
});

export const createClientDocumentUploadUrlInputSchema = z.object({
  clientId: z.string().min(1, "Client ID is required"),
  fileName: z.string().min(1, "File name is required").max(255),
  fileSizeBytes: z.number().int().positive("File size must be positive"),
  mimeType: z.string().min(1, "MIME type is required").max(100),
  workspaceId: z.string().optional(),
});

export type ClientHealthStatus = "Healthy" | "Needs Attention" | "At Risk";

export interface ClientTimelineItem {
  id: string;
  type: "project" | "invoice" | "payment" | "document";
  title: string;
  subtitle: string;
  timestamp: string;
  status?: string;
  amountCents?: number;
  currency?: string;
  entityId: string;
  href?: string;
}

export interface ClientHubMetrics {
  totalBilled: number;
  totalPaid: number;
  outstandingBalance: number;
  activeProjectsCount: number;
  completedProjectsCount: number;
  documentsCount: number;
}

export interface ClientHubStats {
  lifetimeValueCents: number;
  totalInvoicedCents: number;
  outstandingCents: number;
  averageInvoiceCents: number;
  invoicesCount: number;
  projectsCount: number;
}

export interface ClientHubData {
  client: {
    id: string;
    workspaceId: string;
    companyName: string;
    website: string | null;
    status: string;
    currency: string;
    billingAddress: Record<string, any>;
    shippingAddress: Record<string, any>;
    customFields: Record<string, any>;
    createdAt: string;
    updatedAt: string;
  };
  contacts: Array<{
    id: string;
    firstName: string;
    lastName: string;
    email: string;
    phone: string | null;
    jobTitle: string | null;
    isPrimary: boolean;
  }>;
  notes: Array<{
    id: string;
    content: string;
    isPinned: boolean;
    authorId: string;
    author: {
      name: string;
      avatarUrl: string | null;
    };
    createdAt: string;
    updatedAt: string;
  }>;
  projects: Array<{
    id: string;
    name: string;
    code: string | null;
    description: string | null;
    status: string;
    budgetCents: number;
    startDate: string | null;
    dueDate: string | null;
    createdAt: string;
    totalTasks: number;
    completedTasks: number;
    progressPercent: number;
  }>;
  invoices: Array<{
    id: string;
    invoiceNumber: string;
    status: string;
    currency: string;
    totalCents: number;
    amountPaidCents: number;
    balanceCents: number;
    issueDate: string;
    dueDate: string;
    createdAt: string;
  }>;
  payments: Array<{
    id: string;
    invoiceId: string;
    invoiceNumber: string;
    amountCents: number;
    currency: string;
    paymentMethod: string;
    transactionReference: string | null;
    paidAt: string;
  }>;
  documents: Array<{
    id: string;
    title: string;
    kind: "document";
    isTemplate: boolean;
    createdAt: string;
    updatedAt: string;
  }>;
  attachments: Array<{
    id: string;
    fileName: string;
    fileSizeBytes: number;
    mimeType: string;
    storagePath: string;
    attachedToType: string | null;
    attachedToId: string | null;
    createdAt: string;
  }>;
  metrics: ClientHubMetrics;
  stats: ClientHubStats;
  timeline: ClientTimelineItem[];
}

export interface ClientAiBrief {
  accountHealth: ClientHealthStatus;
  executiveSummary: string;
  keyDeliverablesAndOpenItems: string[];
  recommendedNextActions: string[];
  generatedAt: string;
  model: string;
}

export interface GenerateClientAiBriefResult {
  available: boolean;
  errorCode?: "AI_KEY_MISSING" | "AI_RATE_LIMITED" | "AI_UNAVAILABLE";
  message?: string;
  brief: ClientAiBrief | null;
}

function toIsoString(value: Date | string | null | undefined): string {
  if (!value) return new Date(0).toISOString();
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function isCompletedProjectStatus(status: string | null | undefined): boolean {
  const normalized = (status || "").trim().toLowerCase();
  return normalized === "completed" || normalized === "closed";
}

export interface RawClientHubEntities {
  client: {
    id: string;
    workspaceId: string;
    companyName: string;
    website: string | null;
    status: string;
    billingAddress?: Record<string, any> | null;
    shippingAddress?: Record<string, any> | null;
    customFields?: Record<string, any> | null;
    createdAt?: Date | string | null;
    updatedAt?: Date | string | null;
  };
  contacts: Array<{
    id: string;
    firstName: string;
    lastName: string;
    email: string;
    phone: string | null;
    jobTitle: string | null;
    isPrimary: boolean;
  }>;
  notes: Array<{
    note: {
      id: string;
      content: string;
      isPinned: boolean;
      authorId: string;
      createdAt?: Date | string | null;
      updatedAt?: Date | string | null;
    };
    author?: {
      fullName?: string | null;
      avatarUrl?: string | null;
    } | null;
  }>;
  projects: Array<{
    id: string;
    name: string;
    code: string | null;
    description: string | null;
    status: string;
    budgetCents: number | null;
    startDate?: Date | string | null;
    dueDate?: Date | string | null;
    createdAt: Date | string;
  }>;
  projectTaskCounts?: Array<{
    projectId: string | null;
    totalTasks: number;
    completedTasks: number;
  }>;
  invoices: Array<{
    id: string;
    invoiceNumber: string;
    status: string;
    currency: string;
    totalCents: number | null;
    amountPaidCents: number | null;
    issueDate: Date | string;
    dueDate: Date | string;
    createdAt: Date | string;
  }>;
  payments: Array<{
    payment: {
      id: string;
      invoiceId: string;
      amountCents: number;
      currency: string;
      paymentMethod: string;
      transactionReference: string | null;
      paidAt: Date | string;
    };
    invoiceNumber: string;
  }>;
  documents: Array<{
    id: string;
    title: string;
    isTemplate: boolean;
    createdAt: Date | string;
    updatedAt: Date | string;
  }>;
  attachments: Array<{
    id: string;
    fileName: string;
    fileSizeBytes: number;
    mimeType: string;
    storagePath: string;
    attachedToType: string | null;
    attachedToId: string | null;
    createdAt: Date | string;
  }>;
}

/**
 * Pure server-side aggregator computing Client 360° KPIs and chronological timeline.
 */
export function buildClientHubAggregation(entities: RawClientHubEntities): ClientHubData {
  const taskCountMap = new Map<string, { total: number; completed: number }>();
  for (const row of entities.projectTaskCounts ?? []) {
    if (row.projectId) {
      taskCountMap.set(row.projectId, {
        total: Number(row.totalTasks) || 0,
        completed: Number(row.completedTasks) || 0,
      });
    }
  }

  let activeProjectsCount = 0;
  let completedProjectsCount = 0;

  const formattedProjects = entities.projects.map((proj) => {
    const completed = isCompletedProjectStatus(proj.status);
    if (completed) {
      completedProjectsCount++;
    } else if ((proj.status || "").toLowerCase() !== "cancelled") {
      activeProjectsCount++;
    }

    const counts = taskCountMap.get(proj.id) ?? { total: 0, completed: 0 };
    const progressPercent =
      counts.total > 0
        ? Math.round((counts.completed / counts.total) * 100)
        : completed
          ? 100
          : 0;

    return {
      id: proj.id,
      name: proj.name,
      code: proj.code ?? null,
      description: proj.description ?? null,
      status: proj.status,
      budgetCents: proj.budgetCents || 0,
      startDate: proj.startDate ? toIsoString(proj.startDate) : null,
      dueDate: proj.dueDate ? toIsoString(proj.dueDate) : null,
      createdAt: toIsoString(proj.createdAt),
      totalTasks: counts.total,
      completedTasks: counts.completed,
      progressPercent,
    };
  });

  let totalBilled = 0;
  let invoicePaidSum = 0;
  let outstandingBalance = 0;

  const formattedInvoices = entities.invoices.map((inv) => {
    const total = inv.totalCents || 0;
    const paid = inv.amountPaidCents || 0;
    const normalizedStatus = (inv.status || "").toLowerCase();

    if (normalizedStatus !== "cancelled") {
      totalBilled += total;
    }
    invoicePaidSum += paid;

    const balanceCents =
      normalizedStatus !== "cancelled" && normalizedStatus !== "draft"
        ? Math.max(0, total - paid)
        : 0;
    outstandingBalance += balanceCents;

    return {
      id: inv.id,
      invoiceNumber: inv.invoiceNumber,
      status: inv.status,
      currency: inv.currency || "USD",
      totalCents: total,
      amountPaidCents: paid,
      balanceCents,
      issueDate: toIsoString(inv.issueDate),
      dueDate: toIsoString(inv.dueDate),
      createdAt: toIsoString(inv.createdAt),
    };
  });

  let paymentsTableSum = 0;
  const formattedPayments = entities.payments.map(({ payment, invoiceNumber }) => {
    const amt = payment.amountCents || 0;
    paymentsTableSum += amt;
    return {
      id: payment.id,
      invoiceId: payment.invoiceId,
      invoiceNumber,
      amountCents: amt,
      currency: payment.currency || "USD",
      paymentMethod: payment.paymentMethod,
      transactionReference: payment.transactionReference ?? null,
      paidAt: toIsoString(payment.paidAt),
    };
  });

  // Use the authoritative maximum so both recorded payment rows and invoices marked Paid directly are captured
  const totalPaid = Math.max(invoicePaidSum, paymentsTableSum);
  const averageInvoiceCents =
    formattedInvoices.length > 0 ? Math.round(totalBilled / formattedInvoices.length) : 0;

  const formattedDocuments = entities.documents.map((doc) => ({
    id: doc.id,
    title: doc.title,
    kind: "document" as const,
    isTemplate: Boolean(doc.isTemplate),
    createdAt: toIsoString(doc.createdAt),
    updatedAt: toIsoString(doc.updatedAt),
  }));

  const formattedAttachments = entities.attachments.map((att) => ({
    id: att.id,
    fileName: att.fileName,
    fileSizeBytes: att.fileSizeBytes,
    mimeType: att.mimeType,
    storagePath: att.storagePath,
    attachedToType: att.attachedToType ?? null,
    attachedToId: att.attachedToId ?? null,
    createdAt: toIsoString(att.createdAt),
  }));

  const documentsCount = formattedDocuments.length + formattedAttachments.length;

  // Build unified chronological timeline (newest-first)
  const timeline: ClientTimelineItem[] = [
    ...formattedProjects.map((proj) => ({
      id: `project-${proj.id}`,
      type: "project" as const,
      title: `Project created: ${proj.name}`,
      subtitle: proj.code ? `Code ${proj.code} • ${proj.status.replace(/_/g, " ")}` : proj.status.replace(/_/g, " "),
      timestamp: proj.createdAt,
      status: proj.status,
      amountCents: proj.budgetCents > 0 ? proj.budgetCents : undefined,
      entityId: proj.id,
      href: `/app/projects/${proj.id}`,
    })),
    ...formattedInvoices.map((inv) => ({
      id: `invoice-${inv.id}`,
      type: "invoice" as const,
      title: `Invoice ${inv.invoiceNumber} issued`,
      subtitle: `Status: ${inv.status}`,
      timestamp: inv.issueDate || inv.createdAt,
      status: inv.status,
      amountCents: inv.totalCents,
      currency: inv.currency,
      entityId: inv.id,
      href: `/app/invoices/${inv.id}`,
    })),
    ...formattedPayments.map((pay) => ({
      id: `payment-${pay.id}`,
      type: "payment" as const,
      title: `Payment received for ${pay.invoiceNumber}`,
      subtitle: pay.transactionReference
        ? `${pay.paymentMethod} • Ref ${pay.transactionReference}`
        : pay.paymentMethod,
      timestamp: pay.paidAt,
      status: "paid",
      amountCents: pay.amountCents,
      currency: pay.currency,
      entityId: pay.id,
      href: `/app/invoices/${pay.invoiceId}`,
    })),
    ...formattedAttachments.map((att) => ({
      id: `attachment-${att.id}`,
      type: "document" as const,
      title: `File uploaded: ${att.fileName}`,
      subtitle: `${att.mimeType} • ${Math.max(1, Math.round(att.fileSizeBytes / 1024))} KB`,
      timestamp: att.createdAt,
      entityId: att.id,
    })),
    ...formattedDocuments.map((doc) => ({
      id: `document-${doc.id}`,
      type: "document" as const,
      title: `Document created: ${doc.title}`,
      subtitle: doc.isTemplate ? "Template" : "Workspace document",
      timestamp: doc.createdAt,
      entityId: doc.id,
      href: `/app/documents/${doc.id}`,
    })),
  ].sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());

  const primaryCurrency = formattedInvoices[0]?.currency || "USD";

  return {
    client: {
      id: entities.client.id,
      workspaceId: entities.client.workspaceId,
      companyName: entities.client.companyName,
      website: entities.client.website ?? null,
      status: entities.client.status,
      currency: primaryCurrency,
      billingAddress: (entities.client.billingAddress || {}) as Record<string, any>,
      shippingAddress: (entities.client.shippingAddress || {}) as Record<string, any>,
      customFields: (entities.client.customFields || {}) as Record<string, any>,
      createdAt: toIsoString(entities.client.createdAt),
      updatedAt: toIsoString(entities.client.updatedAt),
    },
    contacts: entities.contacts,
    notes: entities.notes.map(({ note, author }) => ({
      id: note.id,
      content: note.content,
      isPinned: note.isPinned,
      authorId: note.authorId,
      author: {
        name: author?.fullName || "Teammate",
        avatarUrl: author?.avatarUrl || null,
      },
      createdAt: toIsoString(note.createdAt),
      updatedAt: toIsoString(note.updatedAt),
    })),
    projects: formattedProjects,
    invoices: formattedInvoices,
    payments: formattedPayments,
    documents: formattedDocuments,
    attachments: formattedAttachments,
    metrics: {
      totalBilled,
      totalPaid,
      outstandingBalance,
      activeProjectsCount,
      completedProjectsCount,
      documentsCount,
    },
    stats: {
      lifetimeValueCents: totalPaid,
      totalInvoicedCents: totalBilled,
      outstandingCents: outstandingBalance,
      averageInvoiceCents,
      invoicesCount: formattedInvoices.length,
      projectsCount: formattedProjects.length,
    },
    timeline,
  };
}

export interface ClientHubDependencies {
  getServerAuthContext?: typeof getServerAuthContext;
  requireWorkspaceAccess?: typeof requireWorkspaceAccess;
  getDb?: typeof getDb;
  getAIProvider?: () => AIProvider;
}

/**
 * Core batched loader for Client 360° Hub (testable with injected dependencies).
 */
export async function fetchClientHubDataCore(
  input: { clientId: string; workspaceId?: string },
  deps: ClientHubDependencies = {},
): Promise<ClientHubData> {
  const resolveAuth = deps.getServerAuthContext ?? getServerAuthContext;
  const resolveWorkspace = deps.requireWorkspaceAccess ?? requireWorkspaceAccess;
  const resolveDb = deps.getDb ?? getDb;

  await resolveAuth();
  const auth = await resolveWorkspace({ workspaceId: input.workspaceId });

  const database = resolveDb() as PostgresJsDatabase<typeof schema> | null;
  if (!database) {
    throw new Error("DATABASE_ERROR: Database client is uninitialized.");
  }

  // 1. Validate client exists inside the authorized workspace
  const clientRows = await database
    .select()
    .from(clients)
    .where(
      and(
        eq(clients.id, input.clientId),
        eq(clients.workspaceId, auth.workspaceId),
        isNull(clients.deletedAt),
      ),
    )
    .limit(1);

  if (clientRows.length === 0) {
    throw new Error("NOT_FOUND: Client not found or access denied.");
  }

  const client = clientRows[0];

  // 2. Fetch all Client 360° relations in parallel over a single batched Promise.all
  const [
    contactsRows,
    notesRows,
    projectRows,
    projectTaskCountRows,
    invoiceRows,
    paymentRows,
    attachmentRows,
    documentRows,
  ] = await Promise.all([
    database
      .select()
      .from(clientContacts)
      .where(
        and(
          eq(clientContacts.clientId, client.id),
          eq(clientContacts.workspaceId, auth.workspaceId),
          isNull(clientContacts.deletedAt),
        ),
      ),
    database
      .select({
        note: clientNotes,
        author: {
          fullName: users.fullName,
          avatarUrl: users.avatarUrl,
        },
      })
      .from(clientNotes)
      .leftJoin(users, eq(clientNotes.authorId, users.id))
      .where(
        and(
          eq(clientNotes.clientId, client.id),
          eq(clientNotes.workspaceId, auth.workspaceId),
          isNull(clientNotes.deletedAt),
        ),
      )
      .orderBy(desc(clientNotes.isPinned), desc(clientNotes.createdAt)),
    database
      .select()
      .from(projects)
      .where(
        and(
          eq(projects.clientId, client.id),
          eq(projects.workspaceId, auth.workspaceId),
          isNull(projects.deletedAt),
        ),
      )
      .orderBy(desc(projects.createdAt)),
    database
      .select({
        projectId: tasks.projectId,
        totalTasks: sql<number>`count(*)::int`,
        completedTasks: sql<number>`count(*) filter (where lower(${tasks.status}) = 'completed')::int`,
      })
      .from(tasks)
      .where(
        and(
          eq(tasks.workspaceId, auth.workspaceId),
          isNull(tasks.deletedAt),
          sql`${tasks.projectId} IN (SELECT id FROM projects WHERE workspace_id = ${auth.workspaceId} AND client_id = ${client.id} AND deleted_at IS NULL)`,
        ),
      )
      .groupBy(tasks.projectId),
    database
      .select()
      .from(invoices)
      .where(
        and(
          eq(invoices.clientId, client.id),
          eq(invoices.workspaceId, auth.workspaceId),
          isNull(invoices.deletedAt),
        ),
      )
      .orderBy(desc(invoices.createdAt)),
    database
      .select({
        payment: payments,
        invoiceNumber: invoices.invoiceNumber,
      })
      .from(payments)
      .innerJoin(invoices, eq(payments.invoiceId, invoices.id))
      .where(
        and(
          eq(payments.workspaceId, auth.workspaceId),
          eq(invoices.workspaceId, auth.workspaceId),
          eq(invoices.clientId, client.id),
          isNull(invoices.deletedAt),
        ),
      )
      .orderBy(desc(payments.paidAt)),
    database
      .select()
      .from(attachments)
      .where(
        and(
          eq(attachments.workspaceId, auth.workspaceId),
          isNull(attachments.deletedAt),
          or(
            and(
              eq(attachments.attachedToType, "client"),
              eq(attachments.attachedToId, client.id),
            ),
            and(
              eq(attachments.attachedToType, "project"),
              sql`${attachments.attachedToId} IN (SELECT id FROM projects WHERE workspace_id = ${auth.workspaceId} AND client_id = ${client.id} AND deleted_at IS NULL)`,
            ),
            and(
              eq(attachments.attachedToType, "invoice"),
              sql`${attachments.attachedToId} IN (SELECT id FROM invoices WHERE workspace_id = ${auth.workspaceId} AND client_id = ${client.id} AND deleted_at IS NULL)`,
            ),
          ),
        ),
      )
      .orderBy(desc(attachments.createdAt)),
    database
      .select({
        id: documents.id,
        title: documents.title,
        isTemplate: documents.isTemplate,
        createdAt: documents.createdAt,
        updatedAt: documents.updatedAt,
      })
      .from(documents)
      .where(
        and(
          eq(documents.workspaceId, auth.workspaceId),
          isNull(documents.deletedAt),
          or(
            sql`${documents.contentJson}->>'clientId' = ${client.id}`,
            sql`${documents.contentJson}->>'projectId' IN (SELECT id::text FROM projects WHERE workspace_id = ${auth.workspaceId} AND client_id = ${client.id} AND deleted_at IS NULL)`,
          ),
        ),
      )
      .orderBy(desc(documents.updatedAt)),
  ]);

  return buildClientHubAggregation({
    client,
    contacts: contactsRows,
    notes: notesRows,
    projects: projectRows,
    projectTaskCounts: projectTaskCountRows,
    invoices: invoiceRows,
    payments: paymentRows,
    documents: documentRows,
    attachments: attachmentRows,
  });
}

function normalizeHealthStatus(raw: unknown): ClientHealthStatus {
  const val = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (val.includes("risk")) return "At Risk";
  if (val.includes("attention") || val.includes("warn")) return "Needs Attention";
  return "Healthy";
}

/**
 * Parses Gemini JSON response (stripping markdown fences if present) into structured brief.
 */
export function parseClientAiBriefResponse(
  rawText: string,
  model: string,
): ClientAiBrief {
  const cleaned = rawText
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  try {
    const parsed = JSON.parse(cleaned) as Record<string, unknown>;
    const summary =
      typeof parsed.executiveSummary === "string" && parsed.executiveSummary.trim()
        ? parsed.executiveSummary.trim()
        : "Client account activity has been analyzed based on active projects, invoices, and files.";

    const deliverables = Array.isArray(parsed.keyDeliverablesAndOpenItems)
      ? parsed.keyDeliverablesAndOpenItems
          .map((item) => String(item).trim())
          .filter(Boolean)
          .slice(0, 6)
      : [];

    const actions = Array.isArray(parsed.recommendedNextActions)
      ? parsed.recommendedNextActions
          .map((item) => String(item).trim())
          .filter(Boolean)
          .slice(0, 3)
      : [];

    return {
      accountHealth: normalizeHealthStatus(parsed.accountHealth),
      executiveSummary: summary,
      keyDeliverablesAndOpenItems:
        deliverables.length > 0
          ? deliverables
          : ["Review current project milestones and upcoming invoice due dates."],
      recommendedNextActions:
        actions.length > 0
          ? actions
          : [
              "Confirm upcoming milestone status with primary client contact.",
              "Follow up on any open invoice balances.",
              "Schedule a recurring check-in.",
            ],
      generatedAt: new Date().toISOString(),
      model,
    };
  } catch {
    return {
      accountHealth: "Healthy",
      executiveSummary: cleaned.slice(0, 600) || "Executive brief generated.",
      keyDeliverablesAndOpenItems: [
        "Review linked project statuses and recent invoice activity.",
      ],
      recommendedNextActions: [
        "Verify active project deliverables are on track.",
        "Confirm payment schedules on open invoices.",
        "Share a status update with the primary contact.",
      ],
      generatedAt: new Date().toISOString(),
      model,
    };
  }
}

/**
 * Core AI Client Brief generator (testable with injected provider and DB/auth mocks).
 */
export async function generateClientAiBriefCore(
  input: { clientId: string; workspaceId?: string },
  deps: ClientHubDependencies = {},
): Promise<GenerateClientAiBriefResult> {
  const hubData = await fetchClientHubDataCore(input, deps);

  const provider = deps.getAIProvider ? deps.getAIProvider() : getAIProvider();
  if (!provider || provider.id === "mock") {
    return {
      available: false,
      errorCode: "AI_KEY_MISSING",
      message:
        "Zenith AI Brief is unavailable because GEMINI_API_KEY is not configured on the server.",
      brief: null,
    };
  }

  const formatDollars = (cents: number) => `$${((cents || 0) / 100).toFixed(2)}`;
  const openInvoices = hubData.invoices.filter((inv) => inv.balanceCents > 0);
  const activeProjects = hubData.projects.filter(
    (p) => !isCompletedProjectStatus(p.status),
  );

  const prompt = [
    `Generate a concise executive Client 360° brief for "${hubData.client.companyName}".`,
    `Account Status: ${hubData.client.status}`,
    `Total Billed: ${formatDollars(hubData.metrics.totalBilled)} | Collected Revenue: ${formatDollars(hubData.metrics.totalPaid)} | Outstanding Balance: ${formatDollars(hubData.metrics.outstandingBalance)}`,
    `Projects: ${hubData.metrics.activeProjectsCount} active, ${hubData.metrics.completedProjectsCount} completed`,
    `Linked Documents & Files: ${hubData.metrics.documentsCount}`,
    activeProjects.length > 0
      ? `Active Projects:\n${activeProjects
          .slice(0, 8)
          .map(
            (p) =>
              `- ${p.name} (${p.status}, ${p.progressPercent}% tasks done${p.dueDate ? `, due ${p.dueDate.slice(0, 10)}` : ""})`,
          )
          .join("\n")}`
      : "Active Projects: None",
    openInvoices.length > 0
      ? `Open Invoices:\n${openInvoices
          .slice(0, 8)
          .map(
            (inv) =>
              `- ${inv.invoiceNumber}: ${formatDollars(inv.balanceCents)} remaining (${inv.status}, due ${inv.dueDate.slice(0, 10)})`,
          )
          .join("\n")}`
      : "Open Invoices: None",
    hubData.notes.length > 0
      ? `Recent Notes:\n${hubData.notes
          .slice(0, 5)
          .map((n) => `- ${n.content.slice(0, 180)}`)
          .join("\n")}`
      : "Recent Notes: None",
    "",
    "Respond ONLY with valid JSON matching this exact structure:",
    "{",
    '  "accountHealth": "Healthy" | "Needs Attention" | "At Risk",',
    '  "executiveSummary": "2-3 crisp sentences summarizing account health, revenue, and delivery.",',
    '  "keyDeliverablesAndOpenItems": ["item 1", "item 2"],',
    '  "recommendedNextActions": ["action 1", "action 2", "action 3"]',
    "}",
  ].join("\n");

  const config = getAIConfig();

  try {
    const result = await provider.generateText({
      prompt,
      systemInstruction:
        "You are SILEX Zenith, an executive client success and financial analyst. Output strictly valid JSON grounded only in the provided workspace metrics.",
      temperature: 0.3,
      maxTokens: Math.min(config.maxTokensOutput || 1024, 1024),
    });

    const brief = parseClientAiBriefResponse(result.text, result.model);
    return {
      available: true,
      brief,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const lower = msg.toLowerCase();

    if (lower.includes("429") || lower.includes("rate") || lower.includes("quota") || lower.includes("resource_exhausted")) {
      return {
        available: false,
        errorCode: "AI_RATE_LIMITED",
        message:
          "Zenith AI is temporarily rate-limited by Gemini. Please wait a moment and try again.",
        brief: null,
      };
    }

    if (lower.includes("ai_config_error") || lower.includes("api key") || lower.includes("401") || lower.includes("403")) {
      return {
        available: false,
        errorCode: "AI_KEY_MISSING",
        message:
          "Zenith AI Brief is unavailable because GEMINI_API_KEY is missing or unauthorized.",
        brief: null,
      };
    }

    return {
      available: false,
      errorCode: "AI_UNAVAILABLE",
      message: "Zenith AI Brief is temporarily unavailable. Please try again shortly.",
      brief: null,
    };
  }
}

/**
 * Server Function: getClientHubDataFn
 * Single batched server function loading all Client 360° entities, KPIs, and timeline.
 */
export const getClientHubDataFn = createServerFn({ method: "GET" })
  .validator((data: unknown) => clientHubInputSchema.parse(data))
  .handler(async ({ data }): Promise<ClientHubData> => {
    return fetchClientHubDataCore(data);
  });

/**
 * Server Function: generateClientAiBriefFn
 * Generates a structured AI executive brief for the client via lazy Gemini provider.
 */
export const generateClientAiBriefFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => clientHubInputSchema.parse(data))
  .handler(async ({ data }): Promise<GenerateClientAiBriefResult> => {
    return generateClientAiBriefCore(data);
  });

/**
 * Server Function: createClientDocumentUploadUrlFn
 * Validates file parameters and issues a workspace-scoped signed upload URL for `silex-documents`.
 */
export const createClientDocumentUploadUrlFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => createClientDocumentUploadUrlInputSchema.parse(data))
  .handler(async ({ data }) => {
    await getServerAuthContext();
    const auth = await requireWorkspaceAccess({ workspaceId: data.workspaceId });

    const database = getDb();
    if (!database) {
      throw new Error("DATABASE_ERROR: Database client is uninitialized.");
    }

    const clientRows = await database
      .select({ id: clients.id })
      .from(clients)
      .where(
        and(
          eq(clients.id, data.clientId),
          eq(clients.workspaceId, auth.workspaceId),
          isNull(clients.deletedAt),
        ),
      )
      .limit(1);

    if (clientRows.length === 0) {
      throw new Error("NOT_FOUND: Client not found or access denied.");
    }

    const validation = validateAttachmentFile({
      fileName: data.fileName,
      fileSizeBytes: data.fileSizeBytes,
      mimeType: data.mimeType,
    });
    if (!validation.valid) {
      throw new Error(`INVALID_FILE: ${validation.error}`);
    }

    const cleanFileName = sanitizeFileName(data.fileName);
    const storagePath = generateStoragePath({
      workspaceId: auth.workspaceId,
      entityType: "client",
      entityId: data.clientId,
      fileName: cleanFileName,
    });

    const uploadResult = await requestSignedUploadUrl({
      workspaceId: auth.workspaceId,
      storagePath,
      mimeType: data.mimeType,
      fileSizeBytes: data.fileSizeBytes,
      bucket: SILEX_STORAGE_BUCKETS.DOCUMENTS,
    });

    return {
      ...uploadResult,
      cleanFileName,
      bucket: SILEX_STORAGE_BUCKETS.DOCUMENTS,
    };
  });
