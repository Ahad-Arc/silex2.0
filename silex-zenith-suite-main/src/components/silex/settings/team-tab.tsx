import React, { useState, useEffect } from "react";
import { toast } from "sonner";
import {
  Plus,
  Loader2,
  Crown,
  Shield,
  User,
  Eye,
  Trash2,
  AlertCircle,
  Briefcase,
  Mail,
  Clock,
  RotateCw,
  XCircle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  getWorkspaceMembersAndInvitesFn,
  getWorkspaceSettingsFn,
  updateMemberRoleFn,
  removeWorkspaceMemberFn,
  revokeWorkspaceInvitationFn,
  resendWorkspaceInvitationFn,
} from "@/lib/server-functions/workspaces";
import { useAuth } from "@/lib/supabase";
import { cleanErrorMessage } from "@/lib/error-utils";
import { InviteMemberModal } from "./invite-member-modal";

interface MemberItem {
  id: string;
  workspaceId: string;
  userId: string;
  role: string;
  jobTitle: string | null;
  status: string;
  joinedAt: string;
  createdAt: string;
  user: {
    id: string;
    fullName: string | null;
    email: string;
    avatarUrl: string | null;
  };
}

interface InvitationItem {
  id: string;
  workspaceId: string;
  email: string;
  role: string;
  status: string;
  isExpired: boolean;
  expiresAt: string;
  createdAt: string;
  invitedByName: string;
}

