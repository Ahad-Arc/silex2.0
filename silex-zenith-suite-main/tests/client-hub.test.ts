import test from "node:test";
import assert from "node:assert/strict";
import {
  buildClientHubAggregation,
  fetchClientHubDataCore,
  generateClientAiBriefCore,
  parseClientAiBriefResponse,
} from "../src/lib/server-functions/client-hub.server";
import { clients } from "../src/db/schema";
import { PgDialect } from "drizzle-orm/pg-core";

function createThenableSelectResult(rows: unknown[]) {
  return {
    from() {
      return this;
    },
    leftJoin() {
      return this;
    },
    innerJoin() {
      return this;
    },
    where() {
      return this;
    },
    orderBy() {
      return this;
    },
    groupBy() {
      return this;
    },
    limit() {
      return Promise.resolve(rows);
    },
    then(
      onFulfilled: (value: unknown[]) => unknown,
      onRejected?: (reason: unknown) => unknown,
    ) {
      return Promise.resolve(rows).then(onFulfilled, onRejected);
    },
  };
}

function createMockClientHubDb(options: {
  workspaceAClientId: string;
  workspaceAId: string;
  clientRecord: Record<string, unknown>;
  projectsRows?: unknown[];
  invoicesRows?: unknown[];
  paymentsRows?: unknown[];
  documentsRows?: unknown[];
  attachmentsRows?: unknown[];
}) {
  let selectCallCount = 0;

  const db = {
    select() {
      selectCallCount += 1;
      const callIdx = selectCallCount;
      return {
        from(table: unknown) {
          // Enforce workspace scoping in mock: only return client if first call and workspaceId matches
          if (table === clients) {
            return {
              where(condition: unknown) {
                return {
                  limit() {
                    const params = new PgDialect().sqlToQuery(condition as any).params;
                    const matchesWorkspaceA = params.includes(options.workspaceAId);
                    const matchesClientId = params.includes(options.workspaceAClientId);
                    if (matchesWorkspaceA && matchesClientId) {
                      return Promise.resolve([options.clientRecord]);
                    }
                    return Promise.resolve([]);
                  },
                };
              },
            };
          }

          if (callIdx === 2) return createThenableSelectResult([]); // contacts
          if (callIdx === 3) return createThenableSelectResult([]); // notes
          if (callIdx === 4) return createThenableSelectResult(options.projectsRows ?? []); // projects
          if (callIdx === 5) return createThenableSelectResult([]); // task counts
          if (callIdx === 6) return createThenableSelectResult(options.invoicesRows ?? []); // invoices
          if (callIdx === 7) return createThenableSelectResult(options.paymentsRows ?? []); // payments
          if (callIdx === 8) return createThenableSelectResult(options.attachmentsRows ?? []); // attachments
          if (callIdx === 9) return createThenableSelectResult(options.documentsRows ?? []); // documents
          return createThenableSelectResult([]);
        },
      };
    },
  } as any;

  return { db, getSelectCallCount: () => selectCallCount };
}

