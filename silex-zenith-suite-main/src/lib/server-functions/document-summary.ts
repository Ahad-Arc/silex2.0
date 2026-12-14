import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { and, desc, eq, isNull } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type * as schema from "@/db/schema";
import { attachments, clients, documents, folders, projects } from "@/db/schema";
import { getDb } from "@/db";
import { getServerAuthContext } from "@/lib/supabase/server-context";
import { requireWorkspaceAccess } from "@/lib/auth/workspace";
import { getAIConfig, getAIProvider, type AIProvider } from "@/lib/ai";
import {
  SILEX_STORAGE_BUCKETS,
  SupabaseStorageProvider,
  type DownloadObjectParams,
  type DownloadObjectResult,
} from "@/lib/storage";

export const MAX_SUMMARY_INPUT_CHARS = 16000;

export const summarizeDocumentInputSchema = z.object({
  documentId: z.string().min(1, "Document ID is required"),
  workspaceId: z.string().optional(),
});

export interface DocumentSummaryData {
  summary: string;
  keyPoints: string[];
  actionItems: string[];
  highlights: string[];
  model: string;
  generatedAt: string;
  extractedCharCount: number;
  wasTruncated: boolean;
  binaryNotice?: string;
}

export interface SummarizeDocumentResponse {
  available: boolean;
  documentId: string;
  documentTitle: string;
  errorCode?: "AI_KEY_MISSING" | "AI_RATE_LIMITED" | "AI_UNAVAILABLE";
  message?: string;
  binaryNotice?: string;
  summary: DocumentSummaryData | null;
}

export interface DocumentSummaryStorageAdapter {
  downloadObject(params: DownloadObjectParams): Promise<DownloadObjectResult>;
}

export interface SummarizeDocumentDependencies {
  getServerAuthContext?: typeof getServerAuthContext;
  requireWorkspaceAccess?: typeof requireWorkspaceAccess;
  getDb?: typeof getDb;
  getAIProvider?: () => AIProvider;
  createStorageProvider?: () => DocumentSummaryStorageAdapter;
}

const TEXT_MIME_EXACT = new Set([
  "application/json",
  "application/xml",
  "application/javascript",
  "application/typescript",
  "application/x-yaml",
  "application/yaml",
  "application/sql",
]);

const TEXT_EXTENSIONS = [
  ".txt",
  ".md",
  ".markdown",
  ".csv",
  ".json",
  ".log",
  ".yml",
  ".yaml",
  ".xml",
  ".sql",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".html",
  ".css",
];

export function isTextExtractableFile(
  mimeType: string | null | undefined,
  fileName: string | null | undefined,
): boolean {
  const cleanMime = (mimeType || "").toLowerCase().trim().split(";")[0];
  if (cleanMime.startsWith("text/") || TEXT_MIME_EXACT.has(cleanMime)) {
    return true;
  }
  const lowerName = (fileName || "").toLowerCase().trim();
  return TEXT_EXTENSIONS.some((ext) => lowerName.endsWith(ext));
}

/**
 * Recursively extracts readable text strings from `contentJson` (TipTap, plain body/text, notes, etc.)
 * without importing Node built-ins.
 */
export function extractContentJsonText(contentJson: unknown): string {
  if (!contentJson) return "";
  if (typeof contentJson === "string") return contentJson;
  if (typeof contentJson !== "object") return "";

  const seen = new Set<unknown>();
  const parts: string[] = [];
  const skipKeys = new Set(["storagePath", "clientId", "projectId", "type", "marks", "attrs"]);

  const walk = (node: unknown, depth: number) => {
    if (!node || depth > 12) return;
    if (typeof node === "string") {
      const trimmed = node.trim();
      if (trimmed) parts.push(trimmed);
      return;
    }
    if (typeof node !== "object") return;
    if (seen.has(node)) return;
    seen.add(node);

    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }

    const rec = node as Record<string, unknown>;
    if (typeof rec.text === "string" && rec.text.trim()) {
      parts.push(rec.text.trim());
    }
    for (const [k, v] of Object.entries(rec)) {
      if (k === "text" || skipKeys.has(k)) continue;
      walk(v, depth + 1);
    }
  };

  walk(contentJson, 0);
  return parts.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

