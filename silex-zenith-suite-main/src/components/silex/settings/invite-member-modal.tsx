import React, { useState } from "react";
import { toast } from "sonner";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import {
  UserPlus,
  Loader2,
  Copy,
  Check,
  Mail,
  Clock,
  Sparkles,
  AlertCircle,
  Send,
} from "lucide-react";
import { inviteWorkspaceMemberFn } from "@/lib/server-functions/workspaces";
import { cleanErrorMessage } from "@/lib/error-utils";

export interface InviteMemberModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onInviteCreated?: () => void;
}

const ROLE_OPTIONS: Array<{
  id: "admin" | "member" | "viewer";
  label: string;
  description: string;
}> = [
  {
    id: "admin",
    label: "Admin",
    description: "Can manage team members, workspace settings, billing, and branding.",
  },
  {
    id: "member",
    label: "Member",
    description: "Full collaboration access to clients, projects, tasks, documents, and invoices.",
  },
  {
    id: "viewer",
    label: "Viewer",
    description: "Read-only visibility into projects, documents, and workspace reports.",
  },
];

export function InviteMemberModal({
  open,
  onOpenChange,
  onInviteCreated,
}: InviteMemberModalProps) {
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<"admin" | "member" | "viewer">("member");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Success view state
  const [invitationLink, setInvitationLink] = useState<string | null>(null);
  const [emailSent, setEmailSent] = useState<boolean>(false);
  const [emailNotice, setEmailNotice] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const resetForm = () => {
    setEmail("");
    setRole("member");
    setError(null);
    setInvitationLink(null);
    setEmailSent(false);
    setEmailNotice(null);
    setCopied(false);
  };

  const handleClose = (newOpen: boolean) => {
    if (!newOpen) {
      resetForm();
    }
    onOpenChange(newOpen);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    const trimmedEmail = email.trim().toLowerCase();
    if (!trimmedEmail || !trimmedEmail.includes("@")) {
      setError("Please enter a valid email address.");
      return;
    }

    setIsSubmitting(true);
    try {
      const origin = typeof window !== "undefined" ? window.location.origin : "https://silex.app";
      const res = await inviteWorkspaceMemberFn({
        data: {
          email: trimmedEmail,
          role,
          origin,
        },
      });

      const fullLink = `${origin}${res.invitationLink}`;
      setInvitationLink(fullLink);
      setEmailSent(Boolean(res.emailSent));
      setEmailNotice(res.emailNotice || null);

      toast.success(res.emailSent ? "Invitation email sent" : "Invitation created", {
        description: res.emailNotice || `Invitation ready for ${trimmedEmail}.`,
      });

      if (onInviteCreated) {
        onInviteCreated();
      }
    } catch (err: unknown) {
      const msg = cleanErrorMessage(err, "Failed to send invitation.");
      if (msg.includes("MEMBER_ALREADY_EXISTS")) {
        setError("This user is already an active member of this workspace.");
      } else if (msg.includes("INVITATION_ALREADY_EXISTS")) {
        setError("An active pending invitation has already been issued to this email.");
      } else {
        setError(msg);
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleCopyLink = async () => {
    if (!invitationLink) return;
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard) {
        await navigator.clipboard.writeText(invitationLink);
      }
      setCopied(true);
      toast.success("Copied to clipboard", {
        description: "Invitation link copied. Share it directly with your teammate.",
      });
      setTimeout(() => setCopied(false), 3000);
    } catch {
      toast.error("Could not copy automatically. Please copy the link manually.");
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleClose}>
      <DialogContent className="sm:max-w-[500px] bg-card/95 backdrop-blur-2xl border-border/70 rounded-3xl p-6 shadow-2xl">
        <DialogHeader className="space-y-1.5 pb-2">
          <div className="flex items-center gap-2 text-violet">
            <UserPlus className="h-5 w-5" />
            <DialogTitle className="text-xl font-display">Invite Member</DialogTitle>
          </div>
          <DialogDescription className="text-[12.5px] text-muted-foreground">
            Invite a collaborator by email and assign their workspace role. They will receive an email invite and also auto-join upon login.
          </DialogDescription>
        </DialogHeader>

        {error && (
          <div className="p-3 rounded-xl border border-destructive/30 bg-destructive/10 text-destructive text-[12.5px] flex items-start gap-2">
            <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
            <span>{error}</span>
          </div>
        )}

        {!invitationLink ? (
          <form onSubmit={handleSubmit} className="space-y-4 pt-2">
            {/* Email Field */}
            <div className="space-y-1.5">
              <label className="text-[12.5px] font-medium block">Email Address</label>
              <div className="flex items-center gap-2 rounded-xl border border-border bg-background px-3 py-2 focus-within:border-violet/60 transition">
                <Mail className="h-4 w-4 text-muted-foreground shrink-0" />
                <input
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  disabled={isSubmitting}
                  placeholder="colleague@company.com"
                  required
                  className="flex-1 bg-transparent outline-none text-[13px] min-w-0"
                />
              </div>
            </div>

            {/* Role Selector */}
            <div className="space-y-1.5">
              <label className="text-[12.5px] font-medium block">Role</label>
              <div className="grid grid-cols-1 gap-2">
                {ROLE_OPTIONS.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    disabled={isSubmitting}
                    onClick={() => setRole(opt.id)}
                    className={`p-3 rounded-2xl border text-left transition ${
                      role === opt.id
                        ? "border-violet bg-violet/10 text-foreground"
                        : "border-border/60 bg-background/50 text-muted-foreground hover:bg-muted/40"
                    }`}
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-[13px] font-medium text-foreground">{opt.label}</span>
                      {role === opt.id && <Check className="h-4 w-4 text-violet" />}
                    </div>
                    <p className="text-[11.5px] text-muted-foreground mt-0.5">
                      {opt.description}
                    </p>
                  </button>
                ))}
              </div>
            </div>

            <div className="p-3 rounded-2xl border border-border/50 bg-card/40 flex items-start gap-2.5">
              <Clock className="h-4 w-4 text-violet shrink-0 mt-0.5" />
              <p className="text-[11.5px] text-muted-foreground">
                Invitations remain active for 7 days. Matching accounts automatically gain workspace access when signing in.
              </p>
            </div>

            <DialogFooter className="pt-3 border-t border-border/50 gap-2">
              <Button
                type="button"
                variant="outline"
                onClick={() => handleClose(false)}
                disabled={isSubmitting}
                className="rounded-xl text-[13px]"
              >
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={isSubmitting}
                className="rounded-xl text-[13px] bg-primary text-primary-foreground hover:bg-primary/90"
              >
                {isSubmitting ? (
                  <>
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    Sending Invitation…
                  </>
                ) : (
                  <>
                    <Send className="mr-2 h-4 w-4" />
                    Send Invitation
                  </>
                )}
              </Button>
            </DialogFooter>
          </form>
        ) : (
          /* Invitation Sent / Created Success View */
          <div className="space-y-4 pt-2">
            <div className="p-3.5 rounded-2xl border border-emerald-500/30 bg-emerald-500/10 text-emerald-300 text-[12.5px] flex items-start gap-2.5">
              <Check className="h-4 w-4 text-emerald-400 shrink-0 mt-0.5" />
              <div>
                <div className="font-medium">
                  {emailSent ? "Email invitation dispatched" : "Pending invitation created"} for{" "}
                  <strong>{email}</strong> ({role.toUpperCase()})
                </div>
                {emailNotice && (
                  <p className="text-[11.5px] opacity-90 mt-0.5">{emailNotice}</p>
                )}
              </div>
            </div>

            <div className="space-y-1.5">
              <label className="text-[12px] font-medium text-muted-foreground">
                Direct Invitation Link
              </label>
              <div className="flex items-center gap-2 p-2.5 rounded-xl border border-border bg-background focus-within:border-violet/60 transition">
                <input
                  type="text"
                  readOnly
                  value={invitationLink}
                  className="flex-1 bg-transparent text-[12px] font-mono outline-none select-all min-w-0"
                />
                <Button
                  size="sm"
                  onClick={handleCopyLink}
                  className="rounded-lg h-8 px-3 text-[12px] shrink-0 bg-violet hover:bg-violet/90 text-white"
                >
                  {copied ? (
                    <>
                      <Check className="mr-1.5 h-3.5 w-3.5" />
                      Copied!
                    </>
                  ) : (
                    <>
                      <Copy className="mr-1.5 h-3.5 w-3.5" />
                      Copy Link
                    </>
                  )}
                </Button>
              </div>
            </div>

            <div className="p-3 rounded-2xl border border-border/50 bg-card/40 text-[11.5px] text-muted-foreground space-y-1">
              <div className="font-medium text-foreground flex items-center gap-1.5">
                <Sparkles className="h-3.5 w-3.5 text-violet" />
                Seamless Onboarding
              </div>
              <p>
                Your collaborator can click the email link or open the direct link above. Even if they log in directly with <strong>{email}</strong>, they will automatically join this workspace.
              </p>
            </div>

            <DialogFooter className="pt-2">
              <Button
                type="button"
                onClick={() => handleClose(false)}
                className="w-full rounded-xl text-[13px] bg-primary text-primary-foreground hover:bg-primary/90"
              >
                Done
              </Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
