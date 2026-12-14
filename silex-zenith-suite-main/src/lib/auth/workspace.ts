import {
  getServerAuthContext,
  AuthContextError,
  type ServerAuthContext,
  type CookieAdapter,
} from "@/lib/supabase/server-context";
import { getDb, formatSafeDatabaseError } from "@/db";
import { getRequestContext, type SilexRequestContext } from "@/lib/request-context";
import { workspaces, workspaceMembers, workspaceInvitations } from "@/db/schema";
import { eq, and, isNull, gt, sql } from "drizzle-orm";
import type { InferSelectModel } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type * as schema from "@/db/schema";

export type Workspace = InferSelectModel<typeof workspaces>;
export type WorkspaceMember = InferSelectModel<typeof workspaceMembers>;

export interface AuthorizedWorkspaceContext extends ServerAuthContext {
  workspace: Workspace;
  workspaceId: string;
  memberRole: string;
}

export type WorkspaceAccessErrorCode =
  | "UNAUTHORIZED_WORKSPACE"
  | "NO_WORKSPACE_FOUND"
  | "DATABASE_ERROR";

export class WorkspaceAccessError extends Error {
  constructor(
    public code: WorkspaceAccessErrorCode,
    message: string,
    public originalError?: unknown,
  ) {
    super(message);
    this.name = "WorkspaceAccessError";
  }
}

export interface RequireWorkspaceAccessOptions {
  workspaceId?: string;
  cookieAdapter?: CookieAdapter;
  requiredRole?: "owner" | "admin" | "member" | "viewer";
}

export interface WorkspaceAccessDependencies {
  getServerAuthContext?: typeof getServerAuthContext;
  getDb?: typeof getDb;
}

const ROLE_LEVEL: Record<string, number> = {
  viewer: 0,
  member: 1,
  admin: 2,
  owner: 3,
};

function assertRequiredRole(memberRole: string, requiredRole?: string): void {
  if (!requiredRole) return;
  const userRoleLevel = ROLE_LEVEL[memberRole] ?? 0;
  const requiredRoleLevel = ROLE_LEVEL[requiredRole] ?? 1;

  if (userRoleLevel < requiredRoleLevel) {
    throw new WorkspaceAccessError(
      "UNAUTHORIZED_WORKSPACE",
      `Permission denied. Required role level '${requiredRole}', but user possesses '${memberRole}'.`,
    );
  }
}

/**
 * Automatically accepts any pending, non-expired workspace invitations matching
 * the authenticated user's email address before resolving workspace access.
 */
async function autoAcceptMatchingEmailInvitations(
  database: PostgresJsDatabase<typeof schema>,
  userId: string,
  email: string | undefined,
): Promise<void> {
  const normalizedEmail = email?.trim().toLowerCase();
  if (!normalizedEmail) return;

  const now = new Date();
  const pendingInvites = await database
    .select()
    .from(workspaceInvitations)
    .where(
      and(
        sql`lower(${workspaceInvitations.email}) = ${normalizedEmail}`,
        eq(workspaceInvitations.status, "pending"),
        gt(workspaceInvitations.expiresAt, now),
      ),
    );

  if (pendingInvites.length === 0) return;

  await database.transaction(async (tx) => {
    for (const invite of pendingInvites) {
      await tx
        .insert(workspaceMembers)
        .values({
          workspaceId: invite.workspaceId,
          userId,
          role: invite.role,
          status: "active",
          joinedAt: now,
        })
        .onConflictDoUpdate({
          target: [workspaceMembers.workspaceId, workspaceMembers.userId],
          set: {
            role: invite.role,
            status: "active",
            updatedAt: now,
          },
        });

      await tx
        .update(workspaceInvitations)
        .set({ status: "accepted" })
        .where(eq(workspaceInvitations.id, invite.id));
    }
  });
}

