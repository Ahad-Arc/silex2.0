import { createHash } from "node:crypto";
import { and, eq, gt, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type * as schema from "@/db/schema";
import { workspaceInvitations, workspaceMembers } from "@/db/schema";

export function hashInvitationTokenServer(rawToken: string): string {
  return createHash("sha256").update(rawToken).digest("hex");
}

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
      const tokenHash = hashInvitationTokenServer(params.inviteToken.trim());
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
