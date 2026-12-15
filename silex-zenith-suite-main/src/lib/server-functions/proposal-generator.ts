import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type * as schema from "@/db/schema";
import {
  clientContacts,
  clients,
  documents,
  invoiceItems,
  invoices,
  projects,
  users,
  workspaceSettings,
  workspaces,
} from "@/db/schema";
import { getDb } from "@/db";
import { getServerAuthContext } from "@/lib/supabase/server-context";
import { requireWorkspaceAccess } from "@/lib/auth/workspace";
import { getAIConfig, getAIProvider, type AIProvider } from "@/lib/ai";
import { buildProposalPdfBytes } from "@/lib/pdf/proposal-pdf";
import {
  SILEX_STORAGE_BUCKETS,
  SupabaseStorageProvider,
  type StorageProvider,
  type UploadObjectParams,
  type UploadObjectResult,
} from "@/lib/storage";

export const proposalDeliverableSchema = z.object({
  title: z.string().min(1, "Deliverable title is required").max(255),
  description: z.string().max(4000).default(""),
  acceptanceCriteria: z.string().max(2000).default(""),
});

export const proposalTimelinePhaseSchema = z.object({
  phase: z.string().min(1, "Phase name is required").max(255),
  duration: z.string().max(100).default(""),
  milestones: z
    .union([z.array(z.string()), z.string()])
    .transform((v) =>
      Array.isArray(v)
        ? v.map((m) => m.trim()).filter(Boolean)
        : v
            .split("\n")
            .map((m) => m.trim())
            .filter(Boolean),
    ),
});

export const proposalLineItemSchema = z.object({
  description: z.string().min(1, "Line item description is required").max(500),
  quantity: z.number().positive("Quantity must be greater than 0"),
  unitPrice: z.number().min(0, "Unit price cannot be negative"),
});

export const structuredProposalSchema = z.object({
  title: z.string().min(1, "Proposal title is required").max(255),
  executiveOverview: z.string().min(1, "Executive overview is required").max(5000),
  deliverables: z.array(proposalDeliverableSchema).default([]),
  timelinePhases: z.array(proposalTimelinePhaseSchema).default([]),
  lineItems: z.array(proposalLineItemSchema).min(1, "At least one pricing line item is required"),
  termsAndAssumptions: z.array(z.string()).default([]),
  currency: z.string().min(3).max(3).optional().default("USD"),
});

export type StructuredProposal = z.infer<typeof structuredProposalSchema>;

export const generateClientProposalInputSchema = z.object({
  clientId: z.string().min(1, "Client ID is required"),
  projectBrief: z
    .string()
    .min(5, "Please provide a brief project description (at least 5 characters)")
    .max(8000),
  budgetHint: z.string().max(200).optional(),
  timelineHint: z.string().max(200).optional(),
  currency: z.string().min(3).max(3).optional(),
  workspaceId: z.string().optional(),
});

export const saveProposalToDocumentsInputSchema = z.object({
  clientId: z.string().min(1, "Client ID is required"),
  proposal: structuredProposalSchema,
  workspaceId: z.string().optional(),
});

export const exportProposalPdfInputSchema = z.object({
  clientId: z.string().min(1, "Client ID is required"),
  proposal: structuredProposalSchema,
  workspaceId: z.string().optional(),
});

export const convertProposalToDraftInvoiceInputSchema = z.object({
  clientId: z.string().min(1, "Client ID is required"),
  proposal: structuredProposalSchema,
  workspaceId: z.string().optional(),
});

export interface GenerateProposalResult {
  available: boolean;
  errorCode?: "AI_KEY_MISSING" | "AI_RATE_LIMITED" | "AI_UNAVAILABLE";
  message?: string;
  proposal: StructuredProposal | null;
}

export interface SaveProposalDocumentResult {
  documentId: string;
  title: string;
}

export interface ExportProposalPdfResult {
  downloadUrl: string;
  expiresAt: string;
  fileName: string;
  storagePath: string;
  sizeBytes: number;
}

