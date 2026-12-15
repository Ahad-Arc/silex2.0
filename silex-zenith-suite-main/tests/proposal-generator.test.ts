import test from "node:test";
import assert from "node:assert/strict";
import { PDFDocument } from "pdf-lib";
import { PgDialect } from "drizzle-orm/pg-core";
import { buildProposalPdfBytes } from "../src/lib/pdf/proposal-pdf";
import {
  exportProposalPdfCore,
  formatProposalMarkdown,
  generateClientProposalCore,
  saveProposalToDocumentsCore,
  convertProposalToDraftInvoiceCore,
} from "../src/lib/server-functions/proposal-generator.server";
import { SILEX_STORAGE_BUCKETS } from "../src/lib/storage";
import { clients } from "../src/db/schema";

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

function createMockProposalDb(options: {
  workspaceAId: string;
  clientAId: string;
  clientRow: Record<string, unknown>;
  clientJoinedRow?: Record<string, unknown>;
}) {
  let callCount = 0;

  return {
    select() {
      callCount += 1;
      const idx = callCount;
      return {
        from(table: unknown) {
          if (table === clients) {
            return {
              leftJoin() {
                return this;
              },
              where(condition: unknown) {
                return {
                  limit() {
                    const params = new PgDialect().sqlToQuery(condition as any).params;
                    if (
                      params.includes(options.workspaceAId) &&
                      params.includes(options.clientAId)
                    ) {
                      return Promise.resolve([
                        options.clientJoinedRow ?? options.clientRow,
                      ]);
                    }
                    return Promise.resolve([]);
                  },
                };
              },
            };
          }

          if (idx === 2) {
            return createThenableSelectResult([
              { name: "Zenith Studio", ownerEmail: "owner@zenith.studio" },
            ]);
          }
          if (idx === 3) {
            return createThenableSelectResult([
              { taxId: "TAX-100", defaultCurrency: "USD" },
            ]);
          }
          return createThenableSelectResult([]);
        },
      };
    },
  } as any;
}

test("1. WORKSPACE ISOLATION — Client belonging to Workspace A is rejected from Workspace B", async () => {
  const wsA = "ws-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const wsB = "ws-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const clientAId = "cli-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

  const sampleProposal = {
    title: "Q1 Architecture Proposal",
    executiveOverview: "Modernization roadmap.",
    deliverables: [
      {
        title: "Cloud Setup",
        description: "Configure Workers + DB.",
        acceptanceCriteria: "Zero-downtime deploy.",
      },
    ],
    timelinePhases: [
      { phase: "Phase 1", duration: "2 weeks", milestones: ["Audit"] },
    ],
    lineItems: [{ description: "Architecture", quantity: 1, unitPrice: 3000 }],
    termsAndAssumptions: ["Net-14"],
    currency: "USD",
  };

  const makeWsBDeps = () => ({
    getServerAuthContext: async () => ({ userId: "usr-b" } as any),
    requireWorkspaceAccess: async () =>
      ({ workspaceId: wsB, userId: "usr-b", workspace: { name: "B" } } as any),
    getDb: () =>
      createMockProposalDb({
        workspaceAId: wsA,
        clientAId,
        clientRow: {
          id: clientAId,
          workspaceId: wsA,
          companyName: "Tenant A Labs",
          status: "Active",
        },
      }),
    skipRagIndexing: true,
  });

  await assert.rejects(
    () =>
      generateClientProposalCore(
        { clientId: clientAId, projectBrief: "Build customer portal" },
        makeWsBDeps(),
      ),
    /NOT_FOUND/i,
  );

  await assert.rejects(
    () =>
      saveProposalToDocumentsCore(
        { clientId: clientAId, proposal: sampleProposal },
        makeWsBDeps(),
      ),
    /NOT_FOUND/i,
  );

  await assert.rejects(
    () =>
      exportProposalPdfCore(
        { clientId: clientAId, proposal: sampleProposal },
        makeWsBDeps(),
      ),
    /NOT_FOUND/i,
  );

  await assert.rejects(
    () =>
      convertProposalToDraftInvoiceCore(
        { clientId: clientAId, proposal: sampleProposal },
        makeWsBDeps(),
      ),
    /NOT_FOUND/i,
  );
});