test("1. KPI AGGREGATION & TIMELINE SORTING — Computes totals accurately and sorts newest-first", () => {
  const result = buildClientHubAggregation({
    client: {
      id: "cli-1",
      workspaceId: "ws-a",
      companyName: "Acme Holdings",
      website: "https://acme.example.com",
      status: "Active",
      createdAt: new Date("2026-01-01T00:00:00Z"),
      updatedAt: new Date("2026-01-01T00:00:00Z"),
    },
    contacts: [
      {
        id: "con-1",
        firstName: "Jane",
        lastName: "Doe",
        email: "jane@acme.example.com",
        phone: "+1-555-0100",
        jobTitle: "CFO",
        isPrimary: true,
      },
    ],
    notes: [],
    projects: [
      {
        id: "proj-1",
        name: "Platform Redesign",
        code: "PR-1",
        description: null,
        status: "in_progress",
        budgetCents: 1200000,
        createdAt: new Date("2026-02-01T10:00:00Z"),
      },
      {
        id: "proj-2",
        name: "Brand Audit",
        code: "BA-1",
        description: null,
        status: "completed",
        budgetCents: 400000,
        createdAt: new Date("2026-01-15T10:00:00Z"),
      },
    ],
    projectTaskCounts: [
      { projectId: "proj-1", totalTasks: 4, completedTasks: 2 },
    ],
    invoices: [
      {
        id: "inv-1",
        invoiceNumber: "INV-1001",
        status: "paid",
        currency: "USD",
        totalCents: 500000,
        amountPaidCents: 500000,
        issueDate: new Date("2026-02-05T09:00:00Z"),
        dueDate: new Date("2026-02-19T09:00:00Z"),
        createdAt: new Date("2026-02-05T09:00:00Z"),
      },
      {
        id: "inv-2",
        invoiceNumber: "INV-1002",
        status: "sent",
        currency: "USD",
        totalCents: 300000,
        amountPaidCents: 100000,
        issueDate: new Date("2026-02-10T09:00:00Z"),
        dueDate: new Date("2026-02-24T09:00:00Z"),
        createdAt: new Date("2026-02-10T09:00:00Z"),
      },
      {
        id: "inv-3",
        invoiceNumber: "INV-1003",
        status: "cancelled",
        currency: "USD",
        totalCents: 999999,
        amountPaidCents: 0,
        issueDate: new Date("2026-02-11T09:00:00Z"),
        dueDate: new Date("2026-02-25T09:00:00Z"),
        createdAt: new Date("2026-02-11T09:00:00Z"),
      },
    ],
    payments: [
      {
        payment: {
          id: "pay-1",
          invoiceId: "inv-1",
          amountCents: 500000,
          currency: "USD",
          paymentMethod: "stripe",
          transactionReference: "ch_123",
          paidAt: new Date("2026-02-06T12:00:00Z"),
        },
        invoiceNumber: "INV-1001",
      },
      {
        payment: {
          id: "pay-2",
          invoiceId: "inv-2",
          amountCents: 100000,
          currency: "USD",
          paymentMethod: "wire",
          transactionReference: null,
          paidAt: new Date("2026-02-15T15:00:00Z"),
        },
        invoiceNumber: "INV-1002",
      },
    ],
    documents: [
      {
        id: "doc-1",
        title: "MSA Agreement",
        isTemplate: false,
        createdAt: new Date("2026-02-12T08:00:00Z"),
        updatedAt: new Date("2026-02-12T08:00:00Z"),
      },
    ],
    attachments: [
      {
        id: "att-1",
        fileName: "Signed_SOW.pdf",
        fileSizeBytes: 204800,
        mimeType: "application/pdf",
        storagePath: "ws-a/client/cli-1/Signed_SOW.pdf",
        attachedToType: "client",
        attachedToId: "cli-1",
        createdAt: new Date("2026-02-20T18:00:00Z"),
      },
    ],
  });

  // Cancelled invoice (999999) is excluded from totalBilled and outstandingBalance
  assert.equal(result.metrics.totalBilled, 800000);
  assert.equal(result.metrics.totalPaid, 600000);
  assert.equal(result.metrics.outstandingBalance, 200000);
  assert.equal(result.metrics.activeProjectsCount, 1);
  assert.equal(result.metrics.completedProjectsCount, 1);
  assert.equal(result.metrics.documentsCount, 2);

  // Project task progress calculation
  assert.equal(result.projects[0].progressPercent, 50);
  assert.equal(result.projects[1].progressPercent, 100);

  // Chronological timeline sorted strictly newest-first
  assert.equal(result.timeline.length, 9);
  for (let i = 1; i < result.timeline.length; i++) {
    const prev = new Date(result.timeline[i - 1].timestamp).getTime();
    const curr = new Date(result.timeline[i].timestamp).getTime();
    assert.ok(prev >= curr, `Timeline item ${i - 1} must be >= item ${i}`);
  }
  assert.equal(result.timeline[0].id, "attachment-att-1");
  assert.equal(result.timeline[1].id, "payment-pay-2");
});

