import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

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

export const generateClientProposalFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => generateClientProposalInputSchema.parse(data))
  .handler(async ({ data }): Promise<GenerateProposalResult> => {
    if (typeof window !== "undefined") {
      throw new Error(
        "[SILEX Security Guard] generateClientProposalFn cannot be executed in browser context.",
      );
    }
    const { generateClientProposalCore } = await import("./proposal-generator.server");
    return generateClientProposalCore(data);
  });

export const saveProposalToDocumentsFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => saveProposalToDocumentsInputSchema.parse(data))
  .handler(async ({ data }): Promise<SaveProposalDocumentResult> => {
    if (typeof window !== "undefined") {
      throw new Error(
        "[SILEX Security Guard] saveProposalToDocumentsFn cannot be executed in browser context.",
      );
    }
    const { saveProposalToDocumentsCore } = await import("./proposal-generator.server");
    return saveProposalToDocumentsCore(data);
  });

export const exportProposalPdfFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => exportProposalPdfInputSchema.parse(data))
  .handler(async ({ data }): Promise<ExportProposalPdfResult> => {
    if (typeof window !== "undefined") {
      throw new Error(
        "[SILEX Security Guard] exportProposalPdfFn cannot be executed in browser context.",
      );
    }
    const { exportProposalPdfCore } = await import("./proposal-generator.server");
    return exportProposalPdfCore(data);
  });

export const convertProposalToDraftInvoiceFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => convertProposalToDraftInvoiceInputSchema.parse(data))
  .handler(async ({ data }): Promise<ConvertProposalInvoiceResult> => {
    if (typeof window !== "undefined") {
      throw new Error(
        "[SILEX Security Guard] convertProposalToDraftInvoiceFn cannot be executed in browser context.",
      );
    }
    const { convertProposalToDraftInvoiceCore } = await import("./proposal-generator.server");
    return convertProposalToDraftInvoiceCore(data);
  });
