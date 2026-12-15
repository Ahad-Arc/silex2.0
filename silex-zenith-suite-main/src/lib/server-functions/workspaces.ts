/**
 * SILEX 2.0 — Workspace Settings & Team Management Server Functions
 *
 * Implements workspace-isolated CRUD and security boundaries for:
 * 1. getWorkspaceSettingsFn — retrieve active workspace settings and profile
 * 2. updateWorkspaceSettingsFn — update workspace and billing settings (admin/owner only)
 * 3. getWorkspaceMembersFn / getWorkspaceMembersAndInvitesFn — retrieve active member roster & pending invitations
 * 4. createWorkspaceInvitationFn / inviteWorkspaceMemberFn — create cryptographically hashed invite & dispatch Supabase Auth email
 * 5. revokeWorkspaceInvitationFn / resendWorkspaceInvitationFn — manage pending email invitations
 * 6. acceptWorkspaceInvitationFn — auto-accept pending workspace invitations on login/callback
 * 7. updateMemberRoleFn — role hierarchy management with final-owner protection
 * 8. removeWorkspaceMemberFn — member deactivation with final-owner protection
 */

import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { eq, and, isNull, desc, count, ne, gt, sql } from "drizzle-orm";
import { randomBytes, createHash } from "node:crypto";
import { requireWorkspaceAccess } from "@/lib/auth/workspace";
import { getServerAuthContext } from "@/lib/supabase/server-context";
import { createSupabaseAdminClient } from "@/lib/supabase/server";
import { getServerSecret } from "@/lib/server-env";
import { DEFAULT_APP_ORIGIN, getRequestOriginSafe, parseUrlSafe } from "@/lib/url-utils";
import { getDb, type schema } from "@/db";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import {
  workspaces,
  workspaceMembers,
  workspaceSettings,
  workspaceInvitations,
  users,
} from "@/db/schema";

// ============================================================================
// Input Validation Schemas
// ============================================================================

export const hexColorRegex = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

export const getWorkspaceSettingsInputSchema = z.object({
  workspaceId: z.string().optional(),
});

export const updateWorkspaceSettingsInputSchema = z.object({
  workspaceId: z.string().optional(),
  name: z.string().trim().min(1, "Workspace name is required").max(255).optional(),
  slug: z
    .string()
    .trim()
    .min(2, "Slug must be at least 2 characters")
    .max(100, "Slug must be at most 100 characters")
    .regex(/^[a-z0-9-]+$/, "Slug must contain only lowercase alphanumeric characters and hyphens")
    .optional(),
  logoUrl: z.string().url("Invalid URL").max(2048).nullable().optional(),
  defaultCurrency: z
    .string()
    .trim()
    .length(3, "Currency must be a 3-letter ISO code")
    .regex(/^[A-Z]{3}$/, "Currency must be 3 uppercase letters")
    .optional(),
  fiscalYearStartMonth: z
    .number()
    .int("Fiscal year month must be an integer")
    .min(1, "Month must be between 1 and 12")
    .max(12, "Month must be between 1 and 12")
    .optional(),
  invoicePrefix: z
    .string()
    .trim()
    .min(1, "Invoice prefix cannot be empty")
    .max(20, "Invoice prefix cannot exceed 20 characters")
    .optional(),
  invoiceNextNumber: z
    .number()
    .int("Next invoice number must be an integer")
    .positive("Next invoice number must be positive")
    .optional(),
  taxId: z.string().trim().max(100, "Tax ID cannot exceed 100 characters").nullable().optional(),
  brandingColors: z
    .object({
      primary: z.string().regex(hexColorRegex, "Invalid primary hex color code"),
      secondary: z.string().regex(hexColorRegex, "Invalid secondary hex color code").optional(),
      accent: z.string().regex(hexColorRegex, "Invalid accent hex color code").optional(),
    })
    .optional(),
});

export const getWorkspaceMembersInputSchema = z.object({
  workspaceId: z.string().optional(),
});

export const createWorkspaceInvitationInputSchema = z.object({
  workspaceId: z.string().optional(),
  email: z
    .string()
    .trim()
    .email("A valid email address is required")
    .max(255, "Email cannot exceed 255 characters"),
  role: z.enum(["admin", "member", "viewer"]).default("member"),
  origin: z.string().optional(),
});

export const revokeWorkspaceInvitationInputSchema = z.object({
  workspaceId: z.string().optional(),
  invitationId: z.string().uuid("Invalid invitation ID"),
});

export const resendWorkspaceInvitationInputSchema = z.object({
  workspaceId: z.string().optional(),
  invitationId: z.string().uuid("Invalid invitation ID"),
  origin: z.string().optional(),
});

export const acceptWorkspaceInvitationInputSchema = z.object({
  inviteToken: z.string().optional(),
});

export const updateMemberRoleInputSchema = z.object({
  workspaceId: z.string().optional(),
  memberId: z.string().uuid("Invalid member ID"),
  role: z.enum(["owner", "admin", "member", "viewer"]),
});

export const removeWorkspaceMemberInputSchema = z.object({
  workspaceId: z.string().optional(),
  memberId: z.string().uuid("Invalid member ID"),
});

