import test from "node:test";
import assert from "node:assert/strict";
import { PgDialect } from "drizzle-orm/pg-core";
import {
  MAX_SUMMARY_INPUT_CHARS,
  extractContentJsonText,
  parseDocumentSummaryResponse,
  summarizeDocumentCore,
  truncateSummaryText,
} from "../src/lib/server-functions/document-summary.server";
import { SILEX_STORAGE_BUCKETS } from "../src/lib/storage";
import { documents } from "../src/db/schema";

function createThenableSelectResult(rows: unknown[]) {
  return {
    from() {
      return this;
    },
    leftJoin() {
      return this;
    },
    where() {
      return this;
    },
    orderBy() {
      return this;
    },
    limit() {
      return Promise.resolve(rows);
    },
    then(
      onFulfilled: (v: unknown[]) => unknown,
      onRejected?: (e: unknown) => unknown,
    ) {
      return Promise.resolve(rows).then(onFulfilled, onRejected);
    },
  };
}

function createMockDocSummaryDb(options: {
  workspaceAId: string;
  docAId: string;
  docRow: Record<string, unknown>;
  attachmentRows?: unknown[];
  folderRows?: unknown[];
  clientRows?: unknown[];
  projectRows?: unknown[];
}) {
  let callCount = 0;
  return {
    select() {
      callCount += 1;
      const idx = callCount;
      return {
        from(table: unknown) {
          if (table === documents) {
            return {
              where(condition: unknown) {
                return {
                  limit() {
                    const params = new PgDialect().sqlToQuery(condition as any).params;
                    if (
                      params.includes(options.workspaceAId) &&
                      params.includes(options.docAId)
                    ) {
                      return Promise.resolve([options.docRow]);
                    }
                    return Promise.resolve([]);
                  },
                };
              },
            };
          }

          if (idx === 2) return createThenableSelectResult(options.attachmentRows ?? []);
          if (idx === 3) return createThenableSelectResult(options.folderRows ?? []);
          if (idx === 4) return createThenableSelectResult(options.clientRows ?? []);
          if (idx === 5) return createThenableSelectResult(options.projectRows ?? []);
          return createThenableSelectResult([]);
        },
      };
    },
  } as any;
}

test("1. WORKSPACE ISOLATION — Document belonging to Workspace A is rejected from Workspace B", async () => {
  const wsA = "ws-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const wsB = "ws-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const docAId = "doc-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

  const db = createMockDocSummaryDb({
    workspaceAId: wsA,
    docAId,
    docRow: {
      id: docAId,
      workspaceId: wsA,
      folderId: null,
      title: "Confidential Board Deck Notes",
      contentJson: { body: "Q4 financials and M&A targets." },
      isTemplate: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    },
  });

  await assert.rejects(
    async () => {
      await summarizeDocumentCore(
        { documentId: docAId },
        {
          getServerAuthContext: async () => ({ userId: "usr-b" } as any),
          requireWorkspaceAccess: async () =>
            ({ workspaceId: wsB, userId: "usr-b" } as any),
          getDb: () => db,
        },
      );
    },
    (err: Error) => {
      assert.match(err.message, /NOT_FOUND/i);
      return true;
    },
  );
});

