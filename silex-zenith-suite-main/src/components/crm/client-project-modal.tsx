import { useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { AlertCircle, FolderKanban, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { createProjectFn } from "@/lib/server-functions/projects";
import { cleanErrorMessage } from "@/lib/error-utils";

export interface ClientProjectModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  clientId: string;
  clientName: string;
  onProjectCreated: () => void | Promise<void>;
}

export function ClientProjectModal({
  open,
  onOpenChange,
  clientId,
  clientName,
  onProjectCreated,
}: ClientProjectModalProps) {
  const [name, setName] = useState("");
  const [code, setCode] = useState("");
  const [status, setStatus] = useState("active");
  const [budgetDollars, setBudgetDollars] = useState("");
  const [startDate, setStartDate] = useState("");
  const [dueDate, setDueDate] = useState("");
  const [description, setDescription] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const resetForm = () => {
    setName("");
    setCode("");
    setStatus("active");
    setBudgetDollars("");
    setStartDate("");
    setDueDate("");
    setDescription("");
    setErrorMsg(null);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    if (!name.trim()) {
      setErrorMsg("Project name is required.");
      return;
    }

    const parsedBudget = budgetDollars.trim() ? Number(budgetDollars) : undefined;
    if (parsedBudget !== undefined && (!Number.isFinite(parsedBudget) || parsedBudget < 0)) {
      setErrorMsg("Budget must be a valid positive number.");
      return;
    }

    try {
      setIsSubmitting(true);
      await createProjectFn({
        data: {
          name: name.trim(),
          code: code.trim() || undefined,
          status,
          clientId,
          budgetCents: parsedBudget !== undefined ? Math.round(parsedBudget * 100) : undefined,
          startDate: startDate || undefined,
          dueDate: dueDate || undefined,
          description: description.trim() || undefined,
        },
      });

      toast.success(`Project "${name.trim()}" created for ${clientName}`);
      resetForm();
      onOpenChange(false);
      await onProjectCreated();
    } catch (err) {
      const msg = cleanErrorMessage(err, "Failed to create project.");
      setErrorMsg(msg);
      toast.error(msg);
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!isSubmitting) {
          if (!next) setErrorMsg(null);
          onOpenChange(next);
        }
      }}
    >
      <DialogContent className="sm:max-w-[500px] rounded-3xl border border-border bg-card p-6 shadow-2xl">
        <form onSubmit={handleSubmit} className="space-y-4">
          <DialogHeader>
            <DialogTitle className="text-lg font-display flex items-center gap-2">
              <FolderKanban className="h-4 w-4 text-primary" /> New Project
            </DialogTitle>
            <DialogDescription className="text-[13px] text-muted-foreground">
              Create a new project linked directly to{" "}
              <span className="font-medium text-foreground">{clientName}</span>.
            </DialogDescription>
          </DialogHeader>

          {errorMsg && (
            <div className="rounded-xl border border-destructive/40 bg-destructive/10 px-3 py-2 flex items-center gap-2 text-[12px] text-destructive">
              <AlertCircle className="h-4 w-4 shrink-0" />
              <span>{errorMsg}</span>
            </div>
          )}

          <div className="rounded-xl border border-border/70 bg-background/50 px-3 py-2 text-[12px] flex items-center justify-between">
            <span className="text-muted-foreground">Pre-selected Client</span>
            <span className="font-medium text-foreground">{clientName}</span>
          </div>

          <div className="grid grid-cols-3 gap-3">
            <div className="col-span-2 space-y-1.5">
              <Label htmlFor="projectName" className="text-[12px]">
                Project Name *
              </Label>
              <Input
                id="projectName"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Q4 Brand Retainer"
                className="h-9 rounded-xl text-[13px]"
                required
                disabled={isSubmitting}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="projectCode" className="text-[12px]">
                Code
              </Label>
              <Input
                id="projectCode"
                value={code}
                onChange={(e) => setCode(e.target.value.toUpperCase())}
                placeholder="Q4-BR"
                maxLength={20}
                className="h-9 rounded-xl text-[13px] font-mono uppercase"
                disabled={isSubmitting}
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="projectStatus" className="text-[12px]">
                Status
              </Label>
              <select
                id="projectStatus"
                value={status}
                onChange={(e) => setStatus(e.target.value)}
                disabled={isSubmitting}
                className="w-full h-9 rounded-xl border border-border bg-background px-3 text-[13px] outline-none focus:border-violet/60"
              >
                <option value="active">Active</option>
                <option value="planning">Planning</option>
                <option value="in_progress">In Progress</option>
                <option value="on_hold">On Hold</option>
                <option value="completed">Completed</option>
              </select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="projectBudget" className="text-[12px]">
                Budget (USD)
              </Label>
              <Input
                id="projectBudget"
                type="number"
                min="0"
                step="0.01"
                value={budgetDollars}
                onChange={(e) => setBudgetDollars(e.target.value)}
                placeholder="15000"
                className="h-9 rounded-xl text-[13px]"
                disabled={isSubmitting}
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="projectStartDate" className="text-[12px]">
                Start Date
              </Label>
              <Input
                id="projectStartDate"
                type="date"
                value={startDate}
                onChange={(e) => setStartDate(e.target.value)}
                className="h-9 rounded-xl text-[13px]"
                disabled={isSubmitting}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="projectDueDate" className="text-[12px]">
                Due Date
              </Label>
              <Input
                id="projectDueDate"
                type="date"
                value={dueDate}
                onChange={(e) => setDueDate(e.target.value)}
                className="h-9 rounded-xl text-[13px]"
                disabled={isSubmitting}
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="projectDescription" className="text-[12px]">
              Description
            </Label>
            <Textarea
              id="projectDescription"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Scope, key deliverables, and milestones..."
              rows={3}
              className="rounded-xl text-[13px] resize-none"
              disabled={isSubmitting}
            />
          </div>

          <DialogFooter className="gap-2 pt-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
              disabled={isSubmitting}
              className="rounded-xl text-[13px] h-9"
            >
              Cancel
            </Button>
            <Button
              type="submit"
              disabled={isSubmitting || !name.trim()}
              className="rounded-xl bg-primary text-primary-foreground text-[13px] h-9 gap-1.5"
            >
              {isSubmitting ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" /> Creating…
                </>
              ) : (
                "Create Project"
              )}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