// ============================================================================
// Helper Invariants
// ============================================================================

export function hashInvitationToken(rawToken: string): string {
  return createHash("sha256").update(rawToken).digest("hex");
}

export function generateInvitationToken(): { rawToken: string; tokenHash: string } {
  const rawToken = randomBytes(32).toString("hex");
  const tokenHash = hashInvitationToken(rawToken);
  return { rawToken, tokenHash };
}

// Role hierarchy rank
export const ROLE_HIERARCHY: Record<string, number> = {
  viewer: 0,
  member: 1,
  admin: 2,
  owner: 3,
};

function resolveSafeAppOrigin(requestedOrigin?: string): string {
  const parsedRequested = parseUrlSafe(requestedOrigin);
  if (
    parsedRequested &&
    (parsedRequested.protocol === "https:" || parsedRequested.protocol === "http:")
  ) {
    return parsedRequested.origin;
  }

  const configuredOrigin =
    getServerSecret("APP_URL") || getServerSecret("VITE_APP_URL");
  const parsedConfigured = parseUrlSafe(configuredOrigin);
  if (
    parsedConfigured &&
    (parsedConfigured.protocol === "https:" || parsedConfigured.protocol === "http:")
  ) {
    return parsedConfigured.origin;
  }

  try {
    const getHeader = (globalThis as unknown as {
      __silex_getRequestHeader?: (name: string) => string | undefined;
    })?.__silex_getRequestHeader;
    if (typeof getHeader === "function") {
      const origin = getRequestOriginSafe({
        headers: {
          "x-forwarded-host": getHeader("x-forwarded-host"),
          host: getHeader("host"),
          "x-forwarded-proto": getHeader("x-forwarded-proto"),
        },
      });
      if (origin) return origin;
    }
  } catch {
    // Outside request context
  }

  return DEFAULT_APP_ORIGIN;
}

interface EmailDispatchResult {
  emailSent: boolean;
  deliveryMethod: "supabase_invite" | "supabase_magic_link" | "link_only";
  notice: string;
}

async function dispatchWorkspaceInviteEmail(params: {
  email: string;
  rawToken: string;
  workspaceId: string;
  workspaceName: string;
  role: string;
  origin: string;
}): Promise<EmailDispatchResult> {
  const redirectTo = `${params.origin}/auth/callback?invite_token=${params.rawToken}`;

  // Skip real external HTTP email dispatch inside Node unit test runner
  if (
    typeof process !== "undefined" &&
    (process.env?.VITEST || process.env?.NODE_TEST_CONTEXT)
  ) {
    return {
      emailSent: false,
      deliveryMethod: "link_only",
      notice: "Test runtime: shareable invitation link generated.",
    };
  }

  const adminClient = createSupabaseAdminClient();
  if (!adminClient) {
    return {
      emailSent: false,
      deliveryMethod: "link_only",
      notice:
        "Invitation recorded. Set SUPABASE_SERVICE_ROLE_KEY to enable automated email delivery, or share the invite link directly.",
    };
  }

  try {
    const { error: inviteError } = await adminClient.auth.admin.inviteUserByEmail(
      params.email,
      {
        redirectTo,
        data: {
          workspace_id: params.workspaceId,
          workspace_name: params.workspaceName,
          role: params.role,
          invite_token: params.rawToken,
        },
      },
    );

    if (!inviteError) {
      return {
        emailSent: true,
        deliveryMethod: "supabase_invite",
        notice: `Invitation email sent to ${params.email}.`,
      };
    }

    const errMsg = (inviteError.message || "").toLowerCase();
    const alreadyExists =
      errMsg.includes("already") ||
      errMsg.includes("registered") ||
      errMsg.includes("exists") ||
      inviteError.status === 422;

    if (alreadyExists) {
      // Existing Supabase Auth user: send a magic link pointing to /auth/callback?invite_token=...
      const { error: otpError } = await adminClient.auth.signInWithOtp({
        email: params.email,
        options: {
          emailRedirectTo: redirectTo,
          shouldCreateUser: false,
          data: {
            workspace_id: params.workspaceId,
            workspace_name: params.workspaceName,
            role: params.role,
            invite_token: params.rawToken,
          },
        },
      });

      if (!otpError) {
        return {
          emailSent: true,
          deliveryMethod: "supabase_magic_link",
          notice: `Existing user notified via sign-in link sent to ${params.email}. They will also auto-join on next login.`,
        };
      }

      return {
        emailSent: false,
        deliveryMethod: "link_only",
        notice:
          "Pending invitation saved. This user already has a SILEX account and will automatically join on their next login, or via the shareable link.",
      };
    }

    return {
      emailSent: false,
      deliveryMethod: "link_only",
      notice: `Pending invitation saved (email delivery deferred: ${inviteError.message}). Share the invitation link directly.`,
    };
  } catch (err) {
    return {
      emailSent: false,
      deliveryMethod: "link_only",
      notice: `Pending invitation saved (email dispatch failed: ${err instanceof Error ? err.message : "unknown error"}).`,
    };
  }
}