function isUniqueSlugViolation(err: unknown): boolean {
  let current: unknown = err;
  for (let i = 0; i < 6 && current && typeof current === "object"; i++) {
    const rec = current as Record<string, unknown>;
    const code = typeof rec.code === "string" ? rec.code.trim() : "";
    const constraint =
      typeof rec.constraint_name === "string"
        ? rec.constraint_name
        : typeof rec.constraint === "string"
          ? rec.constraint
          : "";
    const message = typeof rec.message === "string" ? rec.message : "";

    if (code === "23505") {
      if (
        !constraint ||
        constraint === "idx_workspaces_slug_active" ||
        message.includes("idx_workspaces_slug_active") ||
        message.includes("slug")
      ) {
        return true;
      }
    }
    if (message.includes("23505") && message.includes("idx_workspaces_slug_active")) {
      return true;
    }

    current = rec.cause;
  }
  return false;
}

function cacheResolvedWorkspace(
  reqCtx: SilexRequestContext | undefined,
  workspace: Workspace,
  member: WorkspaceMember,
): void {
  if (!reqCtx) return;

  const current = Array.isArray(reqCtx.prefetchedWorkspaces)
    ? [...reqCtx.prefetchedWorkspaces]
    : [];
  const existingIdx = current.findIndex(
    (entry) => (entry.workspace as Workspace | undefined)?.id === workspace.id,
  );

  if (existingIdx >= 0) {
    current[existingIdx] = { workspace, member };
  } else {
    current.push({ workspace, member });
  }

  reqCtx.prefetchedWorkspaces = current;
}

async function linkOwnerMembership(
  database: PostgresJsDatabase<typeof schema>,
  workspaceId: string,
  userId: string,
): Promise<WorkspaceMember> {
  const now = new Date();
  const [member] = await database
    .insert(workspaceMembers)
    .values({
      workspaceId,
      userId,
      role: "owner",
      status: "active",
      joinedAt: now,
    })
    .onConflictDoUpdate({
      target: [workspaceMembers.workspaceId, workspaceMembers.userId],
      set: {
        role: "owner",
        status: "active",
        updatedAt: now,
      },
    })
    .returning();

  if (!member) {
    throw new WorkspaceAccessError(
      "DATABASE_ERROR",
      "Failed to establish active owner membership for default workspace.",
    );
  }

  return member;
}

type ExistingSlugLookupResult =
  | { status: "not_found" }
  | { status: "owned_by_other" }
  | { status: "claimed"; workspace: Workspace; member: WorkspaceMember };

async function resolveExistingWorkspaceBySlug(
  database: PostgresJsDatabase<typeof schema>,
  slug: string,
  userId: string,
): Promise<ExistingSlugLookupResult> {
  const existingBySlug = await database
    .select()
    .from(workspaces)
    .where(and(eq(workspaces.slug, slug), isNull(workspaces.deletedAt)))
    .limit(1);

  if (existingBySlug.length === 0) {
    return { status: "not_found" };
  }

  const existingWorkspace = existingBySlug[0];
  const activeMembers = await database
    .select()
    .from(workspaceMembers)
    .where(
      and(
        eq(workspaceMembers.workspaceId, existingWorkspace.id),
        eq(workspaceMembers.status, "active"),
      ),
    );

  const hasActiveMembers = activeMembers.length > 0;
  const hasActiveOwner = activeMembers.some((m) => m.role === "owner");
  const canClaimExisting =
    existingWorkspace.ownerId === userId ||
    !hasActiveMembers ||
    (!existingWorkspace.ownerId && !hasActiveOwner);

  if (!canClaimExisting) {
    return { status: "owned_by_other" };
  }

  const member = await linkOwnerMembership(database, existingWorkspace.id, userId);
  return { status: "claimed", workspace: existingWorkspace, member };
}