test("2. PROPOSAL GENERATION & FALLBACKS — Parses structured proposal JSON and handles missing/rate-limited Gemini API key", async () => {
  const wsA = "ws-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const clientAId = "cli-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

  const makeBaseDeps = (providerImpl: any) => ({
    getServerAuthContext: async () => ({ userId: "usr-a" } as any),
    requireWorkspaceAccess: async () =>
      ({ workspaceId: wsA, userId: "usr-a", workspace: { name: "Silex Agency" } } as any),
    getDb: () =>
      createMockProposalDb({
        workspaceAId: wsA,
        clientAId,
        clientRow: {
          id: clientAId,
          workspaceId: wsA,
          companyName: "Northstar Logistics",
          status: "Active",
        },
      }),
    getAIProvider: () => providerImpl,
  });

  // A. Structured Gemini output parsing
  const genRes = await generateClientProposalCore(
    {
      clientId: clientAId,
      projectBrief: "Redesign B2B portal with SSO and real-time shipment tracking.",
      budgetHint: "$15,000",
      timelineHint: "6 weeks",
      currency: "USD",
    },
    makeBaseDeps({
      id: "gemini",
      name: "Google Gemini AI",
      async generateText() {
        return {
          model: "gemini-3.6-flash",
          text: [
            "```json",
            JSON.stringify({
              title: "Northstar B2B Portal Modernization SOW",
              executiveOverview:
                "Silex Agency will redesign Northstar Logistics' B2B portal with SSO authentication and real-time shipment telemetry.",
              deliverables: [
                {
                  title: "SSO & RBAC Portal Core",
                  description: "Enterprise SAML/OAuth login and workspace role controls.",
                  acceptanceCriteria: "All test accounts authenticate cleanly.",
                },
                {
                  title: "Live Telemetry Dashboard",
                  description: "Real-time shipment status feed and alerting.",
                  acceptanceCriteria: "Updates stream within 2 seconds.",
                },
              ],
              timelinePhases: [
                {
                  phase: "Phase 1: Discovery & UX",
                  duration: "2 weeks",
                  milestones: ["Wireframes", "Architecture spec"],
                },
                {
                  phase: "Phase 2: Engineering & QA",
                  duration: "4 weeks",
                  milestones: ["Portal release", "UAT sign-off"],
                },
              ],
              lineItems: [
                { description: "Discovery & UX Architecture", quantity: 1, unitPrice: 4000 },
                { description: "Portal Engineering & SSO", quantity: 1, unitPrice: 11000 },
              ],
              termsAndAssumptions: [
                "50% upfront upon SOW signature; 50% on production launch.",
                "Client provides sandbox API credentials prior to Phase 2.",
              ],
            }),
            "```",
          ].join("\n"),
        };
      },
      async createEmbedding() {
        return { embedding: [], dimensions: 1536 };
      },
    }),
  );

  assert.equal(genRes.available, true);
  assert.ok(genRes.proposal);
  assert.equal(genRes.proposal?.title, "Northstar B2B Portal Modernization SOW");
  assert.equal(genRes.proposal?.deliverables.length, 2);
  assert.equal(genRes.proposal?.timelinePhases.length, 2);
  assert.equal(genRes.proposal?.lineItems.length, 2);
  assert.equal(genRes.proposal?.lineItems[1].unitPrice, 11000);

  const md = formatProposalMarkdown(genRes.proposal!, "Northstar Logistics");
  assert.ok(md.includes("# Northstar B2B Portal Modernization SOW"));
  assert.ok(md.includes("USD 15000.00"));

  // B. Missing GEMINI_API_KEY fallback
  const missingKeyRes = await generateClientProposalCore(
    { clientId: clientAId, projectBrief: "Build analytics portal" },
    makeBaseDeps({
      id: "mock",
      name: "Mock",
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
  assert.equal(missingKeyRes.proposal, null);

  // C. Gemini 429 rate-limit fallback
  const rateLimitRes = await generateClientProposalCore(
    { clientId: clientAId, projectBrief: "Build analytics portal" },
    makeBaseDeps({
      id: "gemini",
      name: "Google Gemini AI",
      async generateText() {
        throw new Error("Gemini API error (429): Quota exceeded");
      },
      async createEmbedding() {
        return { embedding: [], dimensions: 1536 };
      },
    }),
  );
  assert.equal(rateLimitRes.available, false);
  assert.equal(rateLimitRes.errorCode, "AI_RATE_LIMITED");
  assert.equal(rateLimitRes.proposal, null);
});

test("3. PROPOSAL PDF & SILEX-EXPORTS — Generates multi-page %PDF- and uploads to silex-exports", async () => {
  const wsA = "ws-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const clientAId = "cli-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

  const longDeliverables = Array.from({ length: 14 }, (_, idx) => ({
    title: `Deliverable Module #${idx + 1}`,
    description:
      "Full-stack architecture, automated regression tests, telemetry instrumentation, and production runbooks.",
    acceptanceCriteria: "Passes E2E test suite and security review.",
  }));

  const longLineItems = Array.from({ length: 18 }, (_, idx) => ({
    description: `Engineering Work Package #${idx + 1} — Cloud edge optimization & API integration`,
    quantity: 1,
    unitPrice: 1250,
  }));

  const proposalPayload = {
    title: "Enterprise Multi-Phase Transformation Proposal",
    executiveOverview:
      "Comprehensive multi-quarter initiative transforming core client operations onto edge infrastructure.",
    deliverables: longDeliverables,
    timelinePhases: [
      { phase: "Phase 1: Foundation", duration: "3 weeks", milestones: ["Schema", "Edge Auth"] },
      { phase: "Phase 2: Rollout", duration: "5 weeks", milestones: ["Beta", "GA Launch"] },
    ],
    lineItems: longLineItems,
    termsAndAssumptions: ["Net-14 payment terms.", "Includes 30-day warranty window."],
    currency: "USD",
  };

  // Direct PDF build check
  const pdfBytes = await buildProposalPdfBytes({
    proposal: proposalPayload,
    workspace: {
      name: "Silex Zenith Studio",
      contactEmail: "team@silex.studio",
      taxId: "US-12-34567",
    },
    client: {
      companyName: "Horizon Aerospace",
      contactName: "Elena Vance",
      contactEmail: "elena@horizon.aero",
      website: "https://horizon.aero",
    },
  });

  assert.equal(new TextDecoder().decode(pdfBytes.slice(0, 5)), "%PDF-");
  const parsedPdf = await PDFDocument.load(pdfBytes);
  assert.ok(
    parsedPdf.getPageCount() >= 2,
    `Expected >= 2 pages for multi-section proposal, got ${parsedPdf.getPageCount()}`,
  );

  // Full exportProposalPdfCore wiring to silex-exports
  let uploadedBucket: string | undefined;
  let uploadedPath: string | undefined;
  let uploadedContentType: string | undefined;

  const db = createMockProposalDb({
    workspaceAId: wsA,
    clientAId,
    clientRow: { id: clientAId, workspaceId: wsA, companyName: "Horizon Aerospace" },
    clientJoinedRow: {
      client: {
        id: clientAId,
        companyName: "Horizon Aerospace",
        website: "https://horizon.aero",
        billingAddress: { city: "Seattle", state: "WA", country: "USA" },
      },
      contact: {
        firstName: "Elena",
        lastName: "Vance",
        email: "elena@horizon.aero",
        phone: "+1-555-0100",
      },
    },
  });

  const exportRes = await exportProposalPdfCore(
    { clientId: clientAId, proposal: proposalPayload },
    {
      getServerAuthContext: async () => ({ userId: "usr-a" } as any),
      requireWorkspaceAccess: async () =>
        ({ workspaceId: wsA, userId: "usr-a", workspace: { name: "Silex Zenith Studio" } } as any),
      getDb: () => db,
      createStorageProvider: () => ({
        async uploadObject(params) {
          uploadedBucket = params.bucket;
          uploadedPath = params.storagePath;
          uploadedContentType = params.contentType;
          return {
            success: true,
            storagePath: params.storagePath,
            bucket: params.bucket || SILEX_STORAGE_BUCKETS.EXPORTS,
          };
        },
        async getSignedDownloadUrl(params) {
          return {
            success: true,
            mode: "supabase" as const,
            storagePath: params.storagePath,
            downloadUrl: `https://storage.supabase.co/object/sign/${params.bucket}/${params.storagePath}?token=prop-sig`,
            expiresAt: "2026-12-15T16:00:00.000Z",
            isAvailable: true,
          };
        },
      }),
    },
  );

  assert.equal(uploadedBucket, "silex-exports");
  assert.equal(uploadedContentType, "application/pdf");
  assert.ok(uploadedPath?.startsWith(`workspaces/${wsA}/proposals/`));
  assert.ok(uploadedPath?.endsWith(".pdf"));
  assert.ok(exportRes.downloadUrl.includes("/silex-exports/"));
  assert.ok(exportRes.sizeBytes > 1000);
});