// ============================================================================
// Server Functions
// ============================================================================

/**
 * Server Function: getWorkspaceSettingsFn
 * Returns the authenticated user's active workspace profile and configuration.
 */
export const getWorkspaceSettingsFn = createServerFn({ method: "GET" })
  .validator((data?: unknown) => getWorkspaceSettingsInputSchema.parse(data ?? {}))
  .handler(async ({ data }) => {
    if (typeof window !== "undefined") {
      throw new Error("[SILEX Security Guard] Execution prohibited in browser context.");
    }

    const auth = await requireWorkspaceAccess({ workspaceId: data?.workspaceId });

    const database = getDb();
    if (!database) {
      throw new Error("DATABASE_ERROR: Database client is unconfigured or uninitialized on the server.");
    }

    const wsRows = await database
      .select({
        id: workspaces.id,
        name: workspaces.name,
        slug: workspaces.slug,
        logoUrl: workspaces.logoUrl,
        planTier: workspaces.planTier,
        ownerId: workspaces.ownerId,
        createdAt: workspaces.createdAt,
        updatedAt: workspaces.updatedAt,
      })
      .from(workspaces)
      .where(and(eq(workspaces.id, auth.workspaceId), isNull(workspaces.deletedAt)))
      .limit(1);

    if (wsRows.length === 0) {
      throw new Error("WORKSPACE_NOT_FOUND: Workspace not found or has been deleted.");
    }

    const ws = wsRows[0];

    const settingsRows = await database
      .select()
      .from(workspaceSettings)
      .where(eq(workspaceSettings.workspaceId, auth.workspaceId))
      .limit(1);

    const settings = settingsRows[0] || null;

    return {
      workspace: {
        id: ws.id,
        name: ws.name,
        slug: ws.slug,
        logoUrl: ws.logoUrl,
        planTier: ws.planTier,
        ownerId: ws.ownerId,
        createdAt: ws.createdAt.toISOString(),
        updatedAt: ws.updatedAt.toISOString(),
      },
      settings: {
        id: settings?.id ?? null,
        workspaceId: auth.workspaceId,
        defaultCurrency: settings?.defaultCurrency ?? "USD",
        fiscalYearStartMonth: settings?.fiscalYearStartMonth ?? 1,
        invoicePrefix: settings?.invoicePrefix ?? "INV-",
        invoiceNextNumber: settings?.invoiceNextNumber ?? 1001,
        taxId: settings?.taxId ?? null,
        brandingColors: settings?.brandingColors ?? { primary: "#0F172A" },
        updatedAt: settings?.updatedAt
          ? settings.updatedAt.toISOString()
          : ws.updatedAt.toISOString(),
      },
      userRole: auth.memberRole,
    };
  });

/**
 * Server Function: updateWorkspaceSettingsFn
 * Updates workspace profile details and configuration.
 * Requires "admin" or "owner" role.
 */
export const updateWorkspaceSettingsFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => updateWorkspaceSettingsInputSchema.parse(data))
  .handler(async ({ data }) => {
    if (typeof window !== "undefined") {
      throw new Error("[SILEX Security Guard] Execution prohibited in browser context.");
    }

    const auth = await requireWorkspaceAccess({
      workspaceId: data.workspaceId,
      requiredRole: "admin",
    });

    const database = getDb();
    if (!database) {
      throw new Error("DATABASE_ERROR: Database client is unconfigured or uninitialized on the server.");
    }

    // If slug is provided and modified, check uniqueness across active workspaces
    if (data.slug && data.slug !== auth.workspace.slug) {
      const slugConflict = await database
        .select({ id: workspaces.id })
        .from(workspaces)
        .where(
          and(
            eq(workspaces.slug, data.slug),
            ne(workspaces.id, auth.workspaceId),
            isNull(workspaces.deletedAt),
          ),
        )
        .limit(1);

      if (slugConflict.length > 0) {
        throw new Error("SLUG_ALREADY_EXISTS: The specified workspace slug is already in use.");
      }
    }

    const now = new Date();

    const result = await database.transaction(async (tx) => {
      // 1. Update workspaces table if workspace metadata provided
      const wsUpdates: Record<string, unknown> = { updatedAt: now };
      if (data.name !== undefined) wsUpdates.name = data.name;
      if (data.slug !== undefined) wsUpdates.slug = data.slug;
      if (data.logoUrl !== undefined) wsUpdates.logoUrl = data.logoUrl;

      let updatedWs = auth.workspace;
      if (Object.keys(wsUpdates).length > 1) {
        const [ws] = await tx
          .update(workspaces)
          .set(wsUpdates)
          .where(eq(workspaces.id, auth.workspaceId))
          .returning();
        if (ws) updatedWs = ws;
      }

      // 2. Upsert workspaceSettings
      const existingSettings = await tx
        .select()
        .from(workspaceSettings)
        .where(eq(workspaceSettings.workspaceId, auth.workspaceId))
        .limit(1);

      let finalSettings;

      if (existingSettings.length > 0) {
        const settingsUpdates: Record<string, unknown> = { updatedAt: now };
        if (data.defaultCurrency !== undefined) settingsUpdates.defaultCurrency = data.defaultCurrency;
        if (data.fiscalYearStartMonth !== undefined)
          settingsUpdates.fiscalYearStartMonth = data.fiscalYearStartMonth;
        if (data.invoicePrefix !== undefined) settingsUpdates.invoicePrefix = data.invoicePrefix;
        if (data.invoiceNextNumber !== undefined)
          settingsUpdates.invoiceNextNumber = data.invoiceNextNumber;
        if (data.taxId !== undefined) settingsUpdates.taxId = data.taxId;
        if (data.brandingColors !== undefined)
          settingsUpdates.brandingColors = data.brandingColors;

        const [saved] = await tx
          .update(workspaceSettings)
          .set(settingsUpdates)
          .where(eq(workspaceSettings.workspaceId, auth.workspaceId))
          .returning();
        finalSettings = saved;
      } else {
        const [created] = await tx
          .insert(workspaceSettings)
          .values({
            workspaceId: auth.workspaceId,
            defaultCurrency: data.defaultCurrency ?? "USD",
            fiscalYearStartMonth: data.fiscalYearStartMonth ?? 1,
            invoicePrefix: data.invoicePrefix ?? "INV-",
            invoiceNextNumber: data.invoiceNextNumber ?? 1001,
            taxId: data.taxId ?? null,
            brandingColors: data.brandingColors ?? { primary: "#0F172A" },
          })
          .returning();
        finalSettings = created;
      }

      return {
        workspace: updatedWs,
        settings: finalSettings,
      };
    });

    return {
      workspace: {
        id: result.workspace.id,
        name: result.workspace.name,
        slug: result.workspace.slug,
        logoUrl: result.workspace.logoUrl,
        planTier: result.workspace.planTier,
        ownerId: result.workspace.ownerId,
        createdAt: result.workspace.createdAt.toISOString(),
        updatedAt: result.workspace.updatedAt.toISOString(),
      },
      settings: {
        id: result.settings.id,
        workspaceId: result.settings.workspaceId,
        defaultCurrency: result.settings.defaultCurrency,
        fiscalYearStartMonth: result.settings.fiscalYearStartMonth,
        invoicePrefix: result.settings.invoicePrefix,
        invoiceNextNumber: result.settings.invoiceNextNumber,
        taxId: result.settings.taxId,
        brandingColors: result.settings.brandingColors,
        updatedAt: result.settings.updatedAt.toISOString(),
      },
      userRole: auth.memberRole,
    };
  });

async function loadMembersAndInvitesInternal(workspaceId?: string) {
  const auth = await requireWorkspaceAccess({ workspaceId });

  const database = getDb();
  if (!database) {
    throw new Error("DATABASE_ERROR: Database client is unconfigured or uninitialized on the server.");
  }

  // Ensure workspace owner always has an active membership record
  if (auth.workspace.ownerId) {
    await database
      .insert(workspaceMembers)
      .values({
        workspaceId: auth.workspaceId,
        userId: auth.workspace.ownerId,
        role: "owner",
        status: "active",
      })
      .onConflictDoNothing();
  }

  const roster = await database
    .select({
      id: workspaceMembers.id,
      workspaceId: workspaceMembers.workspaceId,
      userId: workspaceMembers.userId,
      role: workspaceMembers.role,
      jobTitle: workspaceMembers.jobTitle,
      status: workspaceMembers.status,
      joinedAt: workspaceMembers.joinedAt,
      createdAt: workspaceMembers.createdAt,
      userName: users.fullName,
      userEmail: users.email,
      userAvatar: users.avatarUrl,
    })
    .from(workspaceMembers)
    .innerJoin(users, eq(users.id, workspaceMembers.userId))
    .where(
      and(
        eq(workspaceMembers.workspaceId, auth.workspaceId),
        eq(workspaceMembers.status, "active"),
      ),
    )
    .orderBy(desc(workspaceMembers.createdAt));

  const inviteRows = await database
    .select({
      id: workspaceInvitations.id,
      workspaceId: workspaceInvitations.workspaceId,
      email: workspaceInvitations.email,
      role: workspaceInvitations.role,
      status: workspaceInvitations.status,
      expiresAt: workspaceInvitations.expiresAt,
      createdAt: workspaceInvitations.createdAt,
      invitedByName: users.fullName,
      invitedByEmail: users.email,
    })
    .from(workspaceInvitations)
    .leftJoin(users, eq(users.id, workspaceInvitations.invitedByUserId))
    .where(
      and(
        eq(workspaceInvitations.workspaceId, auth.workspaceId),
        eq(workspaceInvitations.status, "pending"),
      ),
    )
    .orderBy(desc(workspaceInvitations.createdAt));

  const now = new Date();
  const formattedInvites = inviteRows.map((inv) => {
    const isExpired = inv.expiresAt <= now;
    return {
      id: inv.id,
      workspaceId: inv.workspaceId,
      email: inv.email,
      role: inv.role,
      status: isExpired ? "expired" : inv.status,
      isExpired,
      expiresAt: inv.expiresAt.toISOString(),
      createdAt: inv.createdAt.toISOString(),
      invitedByName: inv.invitedByName || inv.invitedByEmail || "Workspace Admin",
    };
  });

  // Sort members with owners first, then admins, then members, then viewers
  const sortedRoster = [...roster].sort((a, b) => {
    const rankA = ROLE_HIERARCHY[a.role] ?? 1;
    const rankB = ROLE_HIERARCHY[b.role] ?? 1;
    if (rankA !== rankB) return rankB - rankA;
    return a.createdAt.getTime() - b.createdAt.getTime();
  });

  return {
    members: sortedRoster.map((m) => ({
      id: m.id,
      workspaceId: m.workspaceId,
      userId: m.userId,
      role: m.role,
      jobTitle: m.jobTitle,
      status: m.status,
      joinedAt: m.joinedAt.toISOString(),
      createdAt: m.createdAt.toISOString(),
      user: {
        id: m.userId,
        fullName: m.userName,
        email: m.userEmail,
        avatarUrl: m.userAvatar,
      },
    })),
    invitations: formattedInvites,
    totalCount: sortedRoster.length,
    pendingInvitesCount: formattedInvites.filter((i) => !i.isExpired).length,
    userRole: auth.memberRole,
  };
}