export interface ConvertProposalInvoiceResult {
  invoiceId: string;
  invoiceNumber: string;
}

export interface ProposalStorageAdapter
  extends Pick<StorageProvider, "getSignedDownloadUrl"> {
  uploadObject(params: UploadObjectParams): Promise<UploadObjectResult>;
}

export interface ProposalGeneratorDependencies {
  getServerAuthContext?: typeof getServerAuthContext;
  requireWorkspaceAccess?: typeof requireWorkspaceAccess;
  getDb?: typeof getDb;
  getAIProvider?: () => AIProvider;
  createStorageProvider?: () => ProposalStorageAdapter;
  skipRagIndexing?: boolean;
}

export function formatProposalMarkdown(
  proposal: StructuredProposal,
  clientCompanyName: string,
): string {
  const currency = (proposal.currency || "USD").toUpperCase();
  const formatAmt = (amount: number) => `${currency} ${amount.toFixed(2)}`;

  const lines: string[] = [
    `# ${proposal.title}`,
    `Prepared for: **${clientCompanyName}**`,
    "",
    "## Executive Overview",
    proposal.executiveOverview,
    "",
    "## Scope & Deliverables",
  ];

  proposal.deliverables.forEach((d, idx) => {
    lines.push(`### ${idx + 1}. ${d.title}`);
    if (d.description) lines.push(d.description);
    if (d.acceptanceCriteria) {
      lines.push(`- **Acceptance Criteria:** ${d.acceptanceCriteria}`);
    }
    lines.push("");
  });

  if (proposal.timelinePhases.length > 0) {
    lines.push("## Timeline & Milestones");
    for (const p of proposal.timelinePhases) {
      lines.push(`- **${p.phase}** (${p.duration || "TBD"}): ${(p.milestones || []).join(", ")}`);
    }
    lines.push("");
  }

  lines.push("## Investment Breakdown");
  let total = 0;
  for (const item of proposal.lineItems) {
    const lineTotal = item.quantity * item.unitPrice;
    total += lineTotal;
    lines.push(
      `- ${item.description} — Qty ${item.quantity} × ${formatAmt(item.unitPrice)} = **${formatAmt(lineTotal)}**`,
    );
  }
  lines.push(`\n**Total Proposed Investment:** ${formatAmt(total)}`);

  if (proposal.termsAndAssumptions.length > 0) {
    lines.push("", "## Terms & Assumptions");
    for (const t of proposal.termsAndAssumptions) {
      lines.push(`- ${t}`);
    }
  }

  return lines.join("\n").trim();
}