async function provisionDefaultWorkspace(
  database: PostgresJsDatabase<typeof schema>,
  authContext: ServerAuthContext,
): Promise<{ workspace: Workspace; member: WorkspaceMember }> {
  const { userId, appUser } = authContext;
  const rawName = appUser.fullName || "My";
  const workspaceName = rawName.toLowerCase().endsWith("s")
    ? `${rawName}' Workspace`
    : `${rawName}'s Workspace`;

  const baseSlugRaw =
    rawName
      .toLowerCase()
      .replace(/[^a-z0-9]/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "") || "workspace";
  const baseSlug = baseSlugRaw.slice(0, 80).replace(/-$/, "") || "workspace";
  const deterministicSlug = `${baseSlug}-${userId.slice(0, 8)}`;

  // Pre-check deterministic slug for idempotent recovery without triggering 23505
  const preCheck = await resolveExistingWorkspaceBySlug(database, deterministicSlug, userId);
  if (preCheck.status === "claimed") {
    return { workspace: preCheck.workspace, member: preCheck.member };
  }

  const candidateSlugs =
    preCheck.status === "owned_by_other"
      ? [
          `${baseSlug}-${crypto.randomUUID().slice(0, 6)}`,
          `${baseSlug}-${crypto.randomUUID().slice(0, 6)}`,
          `${baseSlug}-${crypto.randomUUID().slice(0, 6)}`,
        ]
      : [
          deterministicSlug,
          `${baseSlug}-${crypto.randomUUID().slice(0, 6)}`,
          `${baseSlug}-${crypto.randomUUID().slice(0, 6)}`,
          `${baseSlug}-${crypto.randomUUID().slice(0, 6)}`,
        ];

  let lastConflictError: unknown;

  for (const slug of candidateSlugs) {
    try {
      const [newWorkspace] = await database
        .insert(workspaces)
        .values({
          name: workspaceName,
          slug,
          ownerId: userId,
          planTier: "free",
          isActive: true,
        })
        .returning();

      const newMember = await linkOwnerMembership(database, newWorkspace.id, userId);
      return { workspace: newWorkspace, member: newMember };
    } catch (err) {
      if (!isUniqueSlugViolation(err)) {
        throw err;
      }
      lastConflictError = err;

      // Race-condition recovery: another concurrent request or unlinked row owns this slug
      const resolved = await resolveExistingWorkspaceBySlug(database, slug, userId);
      if (resolved.status === "claimed") {
        return { workspace: resolved.workspace, member: resolved.member };
      }
    }
  }

  throw lastConflictError;
}

/**
 * Server-Side Workspace Authorization Guard.
 *
 * CRITICAL SECURITY & TENANT ISOLATION RULES:
 * 1. Derives authenticated user identity exclusively from getServerAuthContext().
 * 2. If workspaceId parameter is provided, explicitly verifies active membership in workspace_members.
 * 3. NEVER trusts workspaceId from client request headers, bodies, or URLs without DB verification.
 * 4. Returns authorized workspace context containing { authUser, userId, appUser, workspace, workspaceId, memberRole }.
 */