test("2. WORKSPACE ISOLATION — Client from Workspace A cannot be read from Workspace B", async () => {
  const wsA = "ws-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const wsB = "ws-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const clientAId = "cli-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

  const clientARecord = {
    id: clientAId,
    workspaceId: wsA,
    companyName: "Tenant A Corp",
    website: "https://tenanta.com",
    status: "Active",
    billingAddress: {},
    shippingAddress: {},
    customFields: {},
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const { db } = createMockClientHubDb({
    workspaceAClientId: clientAId,
    workspaceAId: wsA,
    clientRecord: clientARecord,
  });

  // Authorized workspace A access succeeds
  const allowed = await fetchClientHubDataCore(
    { clientId: clientAId },
    {
      getServerAuthContext: async () => ({ userId: "usr-a" } as any),
      requireWorkspaceAccess: async () => ({ workspaceId: wsA, userId: "usr-a" } as any),
      getDb: () => db,
    },
  );
  assert.equal(allowed.client.id, clientAId);
  assert.equal(allowed.client.companyName, "Tenant A Corp");

  // Cross-workspace B access is rejected with NOT_FOUND
  await assert.rejects(
    async () => {
      await fetchClientHubDataCore(
        { clientId: clientAId },
        {
          getServerAuthContext: async () => ({ userId: "usr-b" } as any),
          requireWorkspaceAccess: async () => ({ workspaceId: wsB, userId: "usr-b" } as any),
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

test("3. AI CLIENT BRIEF — Structured JSON output and graceful error/rate-limit fallback", async () => {
  const wsA = "ws-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const clientAId = "cli-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

  const { db } = createMockClientHubDb({
    workspaceAClientId: clientAId,
    workspaceAId: wsA,
    clientRecord: {
      id: clientAId,
      workspaceId: wsA,
      companyName: "Northstar Logistics",
      website: "https://northstar.example.com",
      status: "Active",
      createdAt: new Date(),
      updatedAt: new Date(),
    },
  });

  const baseDeps = {
    getServerAuthContext: async () => ({ userId: "usr-a" } as any),
    requireWorkspaceAccess: async () => ({ workspaceId: wsA, userId: "usr-a" } as any),
    getDb: () => db,
  };

  // A. Structured Gemini JSON response parsing (including markdown code fences)
  const successRes = await generateClientAiBriefCore(
    { clientId: clientAId },
    {
      ...baseDeps,
      getAIProvider: () => ({
        id: "gemini",
        name: "Google Gemini AI",
        async generateText() {
          return {
            model: "gemini-3.6-flash",
            text: [
              "```json",
              JSON.stringify({
                accountHealth: "Needs Attention",
                executiveSummary:
                  "Northstar Logistics has active deliverables underway with one open receivable balance.",
                keyDeliverablesAndOpenItems: [
                  "Finalize Q4 routing rollout",
                  "Follow up on overdue retainer invoice",
                ],
                recommendedNextActions: [
                  "Send invoice reminder to billing contact",
                  "Review sprint milestone dates",
                  "Schedule executive check-in",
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
    },
  );

  assert.equal(successRes.available, true);
  assert.ok(successRes.brief);
  assert.equal(successRes.brief?.accountHealth, "Needs Attention");
  assert.match(successRes.brief?.executiveSummary || "", /Northstar Logistics/);
  assert.equal(successRes.brief?.keyDeliverablesAndOpenItems.length, 2);
  assert.equal(successRes.brief?.recommendedNextActions.length, 3);

  // B. Graceful fallback when GEMINI_API_KEY is missing (Mock provider selected)
  const missingKeyRes = await generateClientAiBriefCore(
    { clientId: clientAId },
    {
      ...baseDeps,
      getAIProvider: () => ({
        id: "mock",
        name: "SILEX Mock Provider",
        async generateText() {
          return { text: "mock", model: "mock" };
        },
        async createEmbedding() {
          return { embedding: [], dimensions: 1536 };
        },
      }),
    },
  );

  assert.equal(missingKeyRes.available, false);
  assert.equal(missingKeyRes.errorCode, "AI_KEY_MISSING");
  assert.ok(missingKeyRes.message && missingKeyRes.message.includes("GEMINI_API_KEY"));
  assert.equal(missingKeyRes.brief, null);

  // C. Graceful fallback when Gemini returns 429 rate-limit error
  const rateLimitRes = await generateClientAiBriefCore(
    { clientId: clientAId },
    {
      ...baseDeps,
      getAIProvider: () => ({
        id: "gemini",
        name: "Google Gemini AI",
        async generateText() {
          throw new Error("Gemini API error (429): Quota exceeded");
        },
        async createEmbedding() {
          return { embedding: [], dimensions: 1536 };
        },
      }),
    },
  );

  assert.equal(rateLimitRes.available, false);
  assert.equal(rateLimitRes.errorCode, "AI_RATE_LIMITED");
  assert.match(rateLimitRes.message || "", /rate-limited/i);

  // D. Fallback parser preserves structured brief if non-JSON prose is returned
  const proseParsed = parseClientAiBriefResponse("Client is healthy and on track.", "gemini-3.6-flash");
  assert.equal(proseParsed.accountHealth, "Healthy");
  assert.equal(proseParsed.recommendedNextActions.length, 3);
});