test("2. BOUNDED EXTRACTION & STRUCTURED OUTPUT — Extracts text, downloads from silex-documents, bounds length, and parses summary JSON", async () => {
  const wsA = "ws-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const docAId = "doc-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

  // Verify nested TipTap JSON extraction & truncation helper directly
  const nestedText = extractContentJsonText({
    type: "doc",
    content: [
      { type: "paragraph", content: [{ type: "text", text: "Scope of work for Q1." }] },
      { type: "paragraph", content: [{ type: "text", text: "Budget cap $45,000." }] },
    ],
  });
  assert.ok(nestedText.includes("Scope of work for Q1."));
  assert.ok(nestedText.includes("Budget cap $45,000."));

  const oversized = "A".repeat(MAX_SUMMARY_INPUT_CHARS + 5000);
  const bounded = truncateSummaryText(oversized, MAX_SUMMARY_INPUT_CHARS);
  assert.equal(bounded.wasTruncated, true);
  assert.ok(bounded.text.includes("Truncated after"));
  assert.ok(bounded.text.length < oversized.length);

  // Full summarizeDocumentCore integration with storage extraction + binary notice + Gemini JSON parsing
  const largeAttachmentText = "Clause 1: Delivery SLA is 99.9%.\n".repeat(800);
  let downloadedBucket: string | undefined;
  let capturedPrompt = "";

  const db = createMockDocSummaryDb({
    workspaceAId: wsA,
    docAId,
    docRow: {
      id: docAId,
      workspaceId: wsA,
      folderId: "fld-1",
      title: "Enterprise SLA & Scope Addendum",
      contentJson: {
        body: "Primary technical addendum covering SLA uptime guarantees.",
        clientId: "cli-1",
      },
      isTemplate: false,
      createdAt: new Date("2026-12-01T00:00:00Z"),
      updatedAt: new Date("2026-12-10T00:00:00Z"),
    },
    attachmentRows: [
      {
        id: "att-text-1",
        fileName: "sla-clauses.txt",
        fileSizeBytes: largeAttachmentText.length,
        mimeType: "text/plain",
        storagePath: `${wsA}/document/${docAId}/sla-clauses.txt`,
      },
      {
        id: "att-bin-1",
        fileName: "signed-scan.pdf",
        fileSizeBytes: 512000,
        mimeType: "application/pdf",
        storagePath: `${wsA}/document/${docAId}/signed-scan.pdf`,
      },
    ],
    folderRows: [{ name: "Legal" }],
    clientRows: [{ companyName: "Northstar Aerospace", status: "Active" }],
  });

  const res = await summarizeDocumentCore(
    { documentId: docAId },
    {
      getServerAuthContext: async () => ({ userId: "usr-a" } as any),
      requireWorkspaceAccess: async () =>
        ({ workspaceId: wsA, userId: "usr-a" } as any),
      getDb: () => db,
      createStorageProvider: () => ({
        async downloadObject(params) {
          downloadedBucket = params.bucket;
          return {
            success: true,
            storagePath: params.storagePath,
            bucket: params.bucket || SILEX_STORAGE_BUCKETS.DOCUMENTS,
            data: new TextEncoder().encode(largeAttachmentText),
          };
        },
      }),
      getAIProvider: () => ({
        id: "gemini",
        name: "Google Gemini AI",
        async generateText(opts) {
          capturedPrompt = opts.prompt;
          return {
            model: "gemini-3.6-flash",
            text: [
              "```json",
              JSON.stringify({
                summary:
                  "This addendum establishes a 99.9% uptime SLA for Northstar Aerospace and documents legal obligations.",
                keyPoints: [
                  "Guarantees 99.9% service availability",
                  "Filed under the Legal folder for Northstar Aerospace",
                  "Accompanied by signed scan attachment",
                ],
                actionItems: [
                  "Verify monitoring alerts meet the 99.9% SLA",
                  "Archive signed-scan.pdf reference",
                ],
                highlights: ["99.9% SLA", "Northstar Aerospace", "Legal"],
              }),
              "```",
            ].join("\n"),
          };
        },
        async createEmbedding() {
          return { embedding: [], dimensions: 1536 };
        },
      }),
    },
  );

  assert.equal(downloadedBucket, "silex-documents");
  assert.ok(capturedPrompt.includes("Northstar Aerospace"));
  assert.ok(capturedPrompt.includes("Clause 1: Delivery SLA is 99.9%."));
  assert.equal(res.available, true);
  assert.ok(res.binaryNotice?.includes("signed-scan.pdf"));
  assert.ok(res.summary);
  assert.equal(res.summary?.wasTruncated, true);
  assert.equal(res.summary?.keyPoints.length, 3);
  assert.equal(res.summary?.actionItems.length, 2);
  assert.deepEqual(res.summary?.highlights, ["99.9% SLA", "Northstar Aerospace", "Legal"]);

  // Verify non-JSON fallback parsing never crashes
  const fallback = parseDocumentSummaryResponse("Plain prose overview.", "gemini-3.6-flash", {
    extractedCharCount: 100,
    wasTruncated: false,
  });
  assert.equal(fallback.summary, "Plain prose overview.");
  assert.ok(fallback.keyPoints.length >= 1);
});

test("3. GRACEFUL FALLBACKS — Handles missing GEMINI_API_KEY and 429 rate limits cleanly", async () => {
  const wsA = "ws-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const docAId = "doc-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

  const makeDeps = (providerImpl: any) => {
    const db = createMockDocSummaryDb({
      workspaceAId: wsA,
      docAId,
      docRow: {
        id: docAId,
        workspaceId: wsA,
        folderId: null,
        title: "Q4 Planning Memo",
        contentJson: { body: "Launch goals." },
        isTemplate: false,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    });
    return {
      getServerAuthContext: async () => ({ userId: "usr-a" } as any),
      requireWorkspaceAccess: async () =>
        ({ workspaceId: wsA, userId: "usr-a" } as any),
      getDb: () => db,
      getAIProvider: () => providerImpl,
    };
  };

  // Missing GEMINI_API_KEY -> MockAIProvider active
  const missingKeyRes = await summarizeDocumentCore(
    { documentId: docAId },
    makeDeps({
      id: "mock",
      name: "SILEX Mock Provider",
      async generateText() {
        return { text: "mock", model: "mock" };
      },
      async createEmbedding() {
        return { embedding: [], dimensions: 1536 };
      },
    }),
  );
  assert.equal(missingKeyRes.available, false);
  assert.equal(missingKeyRes.errorCode, "AI_KEY_MISSING");
  assert.ok(missingKeyRes.message?.includes("GEMINI_API_KEY"));
  assert.equal(missingKeyRes.summary, null);

  // Gemini 429 rate-limit response
  const rateLimitRes = await summarizeDocumentCore(
    { documentId: docAId },
    makeDeps({
      id: "gemini",
      name: "Google Gemini AI",
      async generateText() {
        throw new Error("Gemini API error (429): RESOURCE_EXHAUSTED quota exceeded");
      },
      async createEmbedding() {
        return { embedding: [], dimensions: 1536 };
      },
    }),
  );
  assert.equal(rateLimitRes.available, false);
  assert.equal(rateLimitRes.errorCode, "AI_RATE_LIMITED");
  assert.match(rateLimitRes.message || "", /rate-limited/i);
  assert.equal(rateLimitRes.summary, null);
});
