import { useState, useMemo } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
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
import {
  AlertCircle,
  ArrowLeft,
  ArrowUpRight,
  CheckCircle2,
  Download,
  FilePlus2,
  FileText,
  Loader2,
  Plus,
  Receipt,
  Sparkles,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import { cleanErrorMessage } from "@/lib/error-utils";
import {
  convertProposalToDraftInvoiceFn,
  exportProposalPdfFn,
  generateClientProposalFn,
  saveProposalToDocumentsFn,
  type StructuredProposal,
} from "@/lib/server-functions/proposal-generator";

export interface ClientProposalModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  clientId: string;
  clientName: string;
  defaultCurrency?: string;
  onSavedToDocuments?: () => void | Promise<void>;
}

export function ClientProposalModal({
  open,
  onOpenChange,
  clientId,
  clientName,
  defaultCurrency = "USD",
  onSavedToDocuments,
}: ClientProposalModalProps) {
  const navigate = useNavigate();

  // Step 1 state
  const [step, setStep] = useState<1 | 2>(1);
  const [projectBrief, setProjectBrief] = useState("");
  const [budgetHint, setBudgetHint] = useState("");
  const [timelineHint, setTimelineHint] = useState("");
  const [currency, setCurrency] = useState(defaultCurrency || "USD");
  const [isGenerating, setIsGenerating] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Step 2 editable proposal state
  const [proposal, setProposal] = useState<StructuredProposal | null>(null);
  const [isSavingDoc, setIsSavingDoc] = useState(false);
  const [savedDoc, setSavedDoc] = useState<{ documentId: string; title: string } | null>(null);
  const [isExportingPdf, setIsExportingPdf] = useState(false);
  const [exportedPdf, setExportedPdf] = useState<{ downloadUrl: string; fileName: string } | null>(
    null,
  );
  const [isCreatingInvoice, setIsCreatingInvoice] = useState(false);

  const isBusy = isGenerating || isSavingDoc || isExportingPdf || isCreatingInvoice;

  const grandTotal = useMemo(() => {
    if (!proposal) return 0;
    return proposal.lineItems.reduce(
      (sum, item) => sum + (Number(item.quantity) || 0) * (Number(item.unitPrice) || 0),
      0,
    );
  }, [proposal]);

  const formatMoney = (amount: number) => {
    const cur = (proposal?.currency || currency || "USD").toUpperCase();
    try {
      return new Intl.NumberFormat("en-US", {
        style: "currency",
        currency: cur,
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      }).format(amount);
    } catch {
      return `${cur} ${amount.toFixed(2)}`;
    }
  };

  const handleGenerate = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setSavedDoc(null);
    setExportedPdf(null);

    if (projectBrief.trim().length < 5) {
      setErrorMsg("Please enter a project scope or brief (at least 5 characters).");
      return;
    }

    try {
      setIsGenerating(true);
      const res = await generateClientProposalFn({
        data: {
          clientId,
          projectBrief: projectBrief.trim(),
          budgetHint: budgetHint.trim() || undefined,
          timelineHint: timelineHint.trim() || undefined,
          currency: currency || "USD",
        },
      });

      if (res.available && res.proposal) {
        setProposal(res.proposal);
        setStep(2);
        toast.success("AI Proposal & SOW generated");
      } else {
        const msg =
          res.message ||
          "AI Proposal Generator is unavailable. Please verify GEMINI_API_KEY configuration.";
        setErrorMsg(msg);
        toast.error(msg);
      }
    } catch (err) {
      const msg = cleanErrorMessage(err, "Failed to generate proposal.");
      setErrorMsg(msg);
      toast.error(msg);
    } finally {
      setIsGenerating(false);
    }
  };

  const updateLineItem = (
    idx: number,
    patch: Partial<{ description: string; quantity: number; unitPrice: number }>,
  ) => {
    setProposal((prev) => {
      if (!prev) return prev;
      const nextItems = prev.lineItems.map((it, i) => (i === idx ? { ...it, ...patch } : it));
      return { ...prev, lineItems: nextItems };
    });
  };

  const addLineItem = () => {
    setProposal((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        lineItems: [...prev.lineItems, { description: "Additional Scope Item", quantity: 1, unitPrice: 0 }],
      };
    });
  };

  const removeLineItem = (idx: number) => {
    setProposal((prev) => {
      if (!prev || prev.lineItems.length <= 1) return prev;
      return {
        ...prev,
        lineItems: prev.lineItems.filter((_, i) => i !== idx),
      };
    });
  };

  const handleSaveToDocuments = async () => {
    if (!proposal) return;
    setErrorMsg(null);
    try {
      setIsSavingDoc(true);
      const res = await saveProposalToDocumentsFn({
        data: { clientId, proposal },
      });
      setSavedDoc(res);
      toast.success(`Saved "${res.title}" to Documents`);
      await onSavedToDocuments?.();
    } catch (err) {
      const msg = cleanErrorMessage(err, "Failed to save proposal to Documents.");
      setErrorMsg(msg);
      toast.error(msg);
    } finally {
      setIsSavingDoc(false);
    }
  };

  const handleExportPdf = async () => {
    if (!proposal) return;
    setErrorMsg(null);
    try {
      setIsExportingPdf(true);
      const res = await exportProposalPdfFn({
        data: { clientId, proposal },
      });
      setExportedPdf({ downloadUrl: res.downloadUrl, fileName: res.fileName });

      const anchor = document.createElement("a");
      anchor.href = res.downloadUrl;
      anchor.download = res.fileName;
      anchor.target = "_blank";
      anchor.rel = "noopener noreferrer";
      document.body.appendChild(anchor);
      anchor.click();
      document.body.removeChild(anchor);

      toast.success(`Exported ${res.fileName} to silex-exports`);
    } catch (err) {
      const msg = cleanErrorMessage(err, "Failed to export proposal PDF.");
      setErrorMsg(msg);
      toast.error(msg);
    } finally {
      setIsExportingPdf(false);
    }
  };

  const handleCreateDraftInvoice = async () => {
    if (!proposal) return;
    setErrorMsg(null);
    try {
      setIsCreatingInvoice(true);
      const res = await convertProposalToDraftInvoiceFn({
        data: { clientId, proposal },
      });
      toast.success(`Draft invoice ${res.invoiceNumber} created!`);
      onOpenChange(false);
      navigate({ to: "/app/invoices/$id", params: { id: res.invoiceId } });
    } catch (err) {
      const msg = cleanErrorMessage(err, "Failed to create draft invoice from proposal.");
      setErrorMsg(msg);
      toast.error(msg);
    } finally {
      setIsCreatingInvoice(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!isBusy) {
          if (!next) {
            setErrorMsg(null);
          }
          onOpenChange(next);
        }
      }}
    >
      <DialogContent className="sm:max-w-[780px] rounded-3xl border border-border bg-card p-6 shadow-2xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="text-lg font-display flex items-center gap-2">
            <span className="grid h-7 w-7 place-items-center rounded-lg bg-gradient-to-br from-primary to-violet text-primary-foreground">
              <Sparkles className="h-3.5 w-3.5" />
            </span>
            <span>AI Proposal &amp; Scope of Work Generator</span>
          </DialogTitle>
          <DialogDescription className="text-[12.5px] text-muted-foreground">
            Prepared for <strong className="text-foreground">{clientName}</strong> —{" "}
            {step === 1
              ? "Step 1 of 2: Describe scope, budget, and timeline"
              : "Step 2 of 2: Review, customize pricing, and export"}
          </DialogDescription>
        </DialogHeader>

        {errorMsg && (
          <div className="rounded-xl border border-destructive/40 bg-destructive/10 px-3.5 py-2.5 flex items-start gap-2 text-[12.5px] text-destructive">
            <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
            <span>{errorMsg}</span>
          </div>
        )}

        {step === 1 && (
          <form onSubmit={handleGenerate} className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="proposalBrief" className="text-[12px] font-medium">
                Project Scope / Brief *
              </Label>
              <Textarea
                id="proposalBrief"
                value={projectBrief}
                onChange={(e) => setProjectBrief(e.target.value)}
                placeholder="Describe goals, key deliverables, technical stack, integrations, and expected outcomes..."
                rows={5}
                className="rounded-xl text-[13px]"
                disabled={isGenerating}
                required
              />
            </div>

            <div className="grid gap-3 sm:grid-cols-3">
              <div className="space-y-1.5">
                <Label htmlFor="budgetHint" className="text-[12px] font-medium">
                  Target Budget (Optional)
                </Label>
                <Input
                  id="budgetHint"
                  value={budgetHint}
                  onChange={(e) => setBudgetHint(e.target.value)}
                  placeholder="e.g. $12,000 - $18,000"
                  className="h-9 rounded-xl text-[13px]"
                  disabled={isGenerating}
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="timelineHint" className="text-[12px] font-medium">
                  Target Timeline (Optional)
                </Label>
                <Input
                  id="timelineHint"
                  value={timelineHint}
                  onChange={(e) => setTimelineHint(e.target.value)}
                  placeholder="e.g. 6 weeks"
                  className="h-9 rounded-xl text-[13px]"
                  disabled={isGenerating}
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="proposalCurrency" className="text-[12px] font-medium">
                  Currency
                </Label>
                <select
                  id="proposalCurrency"
                  value={currency}
                  onChange={(e) => setCurrency(e.target.value)}
                  disabled={isGenerating}
                  className="w-full h-9 rounded-xl border border-border bg-background px-3 text-[13px] outline-none focus:border-violet/60"
                >
                  {["USD", "EUR", "GBP", "CAD", "AUD", "INR"].map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <DialogFooter className="gap-2 pt-2 border-t border-border/60">
              <Button
                type="button"
                variant="outline"
                onClick={() => onOpenChange(false)}
                disabled={isGenerating}
                className="rounded-xl text-[13px] h-9"
              >
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={isGenerating || projectBrief.trim().length < 5}
                className="rounded-xl bg-primary text-primary-foreground text-[13px] h-9 gap-1.5 shadow-float"
              >
                {isGenerating ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" /> Generating Proposal…
                  </>
                ) : (
                  <>
                    <Sparkles className="h-3.5 w-3.5" /> Generate with AI
                  </>
                )}
              </Button>
            </DialogFooter>
          </form>
        )}

        {step === 2 && proposal && (
          <div className="space-y-5">
            {/* Title & Executive Overview */}
            <div className="space-y-3 rounded-2xl border border-border/70 bg-background/50 p-4">
              <div className="space-y-1">
                <Label className="text-[11px] uppercase tracking-widest text-muted-foreground">
                  Proposal Title
                </Label>
                <Input
                  value={proposal.title}
                  onChange={(e) =>
                    setProposal((p) => (p ? { ...p, title: e.target.value } : p))
                  }
                  className="h-9 rounded-xl text-[14px] font-semibold"
                  disabled={isBusy}
                />
              </div>
              <div className="space-y-1">
                <Label className="text-[11px] uppercase tracking-widest text-muted-foreground">
                  Executive Overview
                </Label>
                <Textarea
                  value={proposal.executiveOverview}
                  onChange={(e) =>
                    setProposal((p) =>
                      p ? { ...p, executiveOverview: e.target.value } : p,
                    )
                  }
                  rows={3}
                  className="rounded-xl text-[13px]"
                  disabled={isBusy}
                />
              </div>
            </div>

            {/* Deliverables & Timeline */}
            <div className="grid gap-4 md:grid-cols-2">
              <div className="rounded-2xl border border-border/70 bg-background/40 p-4 space-y-2.5">
                <div className="text-[11px] uppercase tracking-widest text-muted-foreground font-semibold">
                  Deliverables ({proposal.deliverables.length})
                </div>
                <div className="space-y-2.5 max-h-56 overflow-y-auto pr-1">
                  {proposal.deliverables.map((del, idx) => (
                    <div
                      key={idx}
                      className="rounded-xl border border-border/60 bg-card/70 p-2.5 space-y-1"
                    >
                      <div className="text-[12.5px] font-medium">
                        {idx + 1}. {del.title}
                      </div>
                      {del.description && (
                        <div className="text-[11.5px] text-muted-foreground leading-snug">
                          {del.description}
                        </div>
                      )}
                      {del.acceptanceCriteria && (
                        <div className="text-[11px] text-violet">
                          Criteria: {del.acceptanceCriteria}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </div>

              <div className="rounded-2xl border border-border/70 bg-background/40 p-4 space-y-2.5">
                <div className="text-[11px] uppercase tracking-widest text-muted-foreground font-semibold">
                  Timeline Phases ({proposal.timelinePhases.length})
                </div>
                <div className="space-y-2.5 max-h-56 overflow-y-auto pr-1">
                  {proposal.timelinePhases.map((phase, idx) => (
                    <div
                      key={idx}
                      className="rounded-xl border border-border/60 bg-card/70 p-2.5 space-y-1"
                    >
                      <div className="flex items-center justify-between gap-2 text-[12.5px] font-medium">
                        <span>{phase.phase}</span>
                        {phase.duration && (
                          <span className="rounded-full bg-violet/10 text-violet px-2 py-0.5 text-[10.5px]">
                            {phase.duration}
                          </span>
                        )}
                      </div>
                      {phase.milestones.length > 0 && (
                        <ul className="text-[11.5px] text-muted-foreground list-disc list-inside">
                          {phase.milestones.map((m, mIdx) => (
                            <li key={mIdx}>{m}</li>
                          ))}
                        </ul>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            </div>

            {/* Editable Pricing Line Items */}
            <div className="rounded-2xl border border-border/70 bg-background/50 p-4 space-y-3">
              <div className="flex items-center justify-between">
                <div className="text-[11px] uppercase tracking-widest text-muted-foreground font-semibold">
                  Line-Item Pricing ({proposal.currency || currency})
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={addLineItem}
                  disabled={isBusy}
                  className="h-7 rounded-lg text-[11.5px] gap-1"
                >
                  <Plus className="h-3 w-3" /> Add Item
                </Button>
              </div>

              <div className="space-y-2">
                {proposal.lineItems.map((item, idx) => {
                  const lineTotal = (Number(item.quantity) || 0) * (Number(item.unitPrice) || 0);
                  return (
                    <div
                      key={idx}
                      className="grid grid-cols-[minmax(0,1fr)_75px_115px_105px_32px] gap-2 items-center"
                    >
                      <Input
                        value={item.description}
                        onChange={(e) => updateLineItem(idx, { description: e.target.value })}
                        placeholder="Line item description"
                        className="h-8 rounded-lg text-[12.5px]"
                        disabled={isBusy}
                      />
                      <Input
                        type="number"
                        min="0.01"
                        step="any"
                        value={item.quantity}
                        onChange={(e) =>
                          updateLineItem(idx, { quantity: Math.max(0.01, Number(e.target.value) || 1) })
                        }
                        className="h-8 rounded-lg text-[12.5px] text-right tabular-nums"
                        disabled={isBusy}
                      />
                      <Input
                        type="number"
                        min="0"
                        step="0.01"
                        value={item.unitPrice}
                        onChange={(e) =>
                          updateLineItem(idx, { unitPrice: Math.max(0, Number(e.target.value) || 0) })
                        }
                        className="h-8 rounded-lg text-[12.5px] text-right tabular-nums"
                        disabled={isBusy}
                      />
                      <div className="text-right text-[12.5px] font-semibold tabular-nums">
                        {formatMoney(lineTotal)}
                      </div>
                      <button
                        type="button"
                        onClick={() => removeLineItem(idx)}
                        disabled={isBusy || proposal.lineItems.length <= 1}
                        className="grid h-8 w-8 place-items-center rounded-lg text-muted-foreground hover:text-destructive hover:bg-destructive/10 disabled:opacity-40 transition"
                        title="Remove line item"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  );
                })}
              </div>

              <div className="flex justify-end items-center gap-3 pt-2 border-t border-border/60 text-[13.5px]">
                <span className="text-muted-foreground">Total Investment:</span>
                <span className="text-base font-display font-semibold tabular-nums">
                  {formatMoney(grandTotal)}
                </span>
              </div>
            </div>

            {/* Terms & Assumptions */}
            {proposal.termsAndAssumptions.length > 0 && (
              <div className="rounded-2xl border border-border/60 bg-card/50 p-3.5 space-y-1.5">
                <div className="text-[11px] uppercase tracking-widest text-muted-foreground font-semibold">
                  Terms &amp; Assumptions
                </div>
                <ul className="text-[12px] text-muted-foreground space-y-1 list-disc list-inside">
                  {proposal.termsAndAssumptions.map((term, idx) => (
                    <li key={idx}>{term}</li>
                  ))}
                </ul>
              </div>
            )}

            {/* Confirmation Banners */}
            {savedDoc && (
              <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-[12.5px]">
                <span className="inline-flex items-center gap-1.5 text-emerald-700 dark:text-emerald-300 font-medium">
                  <CheckCircle2 className="h-4 w-4" /> Saved to Documents: {savedDoc.title}
                </span>
                <Link
                  to="/app/documents/$id"
                  params={{ id: savedDoc.documentId }}
                  onClick={() => onOpenChange(false)}
                  className="inline-flex items-center gap-1 text-primary font-medium hover:underline"
                >
                  Open Document <ArrowUpRight className="h-3.5 w-3.5" />
                </Link>
              </div>
            )}

            {exportedPdf && (
              <div className="rounded-xl border border-border/70 bg-background/70 px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-[12.5px]">
                <span className="text-muted-foreground">
                  Proposal PDF ready: <strong className="text-foreground">{exportedPdf.fileName}</strong>
                </span>
                <a
                  href={exportedPdf.downloadUrl}
                  download={exportedPdf.fileName}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 text-primary font-medium hover:underline"
                >
                  <Download className="h-3.5 w-3.5" /> Download PDF
                </a>
              </div>
            )}

            {/* 1-Click Actions Footer */}
            <DialogFooter className="flex-wrap gap-2 pt-2 border-t border-border/60 sm:justify-between">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  setStep(1);
                  setErrorMsg(null);
                }}
                disabled={isBusy}
                className="rounded-xl text-[12.5px] h-9 gap-1.5"
              >
                <ArrowLeft className="h-3.5 w-3.5" /> Back to Brief
              </Button>

              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={handleSaveToDocuments}
                  disabled={isBusy}
                  className="rounded-xl text-[12.5px] h-9 gap-1.5"
                >
                  {isSavingDoc ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 animate-spin" /> Saving…
                    </>
                  ) : (
                    <>
                      <FilePlus2 className="h-3.5 w-3.5 text-violet" /> Save to Documents
                    </>
                  )}
                </Button>

                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={handleExportPdf}
                  disabled={isBusy}
                  className="rounded-xl text-[12.5px] h-9 gap-1.5"
                >
                  {isExportingPdf ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 animate-spin" /> Exporting PDF…
                    </>
                  ) : (
                    <>
                      <FileText className="h-3.5 w-3.5 text-primary" /> Export Proposal PDF
                    </>
                  )}
                </Button>

                <Button
                  type="button"
                  size="sm"
                  onClick={handleCreateDraftInvoice}
                  disabled={isBusy}
                  className="rounded-xl bg-primary text-primary-foreground text-[12.5px] h-9 gap-1.5 shadow-float"
                >
                  {isCreatingInvoice ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 animate-spin" /> Creating Invoice…
                    </>
                  ) : (
                    <>
                      <Receipt className="h-3.5 w-3.5" /> Create Draft Invoice
                    </>
                  )}
                </Button>
              </div>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