export function TeamTab() {
  const { user } = useAuth();
  const [members, setMembers] = useState<MemberItem[]>([]);
  const [invitations, setInvitations] = useState<InvitationItem[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [currentUserRole, setCurrentUserRole] = useState<string>("member");
  const [isInviteModalOpen, setIsInviteModalOpen] = useState(false);

  // Deactivation confirmation state
  const [memberToDeactivate, setMemberToDeactivate] = useState<MemberItem | null>(null);
  const [isDeactivating, setIsDeactivating] = useState(false);

  // Updating role & invite action state
  const [updatingMemberId, setUpdatingMemberId] = useState<string | null>(null);
  const [actingInviteId, setActingInviteId] = useState<string | null>(null);

  const loadTeamData = async () => {
    setIsLoading(true);
    try {
      const [membersRes, settingsRes] = await Promise.all([
        getWorkspaceMembersAndInvitesFn({}),
        getWorkspaceSettingsFn({}),
      ]);

      if (membersRes?.members) {
        setMembers(membersRes.members as MemberItem[]);
      }
      if (membersRes?.invitations) {
        setInvitations(membersRes.invitations as InvitationItem[]);
      }
      if (membersRes?.userRole) {
        setCurrentUserRole(membersRes.userRole);
      } else if (settingsRes?.userRole) {
        setCurrentUserRole(settingsRes.userRole);
      }
    } catch (err: unknown) {
      toast.error("Failed to load team roster", {
        description: cleanErrorMessage(err, "Please refresh and try again."),
      });
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    loadTeamData();
  }, []);

  const isOwner = currentUserRole === "owner";
  const isAdmin = currentUserRole === "admin";
  const canManage = isOwner || isAdmin;

  // Active owners count for final-owner protection check in UI
  const activeOwnersCount = members.filter(
    (m) => m.role === "owner" && m.status === "active",
  ).length;

  const handleRoleChange = async (
    member: MemberItem,
    newRole: "owner" | "admin" | "member" | "viewer",
  ) => {
    if (member.role === newRole) return;

    if (member.userId === user?.id) {
      toast.error("Action not permitted", {
        description: "You cannot change your own workspace role.",
      });
      return;
    }

    if (isAdmin) {
      if (member.role === "owner") {
        toast.error("Permission denied", {
          description: "Administrators cannot modify workspace owners.",
        });
        return;
      }
      if (member.role === "admin") {
        toast.error("Permission denied", {
          description: "Administrators cannot modify other administrators.",
        });
        return;
      }
      if (newRole === "owner") {
        toast.error("Permission denied", {
          description: "Only workspace owners can promote members to owner.",
        });
        return;
      }
    }

    if (member.role === "owner" && newRole !== "owner" && activeOwnersCount <= 1) {
      toast.error("Final owner protection", {
        description: "The last remaining workspace owner cannot be demoted.",
      });
      return;
    }

    setUpdatingMemberId(member.id);
    try {
      await updateMemberRoleFn({
        data: {
          memberId: member.id,
          role: newRole,
        },
      });

      toast.success("Role updated", {
        description: `${member.user.fullName || member.user.email}'s role updated to ${newRole}.`,
      });

      setMembers((prev) =>
        prev.map((m) => (m.id === member.id ? { ...m, role: newRole } : m)),
      );
    } catch (err: unknown) {
      toast.error("Failed to update role", {
        description: cleanErrorMessage(err, "Server rejected role modification."),
      });
      await loadTeamData();
    } finally {
      setUpdatingMemberId(null);
    }
  };

  const handleDeactivateConfirm = async () => {
    if (!memberToDeactivate) return;

    setIsDeactivating(true);
    try {
      await removeWorkspaceMemberFn({
        data: {
          memberId: memberToDeactivate.id,
        },
      });

      toast.success("Member removed", {
        description: `${memberToDeactivate.user.fullName || memberToDeactivate.user.email} was removed from the workspace.`,
      });

      setMembers((prev) => prev.filter((m) => m.id !== memberToDeactivate.id));
      setMemberToDeactivate(null);
    } catch (err: unknown) {
      toast.error("Failed to remove member", {
        description: cleanErrorMessage(err, "Server rejected member removal."),
      });
    } finally {
      setIsDeactivating(false);
    }
  };

  const handleRevokeInvitation = async (invite: InvitationItem) => {
    setActingInviteId(invite.id);
    try {
      await revokeWorkspaceInvitationFn({
        data: { invitationId: invite.id },
      });
      toast.success("Invitation revoked", {
        description: `Invitation for ${invite.email} has been revoked.`,
      });
      setInvitations((prev) => prev.filter((i) => i.id !== invite.id));
    } catch (err: unknown) {
      toast.error("Failed to revoke invitation", {
        description: cleanErrorMessage(err, "Could not revoke invitation."),
      });
    } finally {
      setActingInviteId(null);
    }
  };

  const handleResendInvitation = async (invite: InvitationItem) => {
    setActingInviteId(invite.id);
    try {
      const origin = typeof window !== "undefined" ? window.location.origin : "https://silex.app";
      const res = await resendWorkspaceInvitationFn({
        data: { invitationId: invite.id, origin },
      });
      toast.success(res.emailSent ? "Invitation email resent" : "Invitation refreshed", {
        description: res.emailNotice || `Refreshed invite for ${invite.email}.`,
      });
      await loadTeamData();
    } catch (err: unknown) {
      toast.error("Failed to resend invitation", {
        description: cleanErrorMessage(err, "Could not resend invitation."),
      });
    } finally {
      setActingInviteId(null);
    }
  };

  const getInitials = (name: string | null, email: string) => {
    if (name && name.trim()) {
      return name
        .trim()
        .split(/\s+/)
        .map((w) => w[0])
        .join("")
        .toUpperCase()
        .slice(0, 2);
    }
    return email.slice(0, 2).toUpperCase();
  };

  const renderRoleBadge = (role: string) => {
    if (role === "owner") {
      return (
        <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-xl text-[11.5px] font-medium bg-amber-500/10 text-amber-400 border border-amber-500/20">
          <Crown className="h-3 w-3" /> Owner
        </span>
      );
    }
    if (role === "admin") {
      return (
        <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-xl text-[11.5px] font-medium bg-violet/10 text-violet border border-violet/20">
          <Shield className="h-3 w-3" /> Admin
        </span>
      );
    }
    if (role === "viewer") {
      return (
        <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-xl text-[11.5px] font-medium bg-sky-500/10 text-sky-400 border border-sky-500/20">
          <Eye className="h-3 w-3" /> Viewer
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-xl text-[11.5px] font-medium bg-muted text-muted-foreground border border-border/50">
        <User className="h-3 w-3" /> Member
      </span>
    );
  };

  if (isLoading) {
    return (
      <div className="rounded-3xl border border-border/70 bg-card/70 p-8 flex flex-col items-center justify-center min-h-[300px] gap-3">
        <Loader2 className="h-6 w-6 animate-spin text-violet" />
        <p className="text-[13px] text-muted-foreground">Loading team roster…</p>
      </div>
    );
  }

  return (
    <div className="rounded-3xl border border-border/70 bg-card/70 p-6 space-y-6">
      {/* Header */}
      <div className="border-b border-border/60 pb-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <h2 className="text-lg font-display">Team & Members</h2>
            <span className="px-2 py-0.5 rounded-full text-[11px] font-mono font-semibold bg-violet/10 text-violet border border-violet/20">
              {members.length}
            </span>
          </div>
          <p className="text-[12.5px] text-muted-foreground">
            Manage your workspace roster, roles, and collaborator access permissions.
          </p>
        </div>

        {canManage && (
          <Button
            onClick={() => setIsInviteModalOpen(true)}
            className="rounded-xl px-4 py-2 text-[13px] font-medium bg-primary text-primary-foreground hover:bg-primary/90 transition shadow-sm shrink-0"
          >
            <Plus className="mr-1.5 h-4 w-4" />
            Invite Member
          </Button>
        )}
      </div>

      {/* Active Members Roster List */}
      <div className="space-y-2.5">
        <div className="text-[11.5px] font-semibold uppercase tracking-widest text-muted-foreground">
          Active Members ({members.length})
        </div>
        <div className="divide-y divide-border/50 border border-border/60 rounded-2xl bg-card/40 overflow-hidden">
          {members.length === 0 ? (
            <div className="p-8 text-center text-muted-foreground text-[13px]">
              No active members found in this workspace.
            </div>
          ) : (
            members.map((member) => {
              const isSelf = member.userId === user?.id;
              const isTargetOwner = member.role === "owner";
              const isTargetAdmin = member.role === "admin";

              let canChangeRole = false;
              if (!isSelf) {
                if (isOwner) {
                  canChangeRole = !(isTargetOwner && activeOwnersCount <= 1);
                } else if (isAdmin) {
                  canChangeRole = !isTargetOwner && !isTargetAdmin;
                }
              }

              let canDeactivate = false;
              if (!isSelf) {
                if (isOwner) {
                  canDeactivate = !(isTargetOwner && activeOwnersCount <= 1);
                } else if (isAdmin) {
                  canDeactivate = !isTargetOwner && !isTargetAdmin;
                }
              }

              return (
                <div
                  key={member.id}
                  className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4 hover:bg-muted/20 transition"
                >
                  {/* Left: Avatar & Identity */}
                  <div className="flex items-center gap-3.5 min-w-0">
                    <div className="h-10 w-10 shrink-0 rounded-xl bg-gradient-to-br from-violet/30 to-primary/20 border border-border/60 grid place-items-center font-semibold text-[13px] text-foreground shadow-sm">
                      {member.user.avatarUrl ? (
                        <img
                          src={member.user.avatarUrl}
                          alt={member.user.fullName || member.user.email}
                          className="h-full w-full object-cover rounded-xl"
                        />
                      ) : (
                        getInitials(member.user.fullName, member.user.email)
                      )}
                    </div>

                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="font-medium text-[13.5px] truncate">
                          {member.user.fullName || member.user.email.split("@")[0]}
                        </span>
                        {isSelf && (
                          <span className="px-1.5 py-0.5 rounded text-[10px] font-medium bg-muted text-muted-foreground border border-border/60">
                            You
                          </span>
                        )}
                      </div>
                      <div className="text-[12px] text-muted-foreground truncate">
                        {member.user.email}
                      </div>
                    </div>
                  </div>

                  {/* Right: Job Title, Role Badge/Dropdown, and Remove Action */}
                  <div className="flex items-center gap-3 shrink-0 self-end sm:self-center">
                    {member.jobTitle && (
                      <span className="hidden md:inline-flex items-center gap-1 text-[11.5px] text-muted-foreground">
                        <Briefcase className="h-3 w-3" />
                        {member.jobTitle}
                      </span>
                    )}

                    {canChangeRole ? (
                      <div className="relative">
                        <select
                          aria-label={`Role for ${member.user.email}`}
                          value={member.role}
                          disabled={updatingMemberId === member.id}
                          onChange={(e) =>
                            handleRoleChange(
                              member,
                              e.target.value as "owner" | "admin" | "member" | "viewer",
                            )
                          }
                          className="rounded-xl border border-border bg-background/80 px-2.5 py-1 text-[12px] font-medium outline-none focus:border-violet/60 cursor-pointer disabled:opacity-50"
                        >
                          {isOwner && <option value="owner">Owner</option>}
                          <option value="admin">Admin</option>
                          <option value="member">Member</option>
                          <option value="viewer">Viewer</option>
                        </select>
                        {updatingMemberId === member.id && (
                          <Loader2 className="h-3 w-3 animate-spin absolute right-2 top-2 text-violet" />
                        )}
                      </div>
                    ) : (
                      <div>{renderRoleBadge(member.role)}</div>
                    )}

                    {canDeactivate && (
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => setMemberToDeactivate(member)}
                        className="h-8 w-8 p-0 rounded-xl text-muted-foreground hover:text-destructive hover:bg-destructive/10 transition"
                        title="Remove Member"
                      >
                        <Trash2 className="h-4 w-4" />
                      </Button>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* Pending Invitations Section */}
      {invitations.length > 0 && (
        <div className="space-y-2.5 pt-2">
          <div className="flex items-center gap-2 text-[11.5px] font-semibold uppercase tracking-widest text-muted-foreground">
            <span>Pending Invitations</span>
            <span className="px-2 py-0.5 rounded-full text-[10.5px] font-mono bg-amber-500/10 text-amber-400 border border-amber-500/20">
              {invitations.length}
            </span>
          </div>

          <div className="divide-y divide-border/50 border border-border/60 rounded-2xl bg-card/40 overflow-hidden">
            {invitations.map((invite) => {
              const isBusy = actingInviteId === invite.id;
              return (
                <div
                  key={invite.id}
                  className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4 hover:bg-muted/20 transition"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="h-9 w-9 shrink-0 rounded-xl bg-muted/60 border border-border/60 grid place-items-center text-muted-foreground">
                      <Mail className="h-4 w-4" />
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-medium text-[13px] truncate">
                          {invite.email}
                        </span>
                        {renderRoleBadge(invite.role)}
                        <span
                          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-medium border ${
                            invite.isExpired
                              ? "bg-destructive/10 text-destructive border-destructive/20"
                              : "bg-amber-500/10 text-amber-400 border-amber-500/20"
                          }`}
                        >
                          <Clock className="h-2.5 w-2.5" />
                          {invite.isExpired ? "Expired" : "Pending"}
                        </span>
                      </div>
                      <div className="text-[11.5px] text-muted-foreground mt-0.5">
                        Invited by {invite.invitedByName} · Expires{" "}
                        {new Date(invite.expiresAt).toLocaleDateString("en-US", {
                          month: "short",
                          day: "numeric",
                          year: "numeric",
                        })}
                      </div>
                    </div>
                  </div>

                  {canManage && (
                    <div className="flex items-center gap-2 shrink-0 self-end sm:self-center">
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={isBusy}
                        onClick={() => handleResendInvitation(invite)}
                        className="h-8 rounded-xl text-[12px] px-2.5"
                      >
                        {isBusy ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin mr-1" />
                        ) : (
                          <RotateCw className="h-3.5 w-3.5 mr-1" />
                        )}
                        Resend
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={isBusy}
                        onClick={() => handleRevokeInvitation(invite)}
                        className="h-8 rounded-xl text-[12px] px-2.5 text-muted-foreground hover:text-destructive hover:bg-destructive/10"
                      >
                        <XCircle className="h-3.5 w-3.5 mr-1" />
                        Revoke
                      </Button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Invite Modal */}
      <InviteMemberModal
        open={isInviteModalOpen}
        onOpenChange={setIsInviteModalOpen}
        onInviteCreated={loadTeamData}
      />

      {/* Removal Confirmation Dialog */}
      <AlertDialog
        open={!!memberToDeactivate}
        onOpenChange={(open) => !open && setMemberToDeactivate(null)}
      >
        <AlertDialogContent className="bg-card/95 backdrop-blur-2xl border-border/70 rounded-3xl p-6 shadow-2xl">
          <AlertDialogHeader className="space-y-2">
            <AlertDialogTitle className="text-xl font-display flex items-center gap-2 text-destructive">
              <AlertCircle className="h-5 w-5" />
              Remove Team Member?
            </AlertDialogTitle>
            <AlertDialogDescription className="text-[12.5px] text-muted-foreground leading-relaxed">
              Are you sure you want to remove{" "}
              <strong className="text-foreground">
                {memberToDeactivate?.user.fullName || memberToDeactivate?.user.email}
              </strong>
              ? They will lose access to this workspace immediately. Their historical task
              contributions, comments, and audit logs will be safely preserved.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className="gap-2 pt-3">
            <AlertDialogCancel
              disabled={isDeactivating}
              className="rounded-xl text-[13px]"
            >
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={isDeactivating}
              onClick={handleDeactivateConfirm}
              className="rounded-xl text-[13px] bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {isDeactivating ? (
                <>
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  Removing…
                </>
              ) : (
                "Yes, Remove Member"
              )}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
