import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import {
  ArrowRight,
  BarChart3,
  Building2,
  CornerDownLeft,
  FilePlus2,
  Files,
  FileText,
  FolderKanban,
  Loader2,
  Search,
  Sparkles,
  Users,
  X,
} from "lucide-react";
import { cn } from "@/lib/utils";
import {
  searchWorkspaceEntitiesFn,
  type CommandSearchResults,
} from "@/lib/server-functions/command-search";

export interface CommandPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

interface QuickActionEntry {
  id: string;
  label: string;
  description: string;
  route: string;
  keywords: string;
  icon: typeof Users;
  accent?: boolean;
}

interface SelectableItem {
  key: string;
  route: string;
}

export const QUICK_ACTIONS: QuickActionEntry[] = [
  {
    id: "action-clients",
    label: "Go to Clients",
    description: "Browse CRM accounts & 360° Client Hubs",
    route: "/app/clients",
    keywords: "crm accounts contacts companies",
    icon: Users,
  },
  {
    id: "action-new-invoice",
    label: "Create New Invoice",
    description: "Draft and send a new client invoice",
    route: "/app/invoices/new",
    keywords: "billing payment invoice new create",
    icon: FilePlus2,
  },
  {
    id: "action-projects",
    label: "Go to Projects",
    description: "Manage active boards and deliverables",
    route: "/app/projects",
    keywords: "kanban tasks boards sprints",
    icon: FolderKanban,
  },
  {
    id: "action-documents",
    label: "Go to Documents",
    description: "Open workspace specs, proposals & templates",
    route: "/app/documents",
    keywords: "docs files proposals templates",
    icon: Files,
  },
  {
    id: "action-ai",
    label: "Open AI Assistant",
    description: "Ask SILEX AI about revenue, clients & work",
    route: "/app/ai",
    keywords: "assistant gemini copilot chat",
    icon: Sparkles,
    accent: true,
  },
  {
    id: "action-analytics",
    label: "Go to Analytics",
    description: "Inspect revenue trends and cashflow",
    route: "/app/analytics",
    keywords: "reports revenue charts metrics",
    icon: BarChart3,
  },
];

function formatInvoiceMoney(totalCents: number, currency: string): string {
  const code = (currency || "USD").toUpperCase();
  try {
    return new Intl.NumberFormat(undefined, {
      style: "currency",
      currency: code,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format((totalCents || 0) / 100);
  } catch {
    return `${((totalCents || 0) / 100).toFixed(2)} ${code}`;
  }
}

function getStatusBadgeClass(status: string): string {
  const normalized = (status || "").toLowerCase();
  if (normalized === "paid" || normalized === "active" || normalized === "completed") {
    return "border-success/30 bg-success/10 text-success";
  }
  if (normalized === "overdue" || normalized === "void" || normalized === "at_risk") {
    return "border-destructive/30 bg-destructive/10 text-destructive";
  }
  if (normalized === "sent" || normalized === "in_progress" || normalized === "planning") {
    return "border-violet/30 bg-violet/10 text-violet";
  }
  return "border-border bg-muted/60 text-muted-foreground";
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || !(target instanceof HTMLElement)) {
    return false;
  }
  const tag = target.tagName.toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select") {
    return true;
  }
  return target.isContentEditable;
}

