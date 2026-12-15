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
import {
  buildClientHubAggregation,
  isCompletedProjectStatus,
  parseClientAiBriefResponse,
  type ClientHubData,
  type GenerateClientAiBriefResult,
} from "./client-hub";

export {
  buildClientHubAggregation,
  clientHubInputSchema,
  createClientDocumentUploadUrlInputSchema,
  parseClientAiBriefResponse,
  type ClientAiBrief,
  type ClientHealthStatus,
  type ClientHubData,
  type ClientHubMetrics,
  type ClientHubStats,
  type ClientTimelineItem,
  type GenerateClientAiBriefResult,
  type RawClientHubEntities,
} from "./client-hub";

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

export async function createClientDocumentUploadUrlCore(data: {
  clientId: string;
  fileName: string;
  fileSizeBytes: number;
  mimeType: string;
  workspaceId?: string;
}) {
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
}
