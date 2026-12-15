import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PgDialect } from "drizzle-orm/pg-core";
import { clients } from "../src/db/schema/crm";
import { documents } from "../src/db/schema/documents";
import { invoices } from "../src/db/schema/finance";
import { projects } from "../src/db/schema/projects";
import {
  COMMAND_SEARCH_CATEGORY_LIMIT,
  escapeIlikePattern,
  normalizeSearchQuery,
  searchWorkspaceEntitiesCore,
} from "../src/lib/server-functions/command-search.server";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");
const srcDir = path.resolve(rootDir, "src");

interface SeedData {
  clients: Array<{
    id: string;
    workspaceId: string;
    companyName: string;
    website: string | null;
    status: string;
    deletedAt: Date | null;
    updatedAt: Date;
    contacts: Array<{
      firstName: string;
      lastName: string;
      email: string;
      isPrimary: boolean;
      deletedAt: Date | null;
    }>;
  }>;
  projects: Array<{
    id: string;
    workspaceId: string;
    clientId: string | null;
    name: string;
    code: string | null;
    description: string | null;
    status: string;
    deletedAt: Date | null;
    updatedAt: Date;
  }>;
  invoices: Array<{
    id: string;
    workspaceId: string;
    invoiceNumber: string;
    status: string;
    totalCents: number;
    currency: string;
    notes: string | null;
    deletedAt: Date | null;
    updatedAt: Date;
  }>;
  documents: Array<{
    id: string;
    workspaceId: string;
    title: string;
    isTemplate: boolean;
    deletedAt: Date | null;
    updatedAt: Date;
  }>;
}

/**
 * Simulates Drizzle ORM query execution while enforcing SQL-level `workspace_id`,
 * `deleted_at IS NULL`, and `ILIKE` filters extracted via `PgDialect`.
 */
function createCommandSearchMockDb(seed: SeedData) {
  const dialect = new PgDialect();

  return {
    select() {
      return {
        from(table: unknown) {
          let activeCondition: unknown = null;
          let maxRows = 50;

          const builder = {
            leftJoin() {
              return builder;
            },
            where(condition: unknown) {
              activeCondition = condition;
              return builder;
            },
            orderBy() {
              return builder;
            },
            limit(n: number) {
              maxRows = n;
              return Promise.resolve(execute());
            },
          };

          function execute() {
            const compiled = activeCondition
              ? dialect.sqlToQuery(activeCondition as any)
              : { sql: "", params: [] as unknown[] };
            const params = compiled.params;
            const sqlText = compiled.sql.toLowerCase();

            // First parameter is always `workspaceId` in our `and(eq(table.workspaceId, wsId), isNull(table.deletedAt), ...)`
            const targetWorkspaceId = String(params[0] ?? "");
            // Check whether deleted_at IS NULL was enforced in SQL
            const enforcesDeletedNull = sqlText.includes("deleted_at") && sqlText.includes("is null");
            // Any `%term%` parameter corresponds to `ilike` filter
            const ilikeParam = params.find(
              (p): p is string => typeof p === "string" && p.startsWith("%") && p.endsWith("%"),
            );
            const term = ilikeParam
              ? ilikeParam.slice(1, -1).replace(/\\([%_\\])/g, "$1").toLowerCase()
              : null;

            const matches = (val: string | null | undefined) =>
              term === null ? true : Boolean(val && val.toLowerCase().includes(term));

            if (table === clients) {
              const rows: Array<{
                id: string;
                companyName: string;
                status: string;
                contactFirstName: string | null;
                contactLastName: string | null;
                contactIsPrimary: boolean | null;
              }> = [];

              const filteredClients = seed.clients
                .filter(
                  (c) =>
                    c.workspaceId === targetWorkspaceId &&
                    (!enforcesDeletedNull || c.deletedAt === null),
                )
                .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());

              for (const client of filteredClients) {
                const activeContacts = client.contacts.filter((ct) => ct.deletedAt === null);
                const contactList =
                  activeContacts.length > 0
                    ? activeContacts
                    : [{ firstName: "", lastName: "", email: "", isPrimary: false, deletedAt: null }];

                for (const ct of contactList) {
                  const isMatch =
                    term === null ||
                    matches(client.companyName) ||
                    matches(client.website) ||
                    matches(ct.firstName) ||
                    matches(ct.lastName) ||
                    matches(ct.email);

                  if (isMatch) {
                    rows.push({
                      id: client.id,
                      companyName: client.companyName,
                      status: client.status,
                      contactFirstName: ct.firstName || null,
                      contactLastName: ct.lastName || null,
                      contactIsPrimary: ct.firstName ? ct.isPrimary : null,
                    });
                  }
                }
              }

              return rows.slice(0, maxRows);
            }

            if (table === projects) {
              return seed.projects
                .filter(
                  (p) =>
                    p.workspaceId === targetWorkspaceId &&
                    (!enforcesDeletedNull || p.deletedAt === null) &&
                    (term === null ||
                      matches(p.name) ||
                      matches(p.code) ||
                      matches(p.description)),
                )
                .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())
                .slice(0, maxRows)
                .map((p) => ({
                  id: p.id,
                  name: p.name,
                  status: p.status,
                  clientId: p.clientId,
                }));
            }

            if (table === invoices) {
              return seed.invoices
                .filter(
                  (inv) =>
                    inv.workspaceId === targetWorkspaceId &&
                    (!enforcesDeletedNull || inv.deletedAt === null) &&
                    (term === null ||
                      matches(inv.invoiceNumber) ||
                      matches(inv.notes) ||
                      matches(inv.status)),
                )
                .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())
                .slice(0, maxRows)
                .map((inv) => ({
                  id: inv.id,
                  invoiceNumber: inv.invoiceNumber,
                  status: inv.status,
                  totalCents: inv.totalCents,
                  currency: inv.currency,
                }));
            }

            if (table === documents) {
              return seed.documents
                .filter(
                  (doc) =>
                    doc.workspaceId === targetWorkspaceId &&
                    (!enforcesDeletedNull || doc.deletedAt === null) &&
                    (term === null || matches(doc.title)),
                )
                .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())
                .slice(0, maxRows)
                .map((doc) => ({
                  id: doc.id,
                  title: doc.title,
                  isTemplate: doc.isTemplate,
                }));
            }

            return [];
          }

          return builder;
        },
      };
    },
  } as any;
}