export function truncateSummaryText(
  rawText: string,
  maxChars: number = MAX_SUMMARY_INPUT_CHARS,
): { text: string; wasTruncated: boolean; originalLength: number } {
  const normalized = rawText
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (normalized.length <= maxChars) {
    return {
      text: normalized,
      wasTruncated: false,
      originalLength: normalized.length,
    };
  }

  return {
    text: `${normalized.slice(0, maxChars)}\n\n[Truncated after ${maxChars} characters for fast edge summarization]`,
    wasTruncated: true,
    originalLength: normalized.length,
  };
}

/**
 * Parses Gemini JSON response into a structured summary object.
 */
export function parseDocumentSummaryResponse(
  rawText: string,
  model: string,
  meta: { extractedCharCount: number; wasTruncated: boolean; binaryNotice?: string },
): DocumentSummaryData {
  const cleaned = rawText
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  try {
    const parsed = JSON.parse(cleaned) as Record<string, unknown>;
    const summary =
      typeof parsed.summary === "string" && parsed.summary.trim()
        ? parsed.summary.trim()
        : "Document content analyzed.";

    const toStringList = (val: unknown, max: number): string[] =>
      Array.isArray(val)
        ? val
            .map((v) => String(v).trim())
            .filter(Boolean)
            .slice(0, max)
        : [];

    const keyPoints = toStringList(parsed.keyPoints, 6);
    const actionItems = toStringList(parsed.actionItems, 6);
    const highlights = toStringList(parsed.highlights, 8);

    return {
      summary,
      keyPoints:
        keyPoints.length > 0
          ? keyPoints
          : ["Document structure and available metadata were reviewed."],
      actionItems,
      highlights,
      model,
      generatedAt: new Date().toISOString(),
      extractedCharCount: meta.extractedCharCount,
      wasTruncated: meta.wasTruncated,
      ...(meta.binaryNotice ? { binaryNotice: meta.binaryNotice } : {}),
    };
  } catch {
    return {
      summary: cleaned.slice(0, 700) || "Summary generated.",
      keyPoints: ["Review full document details in the editor."],
      actionItems: [],
      highlights: [],
      model,
      generatedAt: new Date().toISOString(),
      extractedCharCount: meta.extractedCharCount,
      wasTruncated: meta.wasTruncated,
      ...(meta.binaryNotice ? { binaryNotice: meta.binaryNotice } : {}),
    };
  }
}

/**
 * Core AI Document Summarization workflow (testable with injected DB/AI/storage dependencies).
 */
