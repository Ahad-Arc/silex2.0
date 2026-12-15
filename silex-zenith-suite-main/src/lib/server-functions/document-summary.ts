import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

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
 * Server Function: summarizeDocumentFn
 * Generates a structured AI summary for a document in the authorized workspace.
 */
export const summarizeDocumentFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => summarizeDocumentInputSchema.parse(data))
  .handler(async ({ data }): Promise<SummarizeDocumentResponse> => {
    if (typeof window !== "undefined") {
      throw new Error(
        "[SILEX Security Guard] summarizeDocumentFn cannot be executed in browser context.",
      );
    }
    const { summarizeDocumentCore } = await import("./document-summary.server");
    return summarizeDocumentCore(data);
  });