export function CommandPalette({ open, onOpenChange }: CommandPaletteProps) {
  const navigate = useNavigate();
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [results, setResults] = useState<CommandSearchResults | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const itemRefs = useRef<Map<number, HTMLButtonElement>>(new Map());
  const requestSeqRef = useRef(0);

  const closePalette = useCallback(() => {
    onOpenChange(false);
  }, [onOpenChange]);

  const navigateTo = useCallback(
    (route: string) => {
      onOpenChange(false);
      navigate({ to: route as any });
    },
    [navigate, onOpenChange],
  );

  // Filter quick actions locally when user enters a query
  const filteredActions = useMemo(() => {
    const trimmed = query.trim().toLowerCase();
    if (!trimmed) return QUICK_ACTIONS;
    return QUICK_ACTIONS.filter(
      (action) =>
        action.label.toLowerCase().includes(trimmed) ||
        action.description.toLowerCase().includes(trimmed) ||
        action.keywords.toLowerCase().includes(trimmed),
    );
  }, [query]);

  // Flatten selectable items in exact visual order for ArrowUp/ArrowDown/Enter navigation
  const selectableItems = useMemo<SelectableItem[]>(() => {
    const list: SelectableItem[] = [];
    for (const action of filteredActions) {
      list.push({ key: action.id, route: action.route });
    }
    if (results) {
      for (const client of results.clients) {
        list.push({ key: `client-${client.id}`, route: client.route });
      }
      for (const invoice of results.invoices) {
        list.push({ key: `invoice-${invoice.id}`, route: invoice.route });
      }
      for (const project of results.projects) {
        list.push({ key: `project-${project.id}`, route: project.route });
      }
      for (const doc of results.documents) {
        list.push({ key: `doc-${doc.id}`, route: doc.route });
      }
    }
    return list;
  }, [filteredActions, results]);

  const keyToIndex = useMemo(() => {
    const map = new Map<string, number>();
    selectableItems.forEach((item, idx) => map.set(item.key, idx));
    return map;
  }, [selectableItems]);

  // Global Ctrl+K / Cmd+K and Escape listener
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const isCmdOrCtrlK =
        (e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "k";

      if (isCmdOrCtrlK) {
        e.preventDefault();
        onOpenChange(!open);
        return;
      }

      if (!open) {
        // Ignore non-modifier typing inside inputs/textareas when closed
        if (isEditableTarget(e.target)) {
          return;
        }
        return;
      }

      if (e.key === "Escape") {
        e.preventDefault();
        closePalette();
      }
    };

    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [open, onOpenChange, closePalette]);

  // Focus input & reset state when opening/closing
  useEffect(() => {
    if (open) {
      setActiveIndex(0);
      const focusTimer = setTimeout(() => {
        inputRef.current?.focus();
      }, 10);
      return () => clearTimeout(focusTimer);
    } else {
      requestSeqRef.current += 1;
      setQuery("");
      setResults(null);
      setError(null);
      setLoading(false);
      setActiveIndex(0);
    }
  }, [open]);

  // Debounced workspace search (~200ms, immediate on initial empty open)
  useEffect(() => {
    if (!open) return;

    const trimmed = query.trim();
    const seq = ++requestSeqRef.current;
    const delayMs = trimmed.length === 0 ? 0 : 200;

    setLoading(true);
    setError(null);

    const timer = setTimeout(async () => {
      try {
        const res = await searchWorkspaceEntitiesFn({
          data: { query: trimmed },
        });
        if (requestSeqRef.current === seq) {
          setResults(res);
          setActiveIndex(0);
        }
      } catch (err) {
        if (requestSeqRef.current === seq) {
          console.error("[SILEX Command Palette Search Error]", err);
          setError(
            err instanceof Error
              ? err.message
              : "Unable to search workspace right now.",
          );
        }
      } finally {
        if (requestSeqRef.current === seq) {
          setLoading(false);
        }
      }
    }, delayMs);

    return () => clearTimeout(timer);
  }, [open, query]);

  // Keep active index bounded and scrolled into view
  useEffect(() => {
    if (selectableItems.length === 0) {
      setActiveIndex(0);
      return;
    }
    if (activeIndex >= selectableItems.length) {
      setActiveIndex(0);
      return;
    }
    const activeEl = itemRefs.current.get(activeIndex);
    activeEl?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, selectableItems.length]);

  const handleModalKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (selectableItems.length === 0) return;

    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIndex((prev) => (prev + 1) % selectableItems.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIndex(
        (prev) => (prev - 1 + selectableItems.length) % selectableItems.length,
      );
    } else if (e.key === "Enter") {
      e.preventDefault();
      const target = selectableItems[activeIndex];
      if (target) {
        navigateTo(target.route);
      }
    }
  };

  if (!open) {
    return null;
  }

  const totalLiveResults = results
    ? results.clients.length +
      results.invoices.length +
      results.projects.length +
      results.documents.length
    : 0;

  const isMac =
    typeof navigator !== "undefined" &&
    /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent || "");
  const shortcutLabel = isMac ? "⌘K" : "Ctrl+K";

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center px-4 pt-[10vh] sm:pt-[12vh]"
      role="dialog"
      aria-modal="true"
      aria-label="Global Command Palette"
      onKeyDown={handleModalKeyDown}
    >
      {/* Backdrop */}
      <div
        className="fixed inset-0 bg-background/60 backdrop-blur-md transition-opacity"
        onClick={closePalette}
        aria-hidden="true"
      />

      {/* Modal surface */}
      <div className="relative z-10 w-full max-w-2xl overflow-hidden rounded-2xl border border-border/80 bg-card/95 text-card-foreground shadow-float-lg backdrop-blur-xl">
        {/* Search Input Header */}
        <div className="flex items-center gap-3 border-b border-border/70 px-4 py-3.5">
          <Search className="h-4 w-4 shrink-0 text-muted-foreground" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search clients, invoices, projects, documents or jump to..."
            aria-label="Search workspace entities and actions"
            className="flex-1 bg-transparent text-[14px] text-foreground placeholder:text-muted-foreground focus:outline-none"
          />
          {loading && (
            <Loader2
              className="h-4 w-4 shrink-0 animate-spin text-violet"
              aria-label="Searching"
            />
          )}
          <button
            type="button"
            onClick={closePalette}
            aria-label="Close command palette"
            className="grid h-7 w-7 place-items-center rounded-lg border border-border/70 bg-background/60 text-muted-foreground hover:text-foreground transition"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>

        {/* Scrollable Results Body */}
        <div className="max-h-[60vh] overflow-y-auto px-2 py-2 space-y-3">
          {error && (
            <div className="mx-2 rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2.5 text-[12px] text-destructive">
              {error}
            </div>
          )}

          {/* Quick Actions */}
          {filteredActions.length > 0 && (
            <div>
              <div className="px-3 py-1.5 text-[10px] font-semibold uppercase tracking-widest text-muted-foreground">
                Quick Actions
              </div>
              <div className="space-y-0.5">
                {filteredActions.map((action) => {
                  const idx = keyToIndex.get(action.id) ?? -1;
                  const active = idx === activeIndex;
                  const Icon = action.icon;
                  return (
                    <button
                      key={action.id}
                      ref={(el) => {
                        if (el && idx >= 0) itemRefs.current.set(idx, el);
                      }}
                      type="button"
                      onMouseEnter={() => idx >= 0 && setActiveIndex(idx)}
                      onClick={() => navigateTo(action.route)}
                      className={cn(
                        "flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left transition",
                        active
                          ? "bg-violet/12 text-foreground ring-1 ring-violet/30"
                          : "text-foreground/85 hover:bg-muted/60",
                      )}
                    >
                      <span
                        className={cn(
                          "grid h-8 w-8 shrink-0 place-items-center rounded-lg border border-border/70 bg-background/80",
                          action.accent && "border-violet/30 bg-violet/10 text-violet",
                        )}
                      >
                        <Icon className="h-4 w-4" />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[13px] font-medium">
                          {action.label}
                        </span>
                        <span className="block truncate text-[11px] text-muted-foreground">
                          {action.description}
                        </span>
                      </span>
                      <ArrowRight
                        className={cn(
                          "h-3.5 w-3.5 shrink-0 transition",
                          active ? "text-violet opacity-100" : "opacity-0",
                        )}
                      />
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Live / Recent Grouped Workspace Results */}
          {results && totalLiveResults > 0 && (
            <>
              {/* Clients */}
              {results.clients.length > 0 && (
                <div>
                  <div className="px-3 py-1.5 text-[10px] font-semibold uppercase tracking-widest text-muted-foreground">
                    {results.isFiltered ? "Clients" : "Recent Clients"}
                  </div>
                  <div className="space-y-0.5">
                    {results.clients.map((client) => {
                      const key = `client-${client.id}`;
                      const idx = keyToIndex.get(key) ?? -1;
                      const active = idx === activeIndex;
                      return (
                        <button
                          key={key}
                          ref={(el) => {
                            if (el && idx >= 0) itemRefs.current.set(idx, el);
                          }}
                          type="button"
                          onMouseEnter={() => idx >= 0 && setActiveIndex(idx)}
                          onClick={() => navigateTo(client.route)}
                          className={cn(
                            "flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left transition",
                            active
                              ? "bg-violet/12 text-foreground ring-1 ring-violet/30"
                              : "text-foreground/85 hover:bg-muted/60",
                          )}
                        >
                          <span className="grid h-8 w-8 shrink-0 place-items-center rounded-lg border border-border/70 bg-background/80 text-muted-foreground">
                            <Building2 className="h-4 w-4" />
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-[13px] font-medium">
                              {client.companyName}
                            </span>
                            <span className="block truncate text-[11px] text-muted-foreground">
                              {client.contactName
                                ? `${client.contactName} · ${client.status}`
                                : `Status: ${client.status}`}
                            </span>
                          </span>
                          <span className="shrink-0 rounded-full border border-violet/30 bg-violet/10 px-2 py-0.5 text-[10px] font-medium text-violet">
                            360° Hub
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Invoices */}
              {results.invoices.length > 0 && (
                <div>
                  <div className="px-3 py-1.5 text-[10px] font-semibold uppercase tracking-widest text-muted-foreground">
                    {results.isFiltered ? "Invoices" : "Recent Invoices"}
                  </div>
                  <div className="space-y-0.5">
                    {results.invoices.map((invoice) => {
                      const key = `invoice-${invoice.id}`;
                      const idx = keyToIndex.get(key) ?? -1;
                      const active = idx === activeIndex;
                      return (
                        <button
                          key={key}
                          ref={(el) => {
                            if (el && idx >= 0) itemRefs.current.set(idx, el);
                          }}
                          type="button"
                          onMouseEnter={() => idx >= 0 && setActiveIndex(idx)}
                          onClick={() => navigateTo(invoice.route)}
                          className={cn(
                            "flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left transition",
                            active
                              ? "bg-violet/12 text-foreground ring-1 ring-violet/30"
                              : "text-foreground/85 hover:bg-muted/60",
                          )}
                        >
                          <span className="grid h-8 w-8 shrink-0 place-items-center rounded-lg border border-border/70 bg-background/80 text-muted-foreground">
                            <FileText className="h-4 w-4" />
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-[13px] font-medium">
                              Invoice {invoice.invoiceNumber}
                            </span>
                            <span className="block truncate text-[11px] text-muted-foreground font-mono">
                              {formatInvoiceMoney(invoice.totalCents, invoice.currency)}
                            </span>
                          </span>
                          <span
                            className={cn(
                              "shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-medium capitalize",
                              getStatusBadgeClass(invoice.status),
                            )}
                          >
                            {invoice.status}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Projects */}
              {results.projects.length > 0 && (
                <div>
                  <div className="px-3 py-1.5 text-[10px] font-semibold uppercase tracking-widest text-muted-foreground">
                    {results.isFiltered ? "Projects" : "Recent Projects"}
                  </div>
                  <div className="space-y-0.5">
                    {results.projects.map((project) => {
                      const key = `project-${project.id}`;
                      const idx = keyToIndex.get(key) ?? -1;
                      const active = idx === activeIndex;
                      return (
                        <button
                          key={key}
                          ref={(el) => {
                            if (el && idx >= 0) itemRefs.current.set(idx, el);
                          }}
                          type="button"
                          onMouseEnter={() => idx >= 0 && setActiveIndex(idx)}
                          onClick={() => navigateTo(project.route)}
                          className={cn(
                            "flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left transition",
                            active
                              ? "bg-violet/12 text-foreground ring-1 ring-violet/30"
                              : "text-foreground/85 hover:bg-muted/60",
                          )}
                        >
                          <span className="grid h-8 w-8 shrink-0 place-items-center rounded-lg border border-border/70 bg-background/80 text-muted-foreground">
                            <FolderKanban className="h-4 w-4" />
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-[13px] font-medium">
                              {project.name}
                            </span>
                            <span className="block truncate text-[11px] text-muted-foreground">
                              {project.clientId ? "Linked Client Hub" : "Workspace Project"}
                            </span>
                          </span>
                          <span
                            className={cn(
                              "shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-medium capitalize",
                              getStatusBadgeClass(project.status),
                            )}
                          >
                            {project.status.replace(/_/g, " ")}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Documents */}
              {results.documents.length > 0 && (
                <div>
                  <div className="px-3 py-1.5 text-[10px] font-semibold uppercase tracking-widest text-muted-foreground">
                    {results.isFiltered ? "Documents" : "Recent Documents"}
                  </div>
                  <div className="space-y-0.5">
                    {results.documents.map((doc) => {
                      const key = `doc-${doc.id}`;
                      const idx = keyToIndex.get(key) ?? -1;
                      const active = idx === activeIndex;
                      return (
                        <button
                          key={key}
                          ref={(el) => {
                            if (el && idx >= 0) itemRefs.current.set(idx, el);
                          }}
                          type="button"
                          onMouseEnter={() => idx >= 0 && setActiveIndex(idx)}
                          onClick={() => navigateTo(doc.route)}
                          className={cn(
                            "flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left transition",
                            active
                              ? "bg-violet/12 text-foreground ring-1 ring-violet/30"
                              : "text-foreground/85 hover:bg-muted/60",
                          )}
                        >
                          <span className="grid h-8 w-8 shrink-0 place-items-center rounded-lg border border-border/70 bg-background/80 text-muted-foreground">
                            <Files className="h-4 w-4" />
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-[13px] font-medium">
                              {doc.title}
                            </span>
                            <span className="block truncate text-[11px] text-muted-foreground">
                              {doc.type === "template" ? "Reusable Template" : "Workspace Document"}
                            </span>
                          </span>
                          <span className="shrink-0 rounded-full border border-border bg-muted/60 px-2 py-0.5 text-[10px] font-medium capitalize text-muted-foreground">
                            {doc.type}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </>
          )}

          {/* Empty state when searching */}
          {!loading &&
            !error &&
            query.trim().length >= 2 &&
            filteredActions.length === 0 &&
            totalLiveResults === 0 && (
              <div className="py-10 text-center">
                <p className="text-[13px] font-medium text-foreground">
                  No matching workspace records for "{query.trim()}"
                </p>
                <p className="mt-1 text-[12px] text-muted-foreground">
                  Try searching by client name, invoice number, project title, or document name.
                </p>
              </div>
            )}
        </div>

        {/* Footer keyboard hints */}
        <div className="flex items-center justify-between border-t border-border/70 bg-background/50 px-4 py-2 text-[11px] text-muted-foreground">
          <div className="flex items-center gap-3">
            <span className="inline-flex items-center gap-1">
              <kbd className="rounded border border-border bg-card px-1.5 py-0.5 font-mono text-[10px]">
                ↑↓
              </kbd>
              Navigate
            </span>
            <span className="inline-flex items-center gap-1">
              <kbd className="inline-flex items-center rounded border border-border bg-card px-1.5 py-0.5 font-mono text-[10px]">
                <CornerDownLeft className="h-2.5 w-2.5" />
              </kbd>
              Open
            </span>
            <span className="inline-flex items-center gap-1">
              <kbd className="rounded border border-border bg-card px-1.5 py-0.5 font-mono text-[10px]">
                Esc
              </kbd>
              Close
            </span>
          </div>
          <span className="font-mono text-[10px]">{shortcutLabel}</span>
        </div>
      </div>
    </div>
  );
}
