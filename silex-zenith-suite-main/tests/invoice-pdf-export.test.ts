import test from "node:test";
import assert from "node:assert/strict";
import { PDFDocument } from "pdf-lib";
import { PgDialect } from "drizzle-orm/pg-core";
import { buildInvoicePdfBytes, formatPdfCurrency } from "../src/lib/pdf/invoice-pdf";
import { exportInvoicePdfCore } from "../src/lib/server-functions/invoice-export.server";
import {
  SILEX_STORAGE_BUCKETS,
  verifyStoragePathTenantOwnership,
} from "../src/lib/storage";
import { invoices } from "../src/db/schema";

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

function createMockInvoiceExportDb(options: {
  workspaceAId: string;
  invoiceAId: string;
  invoiceJoinedRow: Record<string, unknown>;
  itemsRows: unknown[];
  paymentsRows: unknown[];
  settingsRows: unknown[];
}) {
  let callIndex = 0;

  return {
    select() {
      callIndex += 1;
      const idx = callIndex;
      return {
        from(table: unknown) {
          if (table === invoices) {
            return {
              leftJoin() {
                return this;
              },
              where(condition: unknown) {
                return {
                  limit() {
                    const params = new PgDialect().sqlToQuery(condition as any).params;
                    const matchesWs = params.includes(options.workspaceAId);
                    const matchesInvoice = params.includes(options.invoiceAId);
                    if (matchesWs && matchesInvoice) {
                      return Promise.resolve([options.invoiceJoinedRow]);
                    }
                    return Promise.resolve([]);
                  },
                };
              },
            };
          }

          if (idx === 2) return createThenableSelectResult(options.itemsRows);
          if (idx === 3) return createThenableSelectResult(options.paymentsRows);
          if (idx === 4) return createThenableSelectResult(options.settingsRows);
          return createThenableSelectResult([]);
        },
      };
    },
  } as any;
}

test("1. BUILD INVOICE PDF — Generates valid %PDF- binary with multi-page pagination & currency formatting", async () => {
  // Single-page invoice formatting verification
  assert.equal(formatPdfCurrency(1234567, "USD"), "$12,345.67");
  assert.equal(formatPdfCurrency(50000, "EUR"), "€500.00");

  // Long line-item list (45 items) to trigger automatic A4 multi-page pagination
  const longItems = Array.from({ length: 45 }, (_, idx) => ({
    description: `Deliverable Milestone #${idx + 1} — Cloud infrastructure audit, security hardening, and API gateway optimization`,
    quantity: 2,
    unitPriceCents: 12500,
    amountCents: 25000,
  }));

  const pdfBytes = await buildInvoicePdfBytes({
    invoice: {
      id: "inv-001",
      invoiceNumber: "INV-2026-042",
      status: "sent",
      currency: "USD",
      subtotalCents: 1125000,
      taxCents: 98438,
      discountCents: 50000,
      totalCents: 1173438,
      amountPaidCents: 500000,
      issueDate: "2026-12-01T00:00:00Z",
      dueDate: "2026-12-15T00:00:00Z",
      notes: "Thank you for partnering with Silex Studio. Wire instructions attached.",
      terms: "Net 14 days via ACH or Stripe.",
    },
    workspace: {
      name: "Silex Creative Studio",
      contactEmail: "billing@silexstudio.io",
      address: "500 Market St, San Francisco, CA",
      taxId: "US-99-1234567",
    },
    client: {
      companyName: "Northstar Aerospace Inc.",
      contactName: "Elena Vance",
      contactEmail: "elena@northstar.aero",
      contactPhone: "+1 (415) 555-0144",
      website: "https://northstar.aero",
      billingAddress: {
        street: "800 Orbital Way",
        city: "Seattle",
        state: "WA",
        postalCode: "98101",
        country: "USA",
      },
    },
    items: longItems,
    payments: [
      {
        amountCents: 500000,
        currency: "USD",
        paymentMethod: "wire",
        paidAt: "2026-12-03T12:00:00Z",
        transactionReference: "WIRE-8821",
      },
    ],
  });

  assert.ok(pdfBytes instanceof Uint8Array);
  assert.ok(pdfBytes.byteLength > 1000, "Generated PDF should be non-trivial size");

  // Verify %PDF- header signature
  const header = new TextDecoder().decode(pdfBytes.slice(0, 5));
  assert.equal(header, "%PDF-");

  // Parse back with pdf-lib and assert multi-page pagination occurred cleanly
  const parsedDoc = await PDFDocument.load(pdfBytes);
  assert.ok(
    parsedDoc.getPageCount() >= 2,
    `Expected >= 2 pages for 45 line items, got ${parsedDoc.getPageCount()}`,
  );
  assert.equal(parsedDoc.getTitle(), "Invoice INV-2026-042");
});

