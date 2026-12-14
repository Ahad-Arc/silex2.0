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
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Copy,
  FileText,
  Loader2,
  RefreshCw,
  Sparkles,
} from "lucide-react";
import { toast } from "sonner";
import type { DocumentSummaryData } from "@/lib/server-functions/document-summary";

export function formatDocumentSummaryForClipboard(
  documentTitle: string,
  summary: DocumentSummaryData,
): string {
  const lines: string[] = [
    `# AI Summary: ${documentTitle}`,
    "",
    "## Overview",
    summary.summary,
  ];

  if (summary.keyPoints.length > 0) {
    lines.push("", "## Key Takeaways");
    for (const kp of summary.keyPoints) {
      lines.push(`- ${kp}`);
    }
  }

  if (summary.actionItems.length > 0) {
    lines.push("", "## Action Items");
    for (const item of summary.actionItems) {
      lines.push(`- [ ] ${item}`);
    }
  }

  if (summary.highlights.length > 0) {
    lines.push("", `Highlights: ${summary.highlights.join(", ")}`);
  }

  return lines.join("\n");
}

interface DocumentSummaryContentProps {
  documentTitle: string;
  isLoading: boolean;
  errorMsg: string | null;
  binaryNotice?: string;
  summary: DocumentSummaryData | null;
  onRetry?: () => void;
  compact?: boolean;
}

export function DocumentSummaryContent({
  documentTitle,
  isLoading,
  errorMsg,
  binaryNotice,
  summary,
  onRetry,
  compact = false,
}: DocumentSummaryContentProps) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    if (!summary) return;
    const text = formatDocumentSummaryForClipboard(documentTitle, summary);
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      toast.success("Summary copied to clipboard");
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error("Unable to access clipboard.");
    }
  };

  if (isLoading) {
    return (
      <div className="flex items-center gap-2.5 py-6 text-[13px] text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin text-violet shrink-0" />
        <span>Summarizing document...</span>
      </div>
    );
  }

  return (
    <div className="space-y-3.5">
      {errorMsg && (
        <div className="rounded-xl border border-destructive/40 bg-destructive/10 px-3.5 py-2.5 text-[12.5px] text-destructive flex items-start gap-2">
          <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
          <div className="flex-1 space-y-1.5">
            <div>{errorMsg}</div>
            {onRetry && (
              <button
                type="button"
                onClick={onRetry}
                className="inline-flex items-center gap-1 text-[11.5px] font-medium underline hover:opacity-80"
              >
                <RefreshCw className="h-3 w-3" /> Retry
              </button>
            )}
          </div>
        </div>
      )}

      {(binaryNotice || summary?.binaryNotice) && (
        <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11.5px] text-amber-800 dark:text-amber-200 leading-relaxed">
          {summary?.binaryNotice || binaryNotice}
        </div>
      )}

      {summary && (
        <div className="space-y-3.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] uppercase tracking-widest text-muted-foreground font-semibold">
              Overview
            </span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={handleCopy}
              className="h-7 rounded-lg px-2.5 text-[11px] gap-1"
            >
              {copied ? (
                <>
                  <Check className="h-3 w-3 text-success" /> Copied
                </>
              ) : (
                <>
                  <Copy className="h-3 w-3" /> Copy Summary
                </>
              )}
            </Button>
          </div>

          <p className={`${compact ? "text-[12.5px]" : "text-[13.5px]"} leading-relaxed text-foreground`}>
            {summary.summary}
          </p>

          {summary.keyPoints.length > 0 && (
            <div className="pt-2 border-t border-border/50 space-y-1.5">
              <div className="text-[11px] uppercase tracking-widest text-muted-foreground font-semibold">
                Key Takeaways
              </div>
              <ul className="space-y-1.5 text-[12.5px] text-foreground/90">
                {summary.keyPoints.map((pt, idx) => (
                  <li key={idx} className="flex items-start gap-2">
                    <span className="mt-1.5 h-1.5 w-1.5 rounded-full bg-violet shrink-0" />
                    <span>{pt}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {summary.actionItems.length > 0 && (
            <div className="pt-2 border-t border-border/50 space-y-1.5">
              <div className="text-[11px] uppercase tracking-widest text-muted-foreground font-semibold">
                Action Items
              </div>
              <ul className="space-y-1.5 text-[12.5px] text-foreground/90">
                {summary.actionItems.map((act, idx) => (
                  <li key={idx} className="flex items-start gap-2">
                    <CheckCircle2 className="h-3.5 w-3.5 text-primary shrink-0 mt-0.5" />
                    <span>{act}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {summary.highlights.length > 0 && (
            <div className="pt-2 border-t border-border/50 space-y-1.5">
              <div className="text-[11px] uppercase tracking-widest text-muted-foreground font-semibold">
                Highlights
              </div>
              <div className="flex flex-wrap gap-1.5">
                {summary.highlights.map((tag, idx) => (
                  <span
                    key={idx}
                    className="inline-flex rounded-full border border-border/70 bg-muted/60 px-2.5 py-0.5 text-[11px] text-foreground/85"
                  >
                    {tag}
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

interface DocumentSummaryModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  documentTitle: string;
  isLoading: boolean;
  errorMsg: string | null;
  binaryNotice?: string;
  summary: DocumentSummaryData | null;
  onRegenerate: () => void;
}

export function DocumentSummaryModal({
  open,
  onOpenChange,
  documentTitle,
  isLoading,
  errorMsg,
  binaryNotice,
  summary,
  onRegenerate,
}: DocumentSummaryModalProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[580px] rounded-3xl border border-border bg-card p-6 shadow-2xl max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="text-lg font-display flex items-center gap-2">
            <span className="grid h-7 w-7 place-items-center rounded-lg bg-gradient-to-br from-primary to-violet text-primary-foreground">
              <Sparkles className="h-3.5 w-3.5" />
            </span>
            <span className="truncate">AI Document Summary</span>
          </DialogTitle>
          <DialogDescription className="text-[12.5px] text-muted-foreground flex items-center gap-1.5 truncate">
            <FileText className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">{documentTitle}</span>
          </DialogDescription>
        </DialogHeader>

        <DocumentSummaryContent
          documentTitle={documentTitle}
          isLoading={isLoading}
          errorMsg={errorMsg}
          binaryNotice={binaryNotice}
          summary={summary}
          onRetry={onRegenerate}
        />

        <DialogFooter className="gap-2 pt-2 border-t border-border/60">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onRegenerate}
            disabled={isLoading}
            className="rounded-xl text-[12.5px] h-8 gap-1.5"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${isLoading ? "animate-spin" : ""}`} />
            Regenerate
          </Button>
          <Button
            type="button"
            size="sm"
            onClick={() => onOpenChange(false)}
            className="rounded-xl text-[12.5px] h-8"
          >
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