const WORKSPACE_A = "01900000-0000-7000-8000-00000000000a";
const WORKSPACE_B = "01900000-0000-7000-8000-00000000000b";

const seedData: SeedData = {
  clients: [
    {
      id: "client-a1",
      workspaceId: WORKSPACE_A,
      companyName: "Apex Studio",
      website: "https://apex.studio",
      status: "active",
      deletedAt: null,
      updatedAt: new Date("2026-12-10T10:00:00Z"),
      contacts: [
        {
          firstName: "Maya",
          lastName: "Ito",
          email: "maya@apex.studio",
          isPrimary: true,
          deletedAt: null,
        },
      ],
    },
    {
      id: "client-a-deleted",
      workspaceId: WORKSPACE_A,
      companyName: "Apex Deleted Corp",
      website: null,
      status: "inactive",
      deletedAt: new Date("2026-12-01T10:00:00Z"),
      updatedAt: new Date("2026-12-11T10:00:00Z"),
      contacts: [],
    },
    {
      id: "client-b1",
      workspaceId: WORKSPACE_B,
      companyName: "Apex Secret Competitor",
      website: "https://secret.example",
      status: "active",
      deletedAt: null,
      updatedAt: new Date("2026-12-12T10:00:00Z"),
      contacts: [
        {
          firstName: "Eve",
          lastName: "Mallory",
          email: "eve@secret.example",
          isPrimary: true,
          deletedAt: null,
        },
      ],
    },
  ],
  projects: [
    {
      id: "proj-a1",
      workspaceId: WORKSPACE_A,
      clientId: "client-a1",
      name: "Apex Brand Redesign",
      code: "APX-01",
      description: "Identity refresh",
      status: "in_progress",
      deletedAt: null,
      updatedAt: new Date("2026-12-10T12:00:00Z"),
    },
    {
      id: "proj-a2",
      workspaceId: WORKSPACE_A,
      clientId: null,
      name: "Internal Ops Portal",
      code: "OPS-01",
      description: "Backoffice tooling",
      status: "planning",
      deletedAt: null,
      updatedAt: new Date("2026-12-09T12:00:00Z"),
    },
    {
      id: "proj-b1",
      workspaceId: WORKSPACE_B,
      clientId: "client-b1",
      name: "Apex Workspace B Project",
      code: "APX-B",
      description: "Cross-tenant leak test",
      status: "active",
      deletedAt: null,
      updatedAt: new Date("2026-12-13T12:00:00Z"),
    },
  ],
  invoices: [
    {
      id: "inv-a1",
      workspaceId: WORKSPACE_A,
      invoiceNumber: "INV-2026-APX1",
      status: "paid",
      totalCents: 450000,
      currency: "USD",
      notes: "Apex phase 1 milestone",
      deletedAt: null,
      updatedAt: new Date("2026-12-10T14:00:00Z"),
    },
    {
      id: "inv-b1",
      workspaceId: WORKSPACE_B,
      invoiceNumber: "INV-2026-APX9",
      status: "sent",
      totalCents: 999900,
      currency: "USD",
      notes: "Apex Workspace B invoice",
      deletedAt: null,
      updatedAt: new Date("2026-12-14T14:00:00Z"),
    },
  ],
  documents: [
    {
      id: "doc-a1",
      workspaceId: WORKSPACE_A,
      title: "Apex Scope of Work",
      isTemplate: false,
      deletedAt: null,
      updatedAt: new Date("2026-12-10T16:00:00Z"),
    },
    {
      id: "doc-a2",
      workspaceId: WORKSPACE_A,
      title: "Standard Retainer Template",
      isTemplate: true,
      deletedAt: null,
      updatedAt: new Date("2026-12-08T16:00:00Z"),
    },
    {
      id: "doc-b1",
      workspaceId: WORKSPACE_B,
      title: "Apex Workspace B Contract",
      isTemplate: false,
      deletedAt: null,
      updatedAt: new Date("2026-12-14T16:00:00Z"),
    },
  ],
};