export function parseGeneratedProposalResponse(
  rawText: string,
  fallbackCurrency: string,
  fallbackTitle: string,
): StructuredProposal {
  const cleaned = rawText
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  try {
    const parsed = JSON.parse(cleaned) as Record<string, unknown>;
    const deliverablesRaw = Array.isArray(parsed.deliverables) ? parsed.deliverables : [];
    const phasesRaw = Array.isArray(parsed.timelinePhases) ? parsed.timelinePhases : [];
    const itemsRaw = Array.isArray(parsed.lineItems) ? parsed.lineItems : [];
    const termsRaw = Array.isArray(parsed.termsAndAssumptions) ? parsed.termsAndAssumptions : [];

    const deliverables = deliverablesRaw
      .map((d) => {
        const rec = (d || {}) as Record<string, unknown>;
        return {
          title: String(rec.title || "").trim() || "Project Deliverable",
          description: String(rec.description || "").trim(),
          acceptanceCriteria: String(rec.acceptanceCriteria || "").trim(),
        };
      })
      .slice(0, 12);

    const timelinePhases = phasesRaw
      .map((p) => {
        const rec = (p || {}) as Record<string, unknown>;
        const milestones = Array.isArray(rec.milestones)
          ? rec.milestones.map((m) => String(m).trim()).filter(Boolean)
          : typeof rec.milestones === "string"
            ? rec.milestones.split(",").map((m) => m.trim()).filter(Boolean)
            : [];
        return {
          phase: String(rec.phase || "").trim() || "Delivery Phase",
          duration: String(rec.duration || "").trim() || "2 weeks",
          milestones,
        };
      })
      .slice(0, 10);

    const lineItems = itemsRaw
      .map((it) => {
        const rec = (it || {}) as Record<string, unknown>;
        const qty = Number(rec.quantity);
        const price = Number(rec.unitPrice);
        return {
          description: String(rec.description || "").trim() || "Professional Services",
          quantity: Number.isFinite(qty) && qty > 0 ? qty : 1,
          unitPrice: Number.isFinite(price) && price >= 0 ? Math.round(price * 100) / 100 : 0,
        };
      })
      .slice(0, 20);

    const termsAndAssumptions = termsRaw
      .map((t) => String(t).trim())
      .filter(Boolean)
      .slice(0, 10);

    return {
      title:
        typeof parsed.title === "string" && parsed.title.trim()
          ? parsed.title.trim().slice(0, 255)
          : fallbackTitle,
      executiveOverview:
        typeof parsed.executiveOverview === "string" && parsed.executiveOverview.trim()
          ? parsed.executiveOverview.trim()
          : "Tailored project proposal and scope of work.",
      deliverables:
        deliverables.length > 0
          ? deliverables
          : [
              {
                title: "Core Scope Delivery",
                description: "Implementation of primary project deliverables outlined in brief.",
                acceptanceCriteria: "Approved by client stakeholder during final review.",
              },
            ],
      timelinePhases:
        timelinePhases.length > 0
          ? timelinePhases
          : [
              {
                phase: "Phase 1: Discovery & Execution",
                duration: "4 weeks",
                milestones: ["Kickoff", "Core delivery", "Sign-off"],
              },
            ],
      lineItems:
        lineItems.length > 0
          ? lineItems
          : [{ description: "Project Scope Execution", quantity: 1, unitPrice: 2500 }],
      termsAndAssumptions:
        termsAndAssumptions.length > 0
          ? termsAndAssumptions
          : [
              "50% deposit upon SOW acceptance; 50% upon final deliverable sign-off.",
              "Pricing valid for 30 days from proposal date.",
            ],
      currency: fallbackCurrency.toUpperCase(),
    };
  } catch {
    return {
      title: fallbackTitle,
      executiveOverview: cleaned.slice(0, 800) || "Tailored project proposal.",
      deliverables: [
        {
          title: "Proposed Scope Delivery",
          description: cleaned.slice(0, 400) || "Complete project scope execution.",
          acceptanceCriteria: "Client review and sign-off.",
        },
      ],
      timelinePhases: [
        {
          phase: "Phase 1: Implementation",
          duration: "4 weeks",
          milestones: ["Kickoff", "Mid-point review", "Final handover"],
        },
      ],
      lineItems: [{ description: "Project Retainer / Scope", quantity: 1, unitPrice: 2500 }],
      termsAndAssumptions: ["Net-14 payment terms.", "Two rounds of revisions included."],
      currency: fallbackCurrency.toUpperCase(),
    };
  }
}

/**
 * Core AI Proposal & SOW Generator (testable with injected DB/auth/AI dependencies).
 */