export async function summarizeDocumentCore(
  input: { documentId: string; workspaceId?: string },
  deps: SummarizeDocumentDependencies = {},
): Promise<SummarizeDocumentResponse> {
  const resolveAuth = deps.getServerAuthContext ?? getServerAuthContext;
  const resolveWorkspace = deps.requireWorkspaceAccess ?? requireWorkspaceAccess;
  const resolveDb = deps.getDb ?? getDb;

  await resolveAuth();
  const auth = await resolveWorkspace({ workspaceId: input.workspaceId });

  const database = resolveDb() as PostgresJsDatabase<typeof schema> | null;
  if (!database) {
    throw new Error("DATABASE_ERROR: Database client is uninitialized.");
  }

  // Batch 1 (parallel): Document row + attached files strictly scoped to auth.workspaceId
  const [docRows, attachmentRows] = await Promise.all([
    database
      .select()
      .from(documents)
      .where(
        and(
          eq(documents.id, input.documentId),
          eq(documents.workspaceId, auth.workspaceId),
          isNull(documents.deletedAt),
        ),
      )
      .limit(1),
    database
      .select()
      .from(attachments)
      .where(
        and(
          eq(attachments.workspaceId, auth.workspaceId),
          eq(attachments.attachedToType, "document"),
          eq(attachments.attachedToId, input.documentId),
          isNull(attachments.deletedAt),
        ),
      )
      .orderBy(desc(attachments.createdAt)),
  ]);

  if (docRows.length === 0) {
    throw new Error("NOT_FOUND: Document not found or access denied.");
  }

  const doc = docRows[0];
  const contentJson = (doc.contentJson || {}) as Record<string, unknown>;
  const linkedClientId =
    typeof contentJson.clientId === "string" && contentJson.clientId.trim()
      ? contentJson.clientId.trim()
      : null;
  const linkedProjectId =
    typeof contentJson.projectId === "string" && contentJson.projectId.trim()
      ? contentJson.projectId.trim()
      : null;
  const inlineStoragePath =
    typeof contentJson.storagePath === "string" && contentJson.storagePath.trim()
      ? contentJson.storagePath.trim()
      : null;

  const storage = deps.createStorageProvider
    ? deps.createStorageProvider()
    : new SupabaseStorageProvider(SILEX_STORAGE_BUCKETS.DOCUMENTS);

  // Determine storage candidates to extract text from
  const storageCandidates: Array<{
    storagePath: string;
    fileName: string;
    mimeType: string;
  }> = [];

  if (inlineStoragePath) {
    storageCandidates.push({
      storagePath: inlineStoragePath,
      fileName:
        typeof contentJson.fileName === "string" ? contentJson.fileName : doc.title,
      mimeType:
        typeof contentJson.mimeType === "string" ? contentJson.mimeType : "text/plain",
    });
  }

  for (const att of attachmentRows) {
    if (att.storagePath && att.storagePath !== inlineStoragePath) {
      storageCandidates.push({
        storagePath: att.storagePath,
        fileName: att.fileName,
        mimeType: att.mimeType,
      });
    }
  }

  const textCandidates = storageCandidates.filter((c) =>
    isTextExtractableFile(c.mimeType, c.fileName),
  );
  const binaryCandidates = storageCandidates.filter(
    (c) => !isTextExtractableFile(c.mimeType, c.fileName),
  );

  // Batch 2 (parallel): Optional folder, client, project metadata + up to 2 text files from silex-documents
  const [folderRows, clientRows, projectRows, ...downloadedFiles] = await Promise.all([
    doc.folderId
      ? database
          .select({ name: folders.name })
          .from(folders)
          .where(
            and(
              eq(folders.id, doc.folderId),
              eq(folders.workspaceId, auth.workspaceId),
              isNull(folders.deletedAt),
            ),
          )
          .limit(1)
      : Promise.resolve([]),
    linkedClientId
      ? database
          .select({ companyName: clients.companyName, status: clients.status })
          .from(clients)
          .where(
            and(
              eq(clients.id, linkedClientId),
              eq(clients.workspaceId, auth.workspaceId),
              isNull(clients.deletedAt),
            ),
          )
          .limit(1)
      : Promise.resolve([]),
    linkedProjectId
      ? database
          .select({ name: projects.name, code: projects.code, status: projects.status })
          .from(projects)
          .where(
            and(
              eq(projects.id, linkedProjectId),
              eq(projects.workspaceId, auth.workspaceId),
              isNull(projects.deletedAt),
            ),
          )
          .limit(1)
      : Promise.resolve([]),
    ...textCandidates.slice(0, 2).map((cand) =>
      storage
        .downloadObject({
          workspaceId: auth.workspaceId,
          storagePath: cand.storagePath,
          bucket: SILEX_STORAGE_BUCKETS.DOCUMENTS,
        })
        .then((res) => ({ cand, res }))
        .catch((err) => ({
          cand,
          res: {
            success: false,
            storagePath: cand.storagePath,
            bucket: SILEX_STORAGE_BUCKETS.DOCUMENTS,
            error: err instanceof Error ? err.message : String(err),
          } as DownloadObjectResult,
        })),
    ),
  ]);

  let binaryNotice: string | undefined;
  if (binaryCandidates.length > 0) {
    const names = binaryCandidates.map((b) => `${b.fileName} (${b.mimeType})`).join(", ");
    binaryNotice = `Binary attachment(s) detected (${names}). Scanned PDFs, images, and binary Office files have limited raw text extractable in-Worker; this summary prioritizes extracted text fields and metadata.`;
  }

  const sections: string[] = [
    `Document Title: ${doc.title}`,
    `Document Type: ${doc.isTemplate ? "Workspace Template" : "Document"}`,
    `Last Updated: ${doc.updatedAt instanceof Date ? doc.updatedAt.toISOString() : String(doc.updatedAt)}`,
  ];

  if (folderRows[0]?.name) {
    sections.push(`Folder: ${folderRows[0].name}`);
  }
  if (clientRows[0]) {
    sections.push(`Linked Client: ${clientRows[0].companyName} (${clientRows[0].status})`);
  }
  if (projectRows[0]) {
    const codeLabel = projectRows[0].code ? ` [${projectRows[0].code}]` : "";
    sections.push(`Linked Project: ${projectRows[0].name}${codeLabel} (${projectRows[0].status})`);
  }

  const structuredBody = extractContentJsonText(contentJson);
  if (structuredBody) {
    sections.push(`Document Body & Notes:\n${structuredBody}`);
  }

  if (attachmentRows.length > 0) {
    sections.push(
      `Attachments:\n${attachmentRows
        .map(
          (a) =>
            `- ${a.fileName} (${a.mimeType}, ${Math.max(1, Math.round(a.fileSizeBytes / 1024))} KB)`,
        )
        .join("\n")}`,
    );
  }

  const decoder = new TextDecoder("utf-8", { fatal: false });
  for (const { cand, res } of downloadedFiles) {
    if (res.success && res.data && res.data.byteLength > 0) {
      const decoded = decoder.decode(res.data).trim();
      if (decoded) {
        sections.push(`Extracted File (${cand.fileName}):\n${decoded}`);
      }
    }
  }

  const bounded = truncateSummaryText(sections.join("\n\n"), MAX_SUMMARY_INPUT_CHARS);

  const provider = deps.getAIProvider ? deps.getAIProvider() : getAIProvider();
  if (!provider || provider.id === "mock") {
    return {
      available: false,
      documentId: doc.id,
      documentTitle: doc.title,
      errorCode: "AI_KEY_MISSING",
      message:
        "AI Document Summarization is unavailable because GEMINI_API_KEY is not configured on the server.",
      binaryNotice,
      summary: null,
    };
  }

  const prompt = [
    "Analyze and summarize the following workspace document cleanly and accurately.",
    "",
    bounded.text,
    "",
    "Respond ONLY with valid JSON matching this schema:",
    "{",
    '  "summary": "2-4 concise sentences summarizing the purpose, scope, and conclusions of the document.",',
    '  "keyPoints": ["takeaway 1", "takeaway 2", "takeaway 3"],',
    '  "actionItems": ["concrete next step or follow-up 1", "action 2"],',
    '  "highlights": ["key date, entity, dollar figure, or topic tag"]',
    "}",
  ].join("\n");

  const config = getAIConfig();

  try {
    const result = await provider.generateText({
      prompt,
      systemInstruction:
        "You are SILEX Zenith, an executive document analyst. Summarize strictly from the provided document content and metadata without inventing facts. Output valid JSON only.",
      temperature: 0.25,
      maxTokens: Math.min(config.maxTokensOutput || 1024, 1024),
    });

    const parsedSummary = parseDocumentSummaryResponse(result.text, result.model, {
      extractedCharCount: bounded.originalLength,
      wasTruncated: bounded.wasTruncated,
      binaryNotice,
    });

    return {
      available: true,
      documentId: doc.id,
      documentTitle: doc.title,
      binaryNotice,
      summary: parsedSummary,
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
        documentId: doc.id,
        documentTitle: doc.title,
        errorCode: "AI_RATE_LIMITED",
        message:
          "Zenith AI is temporarily rate-limited by Gemini. Please wait a moment and try again.",
        binaryNotice,
        summary: null,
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
        documentId: doc.id,
        documentTitle: doc.title,
        errorCode: "AI_KEY_MISSING",
        message:
          "AI Document Summarization requires a valid GEMINI_API_KEY configured on the server.",
        binaryNotice,
        summary: null,
      };
    }

    return {
      available: false,
      documentId: doc.id,
      documentTitle: doc.title,
      errorCode: "AI_UNAVAILABLE",
      message: "Unable to summarize this document right now. Please try again shortly.",
      binaryNotice,
      summary: null,
    };
  }
}

/**
 * Server Function: summarizeDocumentFn
 * Generates a structured AI summary for a document in the authorized workspace.
 */
export const summarizeDocumentFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => summarizeDocumentInputSchema.parse(data))
  .handler(async ({ data }): Promise<SummarizeDocumentResponse> => {
    return summarizeDocumentCore(data);
  });