test("1. TENANT ISOLATION — Entities from workspace B and soft-deleted records never appear in workspace A results", async () => {
  const db = createCommandSearchMockDb(seedData);

  const resA = await searchWorkspaceEntitiesCore({
    database: db,
    workspaceId: WORKSPACE_A,
    query: "Apex",
  });

  assert.equal(resA.isFiltered, true);
  assert.equal(resA.clients.length, 1);
  assert.equal(resA.clients[0].id, "client-a1");
  assert.equal(resA.clients[0].contactName, "Maya Ito");
  assert.equal(resA.clients[0].route, "/app/clients/client-a1");

  assert.equal(resA.projects.length, 1);
  assert.equal(resA.projects[0].id, "proj-a1");
  assert.equal(resA.projects[0].route, "/app/clients/client-a1");

  assert.equal(resA.invoices.length, 1);
  assert.equal(resA.invoices[0].id, "inv-a1");
  assert.equal(resA.invoices[0].route, "/app/invoices/inv-a1");

  assert.equal(resA.documents.length, 1);
  assert.equal(resA.documents[0].id, "doc-a1");
  assert.equal(resA.documents[0].type, "document");
  assert.equal(resA.documents[0].route, "/app/documents/doc-a1");

  // Confirm zero Workspace B IDs leaked
  const allReturnedIds = [
    ...resA.clients.map((c) => c.id),
    ...resA.projects.map((p) => p.id),
    ...resA.invoices.map((i) => i.id),
    ...resA.documents.map((d) => d.id),
  ];
  for (const forbiddenId of ["client-a-deleted", "client-b1", "proj-b1", "inv-b1", "doc-b1"]) {
    assert.equal(allReturnedIds.includes(forbiddenId), false, `Must not return ${forbiddenId}`);
  }
});