export async function generateClientProposalCore(
  input: {
    clientId: string;
    projectBrief: string;
    budgetHint?: string;
    timelineHint?: string;
    currency?: string;
    workspaceId?: string;
  },
  deps: ProposalGeneratorDependencies = {},
): Promise<GenerateProposalResult> {
  const resolveAuth = deps.getServerAuthContext ?? getServerAuthContext;
  const resolveWorkspace = deps.requireWorkspaceAccess ?? requireWorkspaceAccess;
  const resolveDb = deps.getDb ?? getDb;

  await resolveAuth();
  const auth = await resolveWorkspace({ workspaceId: input.workspaceId });

  const database = resolveDb() as PostgresJsDatabase<typeof schema> | null;
  if (!database) {
    throw new Error("DATABASE_ERROR: Database client is uninitialized.");
  }

  // Parallel batched load: client, past projects, workspace & settings
  const [clientRows, projectRows, workspaceRows, settingsRows] = await Promise.all([
    database
      .select()
      .from(clients)
      .where(
        and(
          eq(clients.id, input.clientId),
          eq(clients.workspaceId, auth.workspaceId),
          isNull(clients.deletedAt),
        ),
      )
      .limit(1),
    database
      .select({ name: projects.name, status: projects.status })
      .from(projects)
      .where(
        and(
          eq(projects.clientId, input.clientId),
          eq(projects.workspaceId, auth.workspaceId),
          isNull(projects.deletedAt),
        ),
      )
      .orderBy(desc(projects.createdAt))
      .limit(5),
    database
      .select({ name: workspaces.name })
      .from(workspaces)
      .where(eq(workspaces.id, auth.workspaceId))
      .limit(1),
    database
      .select({ defaultCurrency: workspaceSettings.defaultCurrency })
      .from(workspaceSettings)
      .where(eq(workspaceSettings.workspaceId, auth.workspaceId))
      .limit(1),
  ]);

  if (clientRows.length === 0) {
    throw new Error("NOT_FOUND: Client not found or access denied.");
  }

  const client = clientRows[0];
  const currency = (
    input.currency ||
    settingsRows[0]?.defaultCurrency ||
    "USD"
  ).toUpperCase();
  const workspaceName = workspaceRows[0]?.name || auth.workspace?.name || "SILEX Workspace";

  const provider = deps.getAIProvider ? deps.getAIProvider() : getAIProvider();
  if (!provider || provider.id === "mock") {
    return {
      available: false,
      errorCode: "AI_KEY_MISSING",
      message:
        "AI Proposal Generator is unavailable because GEMINI_API_KEY is not configured on the server.",
      proposal: null,
    };
  }

  const pastProjectsContext =
    projectRows.length > 0
      ? projectRows.map((p) => `- ${p.name} (${p.status})`).join("\n")
      : "None on record";

  const prompt = [
    `Draft a detailed, executive-ready Proposal & Scope of Work (SOW) from "${workspaceName}" for client "${client.companyName}" (Status: ${client.status}).`,
    `Currency: ${currency}`,
    input.budgetHint?.trim() ? `Target Budget Hint: ${input.budgetHint.trim()}` : "",
    input.timelineHint?.trim() ? `Target Timeline Hint: ${input.timelineHint.trim()}` : "",
    `Existing Client Projects:\n${pastProjectsContext}`,
    "",
    `Project Scope & Brief:\n${input.projectBrief.trim()}`,
    "",
    "Respond ONLY with valid JSON matching this exact schema (unitPrice must be a numeric dollar/currency value, NOT cents):",
    "{",
    '  "title": "Concise Proposal / SOW Title",',
    '  "executiveOverview": "2-3 tailored sentences explaining the objective and value.",',
    '  "deliverables": [',
    '    { "title": "Deliverable name", "description": "What is built/delivered", "acceptanceCriteria": "Measurable completion criteria" }',
    "  ],",
    '  "timelinePhases": [',
    '    { "phase": "Phase 1: Name", "duration": "2 weeks", "milestones": ["Milestone A", "Milestone B"] }',
    "  ],",
    '  "lineItems": [',
    '    { "description": "Work package or milestone item", "quantity": 1, "unitPrice": 2500 }',
    "  ],",
    '  "termsAndAssumptions": ["Payment schedule term", "Revision/scope assumption"]',
    "}",
  ]
    .filter(Boolean)
    .join("\n");

  const config = getAIConfig();
  const fallbackTitle = `${client.companyName} — Scope of Work Proposal`;

  try {
    const result = await provider.generateText({
      prompt,
      systemInstruction:
        "You are SILEX Zenith, a senior solutions architect and agency partner. Output strictly valid JSON with realistic deliverables, phases, line items, and terms.",
      temperature: 0.35,
      maxTokens: Math.max(config.maxTokensOutput || 1024, 1500),
    });

    const proposal = parseGeneratedProposalResponse(result.text, currency, fallbackTitle);
    return {
      available: true,
      proposal,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const lower = msg.toLowerCase();

    if (
      lower.includes("429") ||
      lower.includes("rate") ||
      lower.includes("quota") ||
      lower.includes("resource_exhausted")
    ) {
      return {
        available: false,
        errorCode: "AI_RATE_LIMITED",
        message:
          "Zenith AI is temporarily rate-limited by Gemini. Please wait a moment and try again.",
        proposal: null,
      };
    }

    if (
      lower.includes("ai_config_error") ||
      lower.includes("api key") ||
      lower.includes("401") ||
      lower.includes("403")
    ) {
      return {
        available: false,
        errorCode: "AI_KEY_MISSING",
        message:
          "AI Proposal Generator requires a valid GEMINI_API_KEY configured on the server.",
        proposal: null,
      };
    }

    return {
      available: false,
      errorCode: "AI_UNAVAILABLE",
      message: "Unable to generate AI proposal right now. Please try again shortly.",
      proposal: null,
    };
  }
}

/**
 * Core helper saving a structured proposal into workspace `documents` linked to `clientId`.
 */
export async function saveProposalToDocumentsCore(
  input: {
    clientId: string;
    proposal: StructuredProposal;
    workspaceId?: string;
  },
  deps: ProposalGeneratorDependencies = {},
): Promise<SaveProposalDocumentResult> {
  const resolveAuth = deps.getServerAuthContext ?? getServerAuthContext;
  const resolveWorkspace = deps.requireWorkspaceAccess ?? requireWorkspaceAccess;
  const resolveDb = deps.getDb ?? getDb;

  await resolveAuth();
  const auth = await resolveWorkspace({ workspaceId: input.workspaceId });

  const database = resolveDb() as PostgresJsDatabase<typeof schema> | null;
  if (!database) {
    throw new Error("DATABASE_ERROR: Database client is uninitialized.");
  }

  const clientRows = await database
    .select({ id: clients.id, companyName: clients.companyName })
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
  const markdown = formatProposalMarkdown(input.proposal, client.companyName);

  const [createdDoc] = await database
    .insert(documents)
    .values({
      workspaceId: auth.workspaceId,
      folderId: null,
      title: input.proposal.title.trim().slice(0, 255),
      contentJson: {
        body: markdown,
        text: markdown,
        clientId: client.id,
        proposal: input.proposal,
      },
      isTemplate: false,
      createdBy: auth.userId,
    })
    .returning();

  if (!deps.skipRagIndexing) {
    try {
      const { indexDocumentFn } = await import("@/lib/server-functions/ai-ingestion");
      await indexDocumentFn({
        data: { documentId: createdDoc.id, workspaceId: auth.workspaceId },
      });
    } catch {
      // Embedding failure never blocks document persistence
    }
  }

  return {
    documentId: createdDoc.id,
    title: createdDoc.title,
  };
}

/**
 * Core helper exporting a structured proposal as an A4 PDF into `silex-exports`.
 */
export async function exportProposalPdfCore(
  input: {
    clientId: string;
    proposal: StructuredProposal;
    workspaceId?: string;
  },
  deps: ProposalGeneratorDependencies = {},
): Promise<ExportProposalPdfResult> {
  const resolveAuth = deps.getServerAuthContext ?? getServerAuthContext;
  const resolveWorkspace = deps.requireWorkspaceAccess ?? requireWorkspaceAccess;
  const resolveDb = deps.getDb ?? getDb;

  await resolveAuth();
  const auth = await resolveWorkspace({ workspaceId: input.workspaceId });

  const database = resolveDb() as PostgresJsDatabase<typeof schema> | null;
  if (!database) {
    throw new Error("DATABASE_ERROR: Database client is uninitialized.");
  }

  const [clientRows, workspaceRows, settingsRows] = await Promise.all([
    database
      .select({
        client: clients,
        contact: clientContacts,
      })
      .from(clients)
      .leftJoin(
        clientContacts,
        and(
          eq(clientContacts.clientId, clients.id),
          eq(clientContacts.workspaceId, auth.workspaceId),
          eq(clientContacts.isPrimary, true),
          isNull(clientContacts.deletedAt),
        ),
      )
      .where(
        and(
          eq(clients.id, input.clientId),
          eq(clients.workspaceId, auth.workspaceId),
          isNull(clients.deletedAt),
        ),
      )
      .limit(1),
    database
      .select({
        name: workspaces.name,
        ownerEmail: users.email,
      })
      .from(workspaces)
      .leftJoin(users, eq(workspaces.ownerId, users.id))
      .where(eq(workspaces.id, auth.workspaceId))
      .limit(1),
    database
      .select({
        taxId: workspaceSettings.taxId,
        defaultCurrency: workspaceSettings.defaultCurrency,
      })
      .from(workspaceSettings)
      .where(eq(workspaceSettings.workspaceId, auth.workspaceId))
      .limit(1),
  ]);

  if (clientRows.length === 0) {
    throw new Error("NOT_FOUND: Client not found or access denied.");
  }

  const { client, contact } = clientRows[0];
  const ws = workspaceRows[0];
  const settings = settingsRows[0];

  const safeSlug =
    input.proposal.title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 60) || "proposal";

  const fileName = `${safeSlug}.pdf`;
  const storagePath = `workspaces/${auth.workspaceId}/proposals/${safeSlug}-${Date.now()}.pdf`;

  const pdfBytes = await buildProposalPdfBytes({
    proposal: {
      ...input.proposal,
      currency: input.proposal.currency || settings?.defaultCurrency || "USD",
    },
    workspace: {
      name: ws?.name || auth.workspace?.name || "SILEX Workspace",
      contactEmail: ws?.ownerEmail || null,
      taxId: settings?.taxId ?? null,
    },
    client: {
      companyName: client.companyName,
      contactName: contact ? `${contact.firstName} ${contact.lastName}`.trim() : null,
      contactEmail: contact?.email ?? null,
      contactPhone: contact?.phone ?? null,
      website: client.website ?? null,
      billingAddress: client.billingAddress ?? null,
    },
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
        `STORAGE_UPLOAD_FAILED: Failed to upload proposal PDF to ${SILEX_STORAGE_BUCKETS.EXPORTS}.`,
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
        `STORAGE_DOWNLOAD_FAILED: Failed to generate signed URL in ${SILEX_STORAGE_BUCKETS.EXPORTS}.`,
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
 * Core helper converting a structured proposal's pricing line items into a draft invoice.
 */
export async function convertProposalToDraftInvoiceCore(
  input: {
    clientId: string;
    proposal: StructuredProposal;
    workspaceId?: string;
  },
  deps: ProposalGeneratorDependencies = {},
): Promise<ConvertProposalInvoiceResult> {
  const resolveAuth = deps.getServerAuthContext ?? getServerAuthContext;
  const resolveWorkspace = deps.requireWorkspaceAccess ?? requireWorkspaceAccess;
  const resolveDb = deps.getDb ?? getDb;

  await resolveAuth();
  const auth = await resolveWorkspace({ workspaceId: input.workspaceId });

  const database = resolveDb() as PostgresJsDatabase<typeof schema> | null;
  if (!database) {
    throw new Error("DATABASE_ERROR: Database client is uninitialized.");
  }

  const clientRows = await database
    .select({ id: clients.id })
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

  return database.transaction(async (tx) => {
    const settingsRows = await tx
      .select()
      .from(workspaceSettings)
      .where(eq(workspaceSettings.workspaceId, auth.workspaceId))
      .for("update")
      .limit(1);

    let prefix = "INV-";
    let nextNumber = 1001;
    let defaultCurrency = "USD";

    if (settingsRows.length === 0) {
      const [newSettings] = await tx
        .insert(workspaceSettings)
        .values({
          workspaceId: auth.workspaceId,
          invoicePrefix: "INV-",
          invoiceNextNumber: 1002,
        })
        .onConflictDoUpdate({
          target: workspaceSettings.workspaceId,
          set: {
            invoiceNextNumber: sql`${workspaceSettings.invoiceNextNumber} + 1`,
            updatedAt: new Date(),
          },
        })
        .returning();
      prefix = newSettings.invoicePrefix;
      nextNumber = newSettings.invoiceNextNumber - 1;
      defaultCurrency = newSettings.defaultCurrency || "USD";
    } else {
      const current = settingsRows[0];
      prefix = current.invoicePrefix;
      nextNumber = current.invoiceNextNumber;
      defaultCurrency = current.defaultCurrency || "USD";

      await tx
        .update(workspaceSettings)
        .set({ invoiceNextNumber: nextNumber + 1, updatedAt: new Date() })
        .where(eq(workspaceSettings.id, current.id));
    }

    const invoiceNumber = `${prefix}${nextNumber}`;
    const currency = (input.proposal.currency || defaultCurrency || "USD").toUpperCase();

    let subtotalCents = 0;
    const preparedItems = input.proposal.lineItems.map((item, idx) => {
      const unitPriceCents = Math.round(item.unitPrice * 100);
      const amountCents = Math.round(item.quantity * unitPriceCents);
      subtotalCents += amountCents;
      return {
        workspaceId: auth.workspaceId,
        description: item.description.trim(),
        quantity: item.quantity.toFixed(4),
        unitPriceCents,
        amountCents,
        position: idx,
      };
    });

    const issueDate = new Date();
    const dueDate = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000);

    const [newInvoice] = await tx
      .insert(invoices)
      .values({
        workspaceId: auth.workspaceId,
        clientId: input.clientId,
        projectId: null,
        invoiceNumber,
        status: "draft",
        currency,
        subtotalCents,
        taxCents: 0,
        discountCents: 0,
        totalCents: subtotalCents,
        amountPaidCents: 0,
        issueDate,
        dueDate,
        notes: `Draft invoice generated from proposal: ${input.proposal.title}`,
        terms: input.proposal.termsAndAssumptions.join("\n") || "Net-14",
        createdBy: auth.userId,
      })
      .returning();

    await tx.insert(invoiceItems).values(
      preparedItems.map((it) => ({
        ...it,
        invoiceId: newInvoice.id,
      })),
    );

    return {
      invoiceId: newInvoice.id,
      invoiceNumber: newInvoice.invoiceNumber,
    };
  });
}

export const generateClientProposalFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => generateClientProposalInputSchema.parse(data))
  .handler(async ({ data }): Promise<GenerateProposalResult> => {
    return generateClientProposalCore(data);
  });

export const saveProposalToDocumentsFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => saveProposalToDocumentsInputSchema.parse(data))
  .handler(async ({ data }): Promise<SaveProposalDocumentResult> => {
    return saveProposalToDocumentsCore(data);
  });

export const exportProposalPdfFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => exportProposalPdfInputSchema.parse(data))
  .handler(async ({ data }): Promise<ExportProposalPdfResult> => {
    return exportProposalPdfCore(data);
  });

export const convertProposalToDraftInvoiceFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => convertProposalToDraftInvoiceInputSchema.parse(data))
  .handler(async ({ data }): Promise<ConvertProposalInvoiceResult> => {
    return convertProposalToDraftInvoiceCore(data);
  });