/**
 * Server Function: getWorkspaceMembersFn
 * Returns the active workspace member roster and pending invitations with safe identity fields.
 */
export const getWorkspaceMembersFn = createServerFn({ method: "GET" })
  .validator((data?: unknown) => getWorkspaceMembersInputSchema.parse(data ?? {}))
  .handler(async ({ data }) => {
    if (typeof window !== "undefined") {
      throw new Error("[SILEX Security Guard] Execution prohibited in browser context.");
    }

    return await loadMembersAndInvitesInternal(data?.workspaceId);
  });

/**
 * Server Function: getWorkspaceMembersAndInvitesFn
 * Explicit alias returning active workspace members and pending invitations.
 */
export const getWorkspaceMembersAndInvitesFn = createServerFn({ method: "GET" })
  .validator((data?: unknown) => getWorkspaceMembersInputSchema.parse(data ?? {}))
  .handler(async ({ data }) => {
    if (typeof window !== "undefined") {
      throw new Error("[SILEX Security Guard] Execution prohibited in browser context.");
    }

    return await loadMembersAndInvitesInternal(data?.workspaceId);
  });

async function inviteWorkspaceMemberInternal(data: z.infer<typeof createWorkspaceInvitationInputSchema>) {
  const auth = await requireWorkspaceAccess({
    workspaceId: data.workspaceId,
    requiredRole: "admin",
  });

  const database = getDb();
  if (!database) {
    throw new Error("DATABASE_ERROR: Database client is unconfigured or uninitialized on the server.");
  }

  const normalizedEmail = data.email.toLowerCase();

  // 1. Check if user is already an active member of this workspace
  const existingMember = await database
    .select({ id: workspaceMembers.id })
    .from(workspaceMembers)
    .innerJoin(users, eq(users.id, workspaceMembers.userId))
    .where(
      and(
        eq(workspaceMembers.workspaceId, auth.workspaceId),
        sql`lower(${users.email}) = ${normalizedEmail}`,
        eq(workspaceMembers.status, "active"),
      ),
    )
    .limit(1);

  if (existingMember.length > 0) {
    throw new Error("MEMBER_ALREADY_EXISTS: User is already an active member of this workspace.");
  }

  // 2. Check if a non-expired pending invitation already exists for this email
  const now = new Date();
  const pendingInvites = await database
    .select({ id: workspaceInvitations.id, expiresAt: workspaceInvitations.expiresAt })
    .from(workspaceInvitations)
    .where(
      and(
        eq(workspaceInvitations.workspaceId, auth.workspaceId),
        sql`lower(${workspaceInvitations.email}) = ${normalizedEmail}`,
        eq(workspaceInvitations.status, "pending"),
      ),
    );

  const activePending = pendingInvites.find((inv) => inv.expiresAt > now);
  if (activePending) {
    throw new Error(
      "INVITATION_ALREADY_EXISTS: A pending invitation has already been issued to this email.",
    );
  }

  // Mark any expired prior pending invitations for this email as revoked
  for (const expiredInv of pendingInvites) {
    if (expiredInv.expiresAt <= now) {
      await database
        .update(workspaceInvitations)
        .set({ status: "revoked" })
        .where(eq(workspaceInvitations.id, expiredInv.id));
    }
  }

  // 3. Cryptographic token generation: raw high-entropy token + SHA-256 hash
  const { rawToken, tokenHash } = generateInvitationToken();
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // 7-day expiration

  const [invite] = await database
    .insert(workspaceInvitations)
    .values({
      workspaceId: auth.workspaceId,
      email: normalizedEmail,
      role: data.role,
      tokenHash,
      invitedByUserId: auth.userId,
      status: "pending",
      expiresAt,
    })
    .returning();

  // 4. Dispatch email via Supabase Auth Admin (inviteUserByEmail or magic-link fallback)
  const safeOrigin = resolveSafeAppOrigin(data.origin);
  const emailResult = await dispatchWorkspaceInviteEmail({
    email: normalizedEmail,
    rawToken,
    workspaceId: auth.workspaceId,
    workspaceName: auth.workspace.name,
    role: data.role,
    origin: safeOrigin,
  });

  return {
    invitation: {
      id: invite.id,
      workspaceId: invite.workspaceId,
      email: invite.email,
      role: invite.role,
      status: invite.status,
      expiresAt: invite.expiresAt.toISOString(),
      createdAt: invite.createdAt.toISOString(),
    },
    rawToken,
    invitationLink: `/auth?invitation=${rawToken}`,
    callbackLink: `/auth/callback?invite_token=${rawToken}`,
    emailSent: emailResult.emailSent,
    deliveryMethod: emailResult.deliveryMethod,
    emailNotice: emailResult.notice,
  };
}