test("2. EXPORT INVOICE PDF FN — Enforces workspace isolation, uploads to silex-exports, and returns signed URL", async () => {
  const wsA = "ws-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const wsB = "ws-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const invoiceAId = "inv-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

  const mockJoinedRow = {
    invoice: {
      id: invoiceAId,
      workspaceId: wsA,
      clientId: "cli-a",
      invoiceNumber: "INV-9001",
      status: "sent",
      currency: "USD",
      subtotalCents: 200000,
      taxCents: 17500,
      discountCents: 0,
      totalCents: 217500,
      amountPaidCents: 0,
      issueDate: new Date("2026-12-01T00:00:00Z"),
      dueDate: new Date("2026-12-20T00:00:00Z"),
      notes: "Quarterly retainer",
      terms: "Net-15",
    },
    client: {
      id: "cli-a",
      companyName: "Horizon Systems",
      website: "https://horizonsys.example.com",
      billingAddress: { city: "Austin", state: "TX", country: "USA" },
    },
    contact: {
      firstName: "Marcus",
      lastName: "Chen",
      email: "marcus@horizonsys.example.com",
      phone: "+1-512-555-0188",
    },
    workspace: {
      id: wsA,
      name: "Zenith Digital Agency",
    },
    owner: {
      email: "founder@zenithdigital.co",
    },
  };

  const mockItems = [
    {
      id: "item-1",
      description: "Cloud Architecture Retainer",
      quantity: "1",
      unitPriceCents: 200000,
      amountCents: 200000,
      position: 0,
    },
  ];

  // Verify tenant ownership helper accepts the canonical exports path format
  assert.equal(
    verifyStoragePathTenantOwnership(`workspaces/${wsA}/invoices/INV-9001-123.pdf`, wsA),
    true,
  );
  assert.equal(
    verifyStoragePathTenantOwnership(`workspaces/${wsA}/invoices/INV-9001-123.pdf`, wsB),
    false,
  );

  let uploadedBucket: string | undefined;
  let uploadedPath: string | undefined;
  let uploadedContentType: string | undefined;
  let uploadedSize = 0;
  let signedDownloadBucket: string | undefined;

  const mockStorageAdapter = {
    async uploadObject(params: {
      workspaceId: string;
      storagePath: string;
      data: Uint8Array;
      contentType: string;
      bucket?: string;
    }) {
      uploadedBucket = params.bucket;
      uploadedPath = params.storagePath;
      uploadedContentType = params.contentType;
      uploadedSize = params.data.byteLength;
      return {
        success: true,
        storagePath: params.storagePath,
        bucket: params.bucket || SILEX_STORAGE_BUCKETS.EXPORTS,
      };
    },
    async getSignedDownloadUrl(params: {
      workspaceId: string;
      storagePath: string;
      bucket?: string;
    }) {
      signedDownloadBucket = params.bucket;
      return {
        success: true,
        mode: "supabase" as const,
        storagePath: params.storagePath,
        downloadUrl: `https://storage.supabase.co/object/sign/${params.bucket}/${params.storagePath}?token=signed-abc`,
        expiresAt: "2026-12-14T15:00:00.000Z",
        isAvailable: true,
      };
    },
  };

  // A. Authorized workspace A export succeeds
  const dbA = createMockInvoiceExportDb({
    workspaceAId: wsA,
    invoiceAId,
    invoiceJoinedRow: mockJoinedRow,
    itemsRows: mockItems,
    paymentsRows: [],
    settingsRows: [{ taxId: "TAX-77", defaultCurrency: "USD" }],
  });

  const result = await exportInvoicePdfCore(
    { invoiceId: invoiceAId },
    {
      getServerAuthContext: async () => ({ userId: "usr-a" } as any),
      requireWorkspaceAccess: async () =>
        ({ workspaceId: wsA, userId: "usr-a", workspace: { name: "Zenith Digital Agency" } } as any),
      getDb: () => dbA,
      createStorageProvider: () => mockStorageAdapter,
    },
  );

  assert.equal(uploadedBucket, "silex-exports");
  assert.equal(signedDownloadBucket, "silex-exports");
  assert.equal(uploadedContentType, "application/pdf");
  assert.ok(uploadedPath?.startsWith(`workspaces/${wsA}/invoices/INV-9001-`));
  assert.ok(uploadedPath?.endsWith(".pdf"));
  assert.equal(result.fileName, "INV-9001.pdf");
  assert.equal(result.sizeBytes, uploadedSize);
  assert.ok(result.downloadUrl.includes("/silex-exports/"));

  // B. Cross-workspace B access fails cleanly with NOT_FOUND
  const dbB = createMockInvoiceExportDb({
    workspaceAId: wsA,
    invoiceAId,
    invoiceJoinedRow: mockJoinedRow,
    itemsRows: mockItems,
    paymentsRows: [],
    settingsRows: [],
  });

  await assert.rejects(
    async () => {
      await exportInvoicePdfCore(
        { invoiceId: invoiceAId },
        {
          getServerAuthContext: async () => ({ userId: "usr-b" } as any),
          requireWorkspaceAccess: async () =>
            ({ workspaceId: wsB, userId: "usr-b" } as any),
          getDb: () => dbB,
          createStorageProvider: () => mockStorageAdapter,
        },
      );
    },
    (err: Error) => {
      assert.match(err.message, /NOT_FOUND/i);
      return true;
    },
  );
});