test("2. QUERY FILTERING & EMPTY FALLBACK — Returns recent items when < 2 chars and filters case-insensitively when >= 2 chars", async () => {
  const db = createCommandSearchMockDb(seedData);

  // Empty query -> recent items fallback across all 4 categories
  const emptyRes = await searchWorkspaceEntitiesCore({
    database: db,
    workspaceId: WORKSPACE_A,
    query: "   ",
  });
  assert.equal(emptyRes.isFiltered, false);
  assert.equal(emptyRes.query, "");
  assert.equal(emptyRes.clients.length, 1);
  assert.equal(emptyRes.projects.length, 2);
  assert.equal(emptyRes.invoices.length, 1);
  assert.equal(emptyRes.documents.length, 2);

  // Unlinked project routes to /app/projects
  const unlinkedProject = emptyRes.projects.find((p) => p.id === "proj-a2");
  assert.ok(unlinkedProject);
  assert.equal(unlinkedProject.route, "/app/projects");

  // Template document sets type === "template"
  const templateDoc = emptyRes.documents.find((d) => d.id === "doc-a2");
  assert.ok(templateDoc);
  assert.equal(templateDoc.type, "template");

  // 1-char query -> still recent items fallback
  const shortRes = await searchWorkspaceEntitiesCore({
    database: db,
    workspaceId: WORKSPACE_A,
    query: "a",
  });
  assert.equal(shortRes.isFiltered, false);
  assert.equal(shortRes.projects.length, 2);

  // >= 2 chars lowercase query -> case-insensitive filtering
  const filteredRes = await searchWorkspaceEntitiesCore({
    database: db,
    workspaceId: WORKSPACE_A,
    query: "retainer",
  });
  assert.equal(filteredRes.isFiltered, true);
  assert.equal(filteredRes.clients.length, 0);
  assert.equal(filteredRes.projects.length, 0);
  assert.equal(filteredRes.invoices.length, 0);
  assert.equal(filteredRes.documents.length, 1);
  assert.equal(filteredRes.documents[0].id, "doc-a2");
});

test("3. SANITIZATION & ARCHITECTURAL INVARIANTS — Normalizes queries, enforces limits, and mounts CommandPalette in /app", () => {
  assert.equal(normalizeSearchQuery("  hello\u0000world \n "), "hello world");
  assert.equal(escapeIlikePattern("100%_test\\x"), "100\\%\\_test\\\\x");
  assert.equal(COMMAND_SEARCH_CATEGORY_LIMIT, 5);

  const serverFnStubSrc = fs.readFileSync(
    path.join(srcDir, "lib/server-functions/command-search.ts"),
    "utf-8",
  );
  assert.equal(
    /@tanstack\/react-start\/server|@\/lib\/supabase\/server|@\/db|drizzle-orm/.test(
      serverFnStubSrc,
    ),
    false,
    "command-search.ts client stub must have zero top-level server-only imports",
  );

  const serverFnSrc = fs.readFileSync(
    path.join(srcDir, "lib/server-functions/command-search.server.ts"),
    "utf-8",
  );
  assert.ok(serverFnSrc.includes("getServerAuthContext()"));
  assert.ok(serverFnSrc.includes("requireWorkspaceAccess("));
  assert.ok(serverFnSrc.includes("getDb()"));
  assert.ok(serverFnSrc.includes("Promise.all("));
  assert.equal(
    /node:fs|from\s+["']fs["']/.test(serverFnSrc),
    false,
    "command-search.server.ts must never import fs or node:fs",
  );

  const appRouteSrc = fs.readFileSync(path.join(srcDir, "routes/app.tsx"), "utf-8");
  assert.ok(appRouteSrc.includes("CommandPalette"));

  const appShellSrc = fs.readFileSync(
    path.join(srcDir, "components/silex/app-shell.tsx"),
    "utf-8",
  );
  assert.ok(appShellSrc.includes("Search or jump"));
  assert.ok(appShellSrc.includes("Ctrl+K"));

  const paletteSrc = fs.readFileSync(
    path.join(srcDir, "components/silex/command-palette.tsx"),
    "utf-8",
  );
  assert.ok(paletteSrc.includes("360° Hub"));
  assert.ok(paletteSrc.includes("searchWorkspaceEntitiesFn"));
  assert.ok(paletteSrc.includes("ArrowDown") && paletteSrc.includes("ArrowUp"));
});