/**
 * Server Function: createWorkspaceInvitationFn
 * Generates a cryptographically secure invitation token, stores its SHA-256 hash,
 * and sends an email invite via Supabase Auth Admin (with graceful link fallback).
 * Requires "admin" or "owner" role.
 */
export const createWorkspaceInvitationFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => createWorkspaceInvitationInputSchema.parse(data))
  .handler(async ({ data }) => {
    if (typeof window !== "undefined") {
      throw new Error("[SILEX Security Guard] Execution prohibited in browser context.");
    }

    return await inviteWorkspaceMemberInternal(data);
  });

/**
 * Server Function: inviteWorkspaceMemberFn
 * Invites a collaborator by email & role using Supabase Auth Admin email dispatch + DB tracking.
 */
export const inviteWorkspaceMemberFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => createWorkspaceInvitationInputSchema.parse(data))
  .handler(async ({ data }) => {
    if (typeof window !== "undefined") {
      throw new Error("[SILEX Security Guard] Execution prohibited in browser context.");
    }

    return await inviteWorkspaceMemberInternal(data);
  });

/**
 * Server Function: revokeWorkspaceInvitationFn
 * Revokes a pending email invitation for the active workspace.
 * Requires "admin" or "owner" role.
 */
export const revokeWorkspaceInvitationFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => revokeWorkspaceInvitationInputSchema.parse(data))
  .handler(async ({ data }) => {
    if (typeof window !== "undefined") {
      throw new Error("[SILEX Security Guard] Execution prohibited in browser context.");
    }

    const auth = await requireWorkspaceAccess({
      workspaceId: data.workspaceId,
      requiredRole: "admin",
    });

    const database = getDb();
    if (!database) {
      throw new Error("DATABASE_ERROR: Database client is unconfigured or uninitialized on the server.");
    }

    const [updated] = await database
      .update(workspaceInvitations)
      .set({ status: "revoked" })
      .where(
        and(
          eq(workspaceInvitations.id, data.invitationId),
          eq(workspaceInvitations.workspaceId, auth.workspaceId),
          eq(workspaceInvitations.status, "pending"),
        ),
      )
      .returning({ id: workspaceInvitations.id });

    if (!updated) {
      throw new Error("INVITATION_NOT_FOUND: Pending invitation not found or already resolved.");
    }

    return {
      success: true,
      invitationId: updated.id,
      status: "revoked" as const,
    };
  });

/**
 * Server Function: resendWorkspaceInvitationFn
 * Rotates token & extends expiration for a pending/expired invitation and re-dispatches email.
 * Requires "admin" or "owner" role.
 */
export const resendWorkspaceInvitationFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => resendWorkspaceInvitationInputSchema.parse(data))
  .handler(async ({ data }) => {
    if (typeof window !== "undefined") {
      throw new Error("[SILEX Security Guard] Execution prohibited in browser context.");
    }

    const auth = await requireWorkspaceAccess({
      workspaceId: data.workspaceId,
      requiredRole: "admin",
    });

    const database = getDb();
    if (!database) {
      throw new Error("DATABASE_ERROR: Database client is unconfigured or uninitialized on the server.");
    }

    const existingRows = await database
      .select()
      .from(workspaceInvitations)
      .where(
        and(
          eq(workspaceInvitations.id, data.invitationId),
          eq(workspaceInvitations.workspaceId, auth.workspaceId),
        ),
      )
      .limit(1);

    if (existingRows.length === 0) {
      throw new Error("INVITATION_NOT_FOUND: Invitation not found in this workspace.");
    }

    const existing = existingRows[0];
    if (existing.status === "accepted" || existing.status === "revoked") {
      throw new Error(`INVITATION_IMMUTABLE: Cannot resend an ${existing.status} invitation.`);
    }

    const { rawToken, tokenHash } = generateInvitationToken();
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

    const [updated] = await database
      .update(workspaceInvitations)
      .set({
        tokenHash,
        expiresAt,
        status: "pending",
      })
      .where(
        and(
          eq(workspaceInvitations.id, existing.id),
          eq(workspaceInvitations.workspaceId, auth.workspaceId),
        ),
      )
      .returning();

    const safeOrigin = resolveSafeAppOrigin(data.origin);
    const emailResult = await dispatchWorkspaceInviteEmail({
      email: updated.email,
      rawToken,
      workspaceId: auth.workspaceId,
      workspaceName: auth.workspace.name,
      role: updated.role,
      origin: safeOrigin,
    });

    return {
      invitation: {
        id: updated.id,
        workspaceId: updated.workspaceId,
        email: updated.email,
        role: updated.role,
        status: updated.status,
        expiresAt: updated.expiresAt.toISOString(),
        createdAt: updated.createdAt.toISOString(),
      },
      rawToken,
      invitationLink: `/auth?invitation=${rawToken}`,
      callbackLink: `/auth/callback?invite_token=${rawToken}`,
      emailSent: emailResult.emailSent,
      deliveryMethod: emailResult.deliveryMethod,
      emailNotice: emailResult.notice,
    };
  });