export async function requireWorkspaceAccess(
  options: RequireWorkspaceAccessOptions = {},
  deps: WorkspaceAccessDependencies = {},
): Promise<AuthorizedWorkspaceContext> {
  // Browser execution guard
  if (typeof window !== "undefined") {
    throw new WorkspaceAccessError(
      "UNAUTHORIZED_WORKSPACE",
      "[SILEX Security Guard] requireWorkspaceAccess was invoked in client browser context. Authorization must execute on the server.",
    );
  }

  const resolveAuthContext = deps.getServerAuthContext ?? getServerAuthContext;
  const resolveDb = deps.getDb ?? getDb;

  // 1. Authenticate user via Server Auth Context
  const authContext = await resolveAuthContext(options.cookieAdapter);
  const { userId, authUser, appUser } = authContext;

  const database = resolveDb();
  if (!database) {
    throw new WorkspaceAccessError(
      "DATABASE_ERROR",
      "Database client is unconfigured or uninitialized on the server. DATABASE_URL is empty or unset in the worker/server environment.",
    );
  }

  const reqCtx = !options.cookieAdapter ? getRequestContext() : undefined;
  const prefetched = reqCtx?.prefetchedWorkspaces as
    | Array<{ workspace: Workspace; member: WorkspaceMember }>
    | undefined;

  if (prefetched) {
    if (options.workspaceId) {
      const matched = prefetched.find((entry) => entry.workspace.id === options.workspaceId);
      if (matched) {
        assertRequiredRole(matched.member.role, options.requiredRole);
        return {
          ...authContext,
          workspace: matched.workspace,
          workspaceId: matched.workspace.id,
          memberRole: matched.member.role,
        };
      }
    } else if (prefetched.length > 0) {
      const primary = prefetched[0];
      assertRequiredRole(primary.member.role, options.requiredRole);
      return {
        ...authContext,
        workspace: primary.workspace,
        workspaceId: primary.workspace.id,
        memberRole: primary.member.role,
      };
    }
  }

  try {
    // Auto-accept pending workspace invitations only when needed (and at most once per request)
    if (!reqCtx || !reqCtx.checkedPendingInvites) {
      if (reqCtx) reqCtx.checkedPendingInvites = true;
      await autoAcceptMatchingEmailInvitations(
        database,
        userId,
        authUser.email || appUser.email,
      );
    }

    // 2. If explicit workspaceId was passed, verify active membership
    if (options.workspaceId) {
      const memberships = await database
        .select({
          workspace: workspaces,
          member: workspaceMembers,
        })
        .from(workspaceMembers)
        .innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
        .where(
          and(
            eq(workspaceMembers.userId, userId),
            eq(workspaceMembers.workspaceId, options.workspaceId),
            eq(workspaceMembers.status, "active"),
            isNull(workspaces.deletedAt),
          ),
        )
        .limit(1);

      if (memberships.length === 0) {
        throw new WorkspaceAccessError(
          "UNAUTHORIZED_WORKSPACE",
          `Access denied. Authenticated user does not possess active membership in workspace '${options.workspaceId}'.`,
        );
      }

      const { workspace, member } = memberships[0];
      cacheResolvedWorkspace(reqCtx, workspace, member);
      assertRequiredRole(member.role, options.requiredRole);

      return {
        ...authContext,
        workspace,
        workspaceId: workspace.id,
        memberRole: member.role,
      };
    }

    // 3. If no workspaceId was passed, resolve user's primary/first active workspace
    const userWorkspaces = await database
      .select({
        workspace: workspaces,
        member: workspaceMembers,
      })
      .from(workspaceMembers)
      .innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
      .where(
        and(
          eq(workspaceMembers.userId, userId),
          eq(workspaceMembers.status, "active"),
          isNull(workspaces.deletedAt),
        ),
      )
      .limit(1);

    if (userWorkspaces.length > 0) {
      const { workspace, member } = userWorkspaces[0];
      cacheResolvedWorkspace(reqCtx, workspace, member);
      assertRequiredRole(member.role, options.requiredRole);

      return {
        ...authContext,
        workspace,
        workspaceId: workspace.id,
        memberRole: member.role,
      };
    }

    // 4. Fallback Auto-Provisioning: If user has no workspace yet, idempotently create or link a default workspace
    const { workspace: defaultWorkspace, member: defaultMember } =
      await provisionDefaultWorkspace(database, authContext);

    cacheResolvedWorkspace(reqCtx, defaultWorkspace, defaultMember);
    assertRequiredRole(defaultMember.role, options.requiredRole);

    return {
      ...authContext,
      workspace: defaultWorkspace,
      workspaceId: defaultWorkspace.id,
      memberRole: defaultMember.role,
    };
  } catch (err) {
    if (err instanceof WorkspaceAccessError || err instanceof AuthContextError) throw err;
    const rawErr = err as { code?: unknown; message?: unknown; cause?: unknown } | undefined;
    const safeErr = formatSafeDatabaseError(err);
    console.error("[SILEX_WORKSPACE_DB_ERROR]", {
      code: rawErr?.code ?? safeErr.code,
      message: safeErr.message,
      cause: safeErr.causeMessage,
    });
    throw new WorkspaceAccessError(
      "DATABASE_ERROR",
      `Database error during workspace authorization: ${safeErr.message}`,
      err,
    );
  }
}