export async function acceptPendingInvitationsCore(params: {
  database: PostgresJsDatabase<typeof schema>;
  userId: string;
  email: string;
  inviteToken?: string;
}) {
  const normalizedEmail = params.email.trim().toLowerCase();
  const now = new Date();
  const acceptedWorkspaces: Array<{ workspaceId: string; role: string }> = [];

  await params.database.transaction(async (tx) => {
    // 1. Check explicit invite token if supplied
    if (params.inviteToken && params.inviteToken.trim().length > 0) {
      const tokenHash = hashInvitationToken(params.inviteToken.trim());
      const tokenMatches = await tx
        .select()
        .from(workspaceInvitations)
        .where(
          and(
            eq(workspaceInvitations.tokenHash, tokenHash),
            eq(workspaceInvitations.status, "pending"),
            gt(workspaceInvitations.expiresAt, now),
          ),
        )
        .limit(1);

      if (tokenMatches.length > 0) {
        const invite = tokenMatches[0];
        if (!normalizedEmail || invite.email.toLowerCase() === normalizedEmail) {
          await tx
            .insert(workspaceMembers)
            .values({
              workspaceId: invite.workspaceId,
              userId: params.userId,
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

          acceptedWorkspaces.push({ workspaceId: invite.workspaceId, role: invite.role });
        }
      }
    }

    // 2. Also auto-accept any pending invitations matching user's email
    if (normalizedEmail) {
      const emailMatches = await tx
        .select()
        .from(workspaceInvitations)
        .where(
          and(
            sql`lower(${workspaceInvitations.email}) = ${normalizedEmail}`,
            eq(workspaceInvitations.status, "pending"),
            gt(workspaceInvitations.expiresAt, now),
          ),
        );

      for (const invite of emailMatches) {
        await tx
          .insert(workspaceMembers)
          .values({
            workspaceId: invite.workspaceId,
            userId: params.userId,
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

        if (!acceptedWorkspaces.some((w) => w.workspaceId === invite.workspaceId)) {
          acceptedWorkspaces.push({ workspaceId: invite.workspaceId, role: invite.role });
        }
      }
    }
  });

  return {
    acceptedCount: acceptedWorkspaces.length,
    acceptedWorkspaces,
  };
}

/**
 * Server Function: acceptWorkspaceInvitationFn
 * Accepts a pending invitation by token (if supplied) and/or matching authenticated user email.
 * Adds the user to `workspace_members` with the invited role and marks the invitation `accepted`.
 */
export const acceptWorkspaceInvitationFn = createServerFn({ method: "POST" })
  .validator((data?: unknown) => acceptWorkspaceInvitationInputSchema.parse(data ?? {}))
  .handler(async ({ data }) => {
    if (typeof window !== "undefined") {
      throw new Error("[SILEX Security Guard] Execution prohibited in browser context.");
    }

    const auth = await getServerAuthContext();
    const database = getDb();
    if (!database) {
      throw new Error("DATABASE_ERROR: Database client is unconfigured or uninitialized on the server.");
    }

    return acceptPendingInvitationsCore({
      database,
      userId: auth.userId,
      email: auth.authUser.email || auth.appUser.email || "",
      inviteToken: data?.inviteToken,
    });
  });

/**
 * Server Function: updateMemberRoleFn
 * Modifies a member's role within the authorized workspace.
 * Enforces role hierarchy, self-mutation prohibition, and final-owner protection.
 * Requires "admin" or "owner" role.
 */
export const updateMemberRoleFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => updateMemberRoleInputSchema.parse(data))
  .handler(async ({ data }) => {
    if (typeof window !== "undefined") {
      throw new Error("[SILEX Security Guard] Execution prohibited in browser context.");
    }

    const auth = await requireWorkspaceAccess({
      workspaceId: data.workspaceId,
      requiredRole: "admin",
    });

    const database = getDb();
    if (!database) {
      throw new Error("DATABASE_ERROR: Database client is unconfigured or uninitialized on the server.");
    }

    // 1. Verify target member belongs to this workspace
    const targetRows = await database
      .select({
        id: workspaceMembers.id,
        userId: workspaceMembers.userId,
        role: workspaceMembers.role,
        status: workspaceMembers.status,
      })
      .from(workspaceMembers)
      .where(
        and(
          eq(workspaceMembers.id, data.memberId),
          eq(workspaceMembers.workspaceId, auth.workspaceId),
        ),
      )
      .limit(1);

    if (targetRows.length === 0) {
      throw new Error("MEMBER_NOT_FOUND: Member not found in this workspace.");
    }

    const target = targetRows[0];

    // Invariant A: Users cannot modify their own role (prevents self-demotion or self-elevation)
    if (target.userId === auth.userId) {
      throw new Error("CANNOT_MODIFY_OWN_ROLE: Users cannot modify their own workspace role.");
    }

    // Invariant B: Role hierarchy enforcement for admins
    if (auth.memberRole === "admin") {
      if (target.role === "owner") {
        throw new Error("INSUFFICIENT_PERMISSIONS: Admins cannot modify workspace owners.");
      }
      if (target.role === "admin") {
        throw new Error("INSUFFICIENT_PERMISSIONS: Admins cannot modify other administrators.");
      }
      if (data.role === "owner") {
        throw new Error("INSUFFICIENT_PERMISSIONS: Only workspace owners can promote members to owner.");
      }
    }

    // Invariant C: Final-owner protection (cannot demote the last remaining owner)
    if (target.role === "owner" && data.role !== "owner") {
      const [ownerCountResult] = await database
        .select({ total: count() })
        .from(workspaceMembers)
        .where(
          and(
            eq(workspaceMembers.workspaceId, auth.workspaceId),
            eq(workspaceMembers.role, "owner"),
            eq(workspaceMembers.status, "active"),
          ),
        );

      const activeOwners = Number(ownerCountResult?.total ?? 0);
      if (activeOwners <= 1) {
        throw new Error(
          "FINAL_OWNER_PROTECTION: Cannot demote the final owner of the workspace.",
        );
      }
    }

    // 2. Perform role update
    const [updated] = await database
      .update(workspaceMembers)
      .set({
        role: data.role,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(workspaceMembers.id, data.memberId),
          eq(workspaceMembers.workspaceId, auth.workspaceId),
        ),
      )
      .returning();

    return {
      success: true,
      memberId: updated.id,
      newRole: updated.role,
      updatedAt: updated.updatedAt.toISOString(),
    };
  });

/**
 * Server Function: removeWorkspaceMemberFn
 * Deactivates a member in the workspace per schema semantics.
 * Enforces role hierarchy and final-owner protection.
 * Requires "admin" or "owner" role.
 */
export const removeWorkspaceMemberFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => removeWorkspaceMemberInputSchema.parse(data))
  .handler(async ({ data }) => {
    if (typeof window !== "undefined") {
      throw new Error("[SILEX Security Guard] Execution prohibited in browser context.");
    }

    const auth = await requireWorkspaceAccess({
      workspaceId: data.workspaceId,
      requiredRole: "admin",
    });

    const database = getDb();
    if (!database) {
      throw new Error("DATABASE_ERROR: Database client is unconfigured or uninitialized on the server.");
    }

    // 1. Verify target member belongs to this workspace
    const targetRows = await database
      .select({
        id: workspaceMembers.id,
        userId: workspaceMembers.userId,
        role: workspaceMembers.role,
        status: workspaceMembers.status,
      })
      .from(workspaceMembers)
      .where(
        and(
          eq(workspaceMembers.id, data.memberId),
          eq(workspaceMembers.workspaceId, auth.workspaceId),
        ),
      )
      .limit(1);

    if (targetRows.length === 0) {
      throw new Error("MEMBER_NOT_FOUND: Member not found in this workspace.");
    }

    const target = targetRows[0];

    if (target.status !== "active") {
      throw new Error("MEMBER_ALREADY_INACTIVE: Member is already deactivated or inactive.");
    }

    // Invariant A: Admin cannot remove owner or other admins
    if (auth.memberRole === "admin") {
      if (target.role === "owner") {
        throw new Error("INSUFFICIENT_PERMISSIONS: Admins cannot remove workspace owners.");
      }
      if (target.role === "admin") {
        throw new Error("INSUFFICIENT_PERMISSIONS: Admins cannot remove other administrators.");
      }
    }

    // Invariant B: Final-owner protection (cannot remove final owner, even self)
    if (target.role === "owner") {
      const [ownerCountResult] = await database
        .select({ total: count() })
        .from(workspaceMembers)
        .where(
          and(
            eq(workspaceMembers.workspaceId, auth.workspaceId),
            eq(workspaceMembers.role, "owner"),
            eq(workspaceMembers.status, "active"),
          ),
        );

      const activeOwners = Number(ownerCountResult?.total ?? 0);
      if (activeOwners <= 1) {
        throw new Error(
          "FINAL_OWNER_PROTECTION: Cannot remove the final owner of the workspace.",
        );
      }
    }

    // 2. Soft-deactivate per schema semantics
    await database
      .update(workspaceMembers)
      .set({
        status: "deactivated",
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(workspaceMembers.id, data.memberId),
          eq(workspaceMembers.workspaceId, auth.workspaceId),
        ),
      );

    return {
      success: true,
      memberId: data.memberId,
      status: "deactivated",
    };
  });
