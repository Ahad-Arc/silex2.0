import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useState, useEffect, useRef } from "react";
import {
  Mail,
  Phone,
  Globe,
  MapPin,
  MoreHorizontal,
  Plus,
  FileText,
  MessageSquare,
  Sparkles,
  Download,
  Loader2,
  Edit,
  Trash2,
  Pin,
  PinOff,
  FolderKanban,
  ArrowUpRight,
  AlertCircle,
  User,
  Star,
  ChevronDown,
  ChevronUp,
  CreditCard,
  Clock,
  UploadCloud,
  CheckCircle2,
  ChevronRight,
} from "lucide-react";
import { toast } from "sonner";
import {
  deleteClientFn,
  createClientNoteFn,
  togglePinClientNoteFn,
  deleteClientNoteFn,
  setPrimaryClientContactFn,
  deleteClientContactFn,
} from "@/lib/server-functions/crm";
import {
  getClientHubDataFn,
  generateClientAiBriefFn,
  createClientDocumentUploadUrlFn,
  type ClientHubData,
  type ClientAiBrief,
} from "@/lib/server-functions/client-hub";
import { exportInvoicePdfFn } from "@/lib/server-functions/invoice-export";
import {
  uploadAttachmentFn,
  getAttachmentDownloadUrlFn,
  deleteAttachmentFn,
} from "@/lib/server-functions/documents";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";
import {
  MAX_DOCUMENT_ATTACHMENT_SIZE_BYTES,
  PROHIBITED_FILE_EXTENSIONS,
} from "@/lib/storage/types";
import { EditClientModal } from "@/components/crm/edit-client-modal";
import { ContactModal } from "@/components/crm/contact-modal";
import { ClientProjectModal } from "@/components/crm/client-project-modal";
import { ClientProposalModal } from "@/components/crm/client-proposal-modal";
import { cleanErrorMessage } from "@/lib/error-utils";
import { normalizeWebsiteUrl } from "@/lib/url-utils";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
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
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Checkbox } from "@/components/ui/checkbox";

export const Route = createFileRoute("/app/clients/$id")({
  head: ({ params }) => ({
    meta: [
      { title: "Client 360° Hub — SILEX" },
      {
        name: "description",
        content: `Client 360° Hub, projects, invoices, documents, and AI brief for client ${params.id}.`,
      },
    ],
  }),
  component: ClientDetail,
});

type HubTab = "overview" | "projects" | "invoices" | "documents";

function formatCurrency(cents: number, currency: string = "USD") {
  const amount = (cents || 0) / 100;
  try {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: currency || "USD",
      maximumFractionDigits: cents % 100 === 0 ? 0 : 2,
    }).format(amount);
  } catch {
    return `$${amount.toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
  }
}

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function safeHrefWebsite(rawWebsite: string | null | undefined): string | null {
  if (!rawWebsite || !rawWebsite.trim()) return null;
  try {
    return normalizeWebsiteUrl(rawWebsite);
  } catch {
    return null;
  }
}

const statusToneMap: Record<string, string> = {
  Active: "bg-success/10 text-success",
  Lead: "bg-violet/10 text-violet",
  Overdue: "bg-destructive/10 text-destructive",
  Paused: "bg-muted text-muted-foreground",
  active: "bg-success/10 text-success",
  in_progress: "bg-primary/10 text-primary",
  planning: "bg-violet/10 text-violet",
  completed: "bg-success/10 text-success",
  Closed: "bg-success/10 text-success",
  on_hold: "bg-warning/15 text-warning",
  draft: "bg-muted text-muted-foreground",
  paid: "bg-success/10 text-success",
  Paid: "bg-success/10 text-success",
  sent: "bg-primary/10 text-primary",
  Sent: "bg-primary/10 text-primary",
  partial: "bg-warning/15 text-warning",
  overdue: "bg-destructive/10 text-destructive",
  cancelled: "bg-muted text-muted-foreground",
};

const healthToneMap: Record<string, string> = {
  Healthy: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30",
  "Needs Attention": "bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30",
  "At Risk": "bg-destructive/15 text-destructive border-destructive/30",
};

function ClientDetail() {
  const { id } = Route.useParams();
  const navigate = useNavigate();

  const [realClientData, setRealClientData] = useState<ClientHubData | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<HubTab>("overview");

  // AI Brief State
  const [isBriefExpanded, setIsBriefExpanded] = useState<boolean>(true);
  const [isGeneratingBrief, setIsGeneratingBrief] = useState<boolean>(false);
  const [aiBrief, setAiBrief] = useState<ClientAiBrief | null>(null);
  const [aiBriefError, setAiBriefError] = useState<string | null>(null);

  // Modals
  const [isEditModalOpen, setIsEditModalOpen] = useState(false);
  const [isNewProjectModalOpen, setIsNewProjectModalOpen] = useState(false);
  const [isProposalModalOpen, setIsProposalModalOpen] = useState(false);

  // Delete Client Dialog
  const [isDeleteClientOpen, setIsDeleteClientOpen] = useState(false);
  const [isDeletingClient, setIsDeletingClient] = useState(false);

  // Note Compose & Delete
  const [isAddingNote, setIsAddingNote] = useState(false);
  const [newNoteContent, setNewNoteContent] = useState("");
  const [newNotePinned, setNewNotePinned] = useState(false);
  const [isSubmittingNote, setIsSubmittingNote] = useState(false);
  const [noteToDelete, setNoteToDelete] = useState<any | null>(null);
  const [isDeletingNote, setIsDeletingNote] = useState(false);

  // Key Contacts Modal & Actions
  const [isContactModalOpen, setIsContactModalOpen] = useState(false);
  const [editingContact, setEditingContact] = useState<any | null>(null);
  const [contactToDelete, setContactToDelete] = useState<any | null>(null);
  const [isDeletingContact, setIsDeletingContact] = useState(false);

  // Documents Upload & Download State
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [isUploadingDoc, setIsUploadingDoc] = useState(false);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [exportingInvoiceId, setExportingInvoiceId] = useState<string | null>(null);
  const [attachmentToDelete, setAttachmentToDelete] = useState<any | null>(null);
  const [isDeletingAttachment, setIsDeletingAttachment] = useState(false);

  const loadClientDetail = async () => {
    try {
      setIsLoading(true);
      setLoadError(null);
      const res = await getClientHubDataFn({ data: { clientId: id } });
      if (res && res.client) {
        setRealClientData(res);
      } else {
        setRealClientData(null);
        setLoadError("Client not found or access denied.");
      }
    } catch (err: unknown) {
      setRealClientData(null);
      setLoadError(cleanErrorMessage(err, "Failed to load Client 360° Hub."));
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    if (id) {
      setAiBrief(null);
      setAiBriefError(null);
      loadClientDetail();
    } else {
      setIsLoading(false);
    }
  }, [id]);

  // Client Update Handler
  const handleClientUpdated = (updatedClient: any) => {
    setRealClientData((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        client: {
          ...prev.client,
          ...updatedClient,
        },
      };
    });
  };

  // Client Deletion Handler
  const handleDeleteClient = async () => {
    if (!id) return;
    try {
      setIsDeletingClient(true);
      await deleteClientFn({ data: { clientId: id } });
      toast.success("Client deleted successfully");
      setIsDeleteClientOpen(false);
      navigate({ to: "/app/clients" });
    } catch (err) {
      toast.error(cleanErrorMessage(err, "Failed to delete client"));
    } finally {
      setIsDeletingClient(false);
    }
  };

  // AI Brief Handler
  const handleGenerateAiBrief = async () => {
    if (!id) return;
    try {
      setIsGeneratingBrief(true);
      setAiBriefError(null);
      setIsBriefExpanded(true);
      const res = await generateClientAiBriefFn({ data: { clientId: id } });
      if (res.available && res.brief) {
        setAiBrief(res.brief);
        toast.success("Client AI Brief generated");
      } else {
        const msg =
          res.message ||
          "Zenith AI Brief is currently unavailable. Please verify GEMINI_API_KEY configuration.";
        setAiBriefError(msg);
        toast.info(msg);
      }
    } catch (err) {
      const msg = cleanErrorMessage(err, "Unable to generate AI client brief.");
      setAiBriefError(msg);
      toast.error(msg);
    } finally {
      setIsGeneratingBrief(false);
    }
  };

  // Note Creation Handler
  const handleCreateNote = async (e: React.FormEvent) => {
    e.preventDefault();
    const content = newNoteContent.trim();
    if (!content) {
      toast.error("Note content cannot be empty.");
      return;
    }

    try {
      setIsSubmittingNote(true);
      const res = await createClientNoteFn({
        data: {
          clientId: id,
          content,
          isPinned: newNotePinned,
        },
      });

      if (res && res.note) {
        toast.success("Note added successfully");
        setRealClientData((prev) => {
          if (!prev) return prev;
          const updatedNotes = [res.note, ...(prev.notes || [])].sort((a, b) => {
            if (a.isPinned !== b.isPinned) {
              return a.isPinned ? -1 : 1;
            }
            return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
          });
          return {
            ...prev,
            notes: updatedNotes,
          };
        });
        setNewNoteContent("");
        setNewNotePinned(false);
        setIsAddingNote(false);
      }
    } catch (err) {
      toast.error(cleanErrorMessage(err, "Failed to create note."));
    } finally {
      setIsSubmittingNote(false);
    }
  };

  // Toggle Pin Note Handler
  const handleTogglePinNote = async (note: any) => {
    try {
      const res = await togglePinClientNoteFn({
        data: {
          noteId: note.id,
          clientId: id,
          isPinned: !note.isPinned,
        },
      });

      if (res && res.note) {
        toast.success(res.note.isPinned ? "Note pinned to top" : "Note unpinned");
        setRealClientData((prev) => {
          if (!prev) return prev;
          const updatedNotes = (prev.notes || [])
            .map((n) => (n.id === res.note.id ? res.note : n))
            .sort((a, b) => {
              if (a.isPinned !== b.isPinned) {
                return a.isPinned ? -1 : 1;
              }
              return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
            });
          return {
            ...prev,
            notes: updatedNotes,
          };
        });
      }
    } catch (err) {
      toast.error(cleanErrorMessage(err, "Failed to toggle note pin."));
    }
  };

  // Delete Note Handler
  const handleDeleteNote = async () => {
    if (!noteToDelete) return;
    try {
      setIsDeletingNote(true);
      await deleteClientNoteFn({
        data: {
          noteId: noteToDelete.id,
          clientId: id,
        },
      });

      toast.success("Note deleted");
      setRealClientData((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          notes: (prev.notes || []).filter((n) => n.id !== noteToDelete.id),
        };
      });
      setNoteToDelete(null);
    } catch (err) {
      toast.error(cleanErrorMessage(err, "Failed to delete note."));
    } finally {
      setIsDeletingNote(false);
    }
  };

  // Contact Handlers
  const handleOpenAddContact = () => {
    setEditingContact(null);
    setIsContactModalOpen(true);
  };

  const handleOpenEditContact = (contact: any) => {
    setEditingContact(contact);
    setIsContactModalOpen(true);
  };

  const handleSetPrimaryContact = async (contact: any) => {
    if (!id || !contact.id) return;
    try {
      await setPrimaryClientContactFn({
        data: {
          clientId: id,
          contactId: contact.id,
        },
      });
      toast.success(`${contact.firstName} set as primary contact`);
      await loadClientDetail();
    } catch (err) {
      toast.error(cleanErrorMessage(err, "Failed to set primary contact."));
    }
  };

  const handleDeleteContact = async () => {
    if (!id || !contactToDelete) return;
    try {
      setIsDeletingContact(true);
      await deleteClientContactFn({
        data: {
          clientId: id,
          contactId: contactToDelete.id,
        },
      });
      toast.success("Contact deleted");
      setContactToDelete(null);
      await loadClientDetail();
    } catch (err) {
      toast.error(cleanErrorMessage(err, "Failed to delete contact."));
    } finally {
      setIsDeletingContact(false);
    }
  };

  // Document Upload Handler (uploads physical file to `silex-documents` & records DB attachment)
  const handleClientFileSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || !id) return;

    const lowerName = file.name.toLowerCase();
    for (const ext of PROHIBITED_FILE_EXTENSIONS) {
      if (lowerName.endsWith(ext)) {
        toast.error(`Executable file type "${ext}" is not permitted for security.`);
        return;
      }
    }

    if (file.size <= 0) {
      toast.error("Cannot upload an empty file (0 bytes).");
      return;
    }

    if (file.size > MAX_DOCUMENT_ATTACHMENT_SIZE_BYTES) {
      toast.error("File exceeds maximum allowed size of 25MB.");
      return;
    }

    try {
      setIsUploadingDoc(true);
      const mimeType = file.type || "application/octet-stream";

      const signed = await createClientDocumentUploadUrlFn({
        data: {
          clientId: id,
          fileName: file.name,
          fileSizeBytes: file.size,
          mimeType,
        },
      });

      if (signed.mode === "supabase") {
        if (!signed.success || !signed.token) {
          throw new Error(
            signed.error || "Failed to initialize signed upload URL for silex-documents.",
          );
        }

        const supabase = getSupabaseBrowserClient();
        const { error: uploadErr } = await supabase.storage
          .from(signed.bucket)
          .uploadToSignedUrl(signed.storagePath, signed.token, file, {
            contentType: mimeType,
          });

        if (uploadErr) {
          throw new Error(`Storage upload failed: ${uploadErr.message}`);
        }
      }

      await uploadAttachmentFn({
        data: {
          fileName: signed.cleanFileName,
          fileSizeBytes: file.size,
          mimeType,
          storagePath: signed.storagePath,
          attachedToType: "client",
          attachedToId: id,
        },
      });

      toast.success(`Uploaded "${signed.cleanFileName}" to client hub`);
      await loadClientDetail();
    } catch (err) {
      toast.error(cleanErrorMessage(err, "Failed to upload document."));
    } finally {
      setIsUploadingDoc(false);
    }
  };

  const handleDownloadAttachment = async (att: { id: string; fileName: string }) => {
    try {
      setDownloadingId(att.id);
      const res = await getAttachmentDownloadUrlFn({ data: { attachmentId: att.id } });
      if (res.isAvailable && res.downloadUrl) {
        window.open(res.downloadUrl, "_blank", "noopener,noreferrer");
      } else {
        toast.info(
          res.notice ||
            "Signed download URL is unavailable because cloud storage is in metadata-only mode.",
        );
      }
    } catch (err) {
      toast.error(cleanErrorMessage(err, "Failed to generate download link."));
    } finally {
      setDownloadingId(null);
    }
  };

  const handleExportInvoicePdf = async (
    e: React.MouseEvent,
    inv: { id: string; invoiceNumber: string },
  ) => {
    e.preventDefault();
    e.stopPropagation();
    try {
      setExportingInvoiceId(inv.id);
      const res = await exportInvoicePdfFn({ data: { invoiceId: inv.id } });
      const anchor = document.createElement("a");
      anchor.href = res.downloadUrl;
      anchor.download = res.fileName;
      anchor.target = "_blank";
      anchor.rel = "noopener noreferrer";
      document.body.appendChild(anchor);
      anchor.click();
      document.body.removeChild(anchor);
      toast.success(`Exported ${res.fileName}`);
    } catch (err) {
      toast.error(cleanErrorMessage(err, `Failed to export PDF for ${inv.invoiceNumber}.`));
    } finally {
      setExportingInvoiceId(null);
    }
  };

  const handleDeleteAttachment = async () => {
    if (!attachmentToDelete) return;
    try {
      setIsDeletingAttachment(true);
      await deleteAttachmentFn({ data: { attachmentId: attachmentToDelete.id } });
      toast.success(`Removed "${attachmentToDelete.fileName}"`);
      setAttachmentToDelete(null);
      await loadClientDetail();
    } catch (err) {
      toast.error(cleanErrorMessage(err, "Failed to remove document."));
    } finally {
      setIsDeletingAttachment(false);
    }
  };

  const client = realClientData?.client;
  const contacts = realClientData?.contacts || [];
  const notes = realClientData?.notes || [];
  const invoices = realClientData?.invoices || [];
  const payments = realClientData?.payments || [];
  const projects = realClientData?.projects || [];
  const linkedDocs = realClientData?.documents || [];
  const attachments = realClientData?.attachments || [];
  const timeline = realClientData?.timeline || [];
  const metrics = realClientData?.metrics || {
    totalBilled: 0,
    totalPaid: 0,
    outstandingBalance: 0,
    activeProjectsCount: 0,
    completedProjectsCount: 0,
    documentsCount: 0,
  };

  const clientName = client?.companyName || "Client Profile";
  const primaryContact = contacts.find((c: any) => c.isPrimary) || contacts[0];
  const primaryContactName = primaryContact
    ? `${primaryContact.firstName} ${primaryContact.lastName}`.trim()
    : null;
  const email = primaryContact?.email || "No email";
  const phone = primaryContact?.phone || "No phone";
  const websiteHref = safeHrefWebsite(client?.website);
  const websiteDisplay = client?.website || "No website";
  const status = client?.status || "Active";
  const currency = client?.currency || "USD";

  const billingAddr = client?.billingAddress || {};
  const formattedAddress = [
    billingAddr.street,
    billingAddr.city,
    billingAddr.state,
    billingAddr.postalCode,
    billingAddr.country,
  ]
    .filter(Boolean)
    .join(", ");

  const initials =
    clientName
      .split(" ")
      .map((w) => w[0])
      .filter(Boolean)
      .join("")
      .slice(0, 2)
      .toUpperCase() || "CL";

  return (
    <div className="space-y-6 stagger">
      {/* Breadcrumb */}
      <nav className="flex items-center gap-1.5 text-[13px] text-muted-foreground">
        <Link to="/app/clients" className="hover:text-foreground transition">
          Clients
        </Link>
        <ChevronRight className="h-3.5 w-3.5" />
        <span className="font-medium text-foreground truncate">{clientName}</span>
      </nav>

      {isLoading ? (
        <div className="flex items-center justify-center py-20 text-muted-foreground text-[13px]">
          <Loader2 className="h-5 w-5 animate-spin mr-2" /> Loading Client 360° Hub…
        </div>
      ) : loadError || !client ? (
        <div className="rounded-3xl border border-destructive/30 bg-card/70 p-8 text-center space-y-3">
          <AlertCircle className="h-8 w-8 mx-auto text-destructive" />
          <h2 className="text-xl font-display">{loadError || "Client not found"}</h2>
          <p className="text-sm text-muted-foreground">
            The requested client record may have been deleted or does not belong to your workspace.
          </p>
          <div className="pt-2">
            <Link
              to="/app/clients"
              className="inline-flex items-center gap-1.5 rounded-xl bg-primary text-primary-foreground px-4 py-2 text-[13px] font-medium shadow-float hover:bg-primary/90 transition"
            >
              Return to clients
            </Link>
          </div>
        </div>
      ) : (
        <>
          {/* Header Card */}
          <div className="relative overflow-hidden rounded-3xl border border-border/70 bg-card/70 p-6">
            <div className="absolute inset-x-0 top-0 h-32 bg-aurora opacity-70" />
            <div className="relative flex flex-wrap items-start gap-5">
              <div className="grid h-16 w-16 place-items-center rounded-2xl bg-gradient-to-br from-primary to-violet text-primary-foreground text-xl font-semibold shadow-float shrink-0">
                {initials}
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2.5">
                  <h1 className="text-3xl font-display tracking-tight">{clientName}</h1>
                  <span
                    className={`rounded-full text-[11px] font-medium px-2.5 py-0.5 ${
                      statusToneMap[status] || "bg-muted text-muted-foreground"
                    }`}
                  >
                    {status}
                  </span>
                </div>

                <div className="mt-2.5 flex flex-wrap gap-x-4 gap-y-1.5 text-[12.5px] text-muted-foreground">
                  {primaryContactName && (
                    <span className="inline-flex items-center gap-1 text-foreground/90 font-medium">
                      <User className="h-3.5 w-3.5 text-muted-foreground" /> {primaryContactName}
                    </span>
                  )}
                  {email !== "No email" ? (
                    <a
                      href={`mailto:${email}`}
                      className="inline-flex items-center gap-1 hover:text-primary transition"
                    >
                      <Mail className="h-3 w-3" /> {email}
                    </a>
                  ) : (
                    <span className="inline-flex items-center gap-1">
                      <Mail className="h-3 w-3" /> {email}
                    </span>
                  )}
                  {phone !== "No phone" ? (
                    <a
                      href={`tel:${phone}`}
                      className="inline-flex items-center gap-1 hover:text-primary transition"
                    >
                      <Phone className="h-3 w-3" /> {phone}
                    </a>
                  ) : (
                    <span className="inline-flex items-center gap-1">
                      <Phone className="h-3 w-3" /> {phone}
                    </span>
                  )}
                  {websiteHref ? (
                    <a
                      href={websiteHref}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-primary hover:underline"
                    >
                      <Globe className="h-3 w-3" /> {websiteHref}
                      <ArrowUpRight className="h-3 w-3" />
                    </a>
                  ) : (
                    <span className="inline-flex items-center gap-1">
                      <Globe className="h-3 w-3" /> {websiteDisplay}
                    </span>
                  )}
                  {formattedAddress && (
                    <span className="inline-flex items-center gap-1">
                      <MapPin className="h-3 w-3" /> {formattedAddress}
                    </span>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {email !== "No email" && (
                  <a
                    href={`mailto:${email}`}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-border bg-card px-3 py-2 text-[13px] font-medium hover:border-violet/50 transition"
                  >
                    <MessageSquare className="h-3.5 w-3.5" /> Email
                  </a>
                )}
                <button
                  onClick={() => setIsEditModalOpen(true)}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-border bg-card px-3 py-2 text-[13px] font-medium hover:border-violet/50 transition"
                >
                  <Edit className="h-3.5 w-3.5" /> Edit client
                </button>
                <button
                  type="button"
                  onClick={() => setIsProposalModalOpen(true)}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-violet/40 bg-violet/10 text-violet px-3 py-2 text-[13px] font-medium hover:bg-violet/15 transition"
                >
                  <Sparkles className="h-3.5 w-3.5" /> Generate Proposal
                </button>
                <Link
                  to="/app/invoices/new"
                  search={{ clientId: id }}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-primary text-primary-foreground px-3 py-2 text-[13px] font-medium shadow-float hover:bg-primary/90 transition"
                >
                  <Plus className="h-3.5 w-3.5" /> New invoice
                </Link>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <button className="grid h-9 w-9 place-items-center rounded-xl border border-border bg-card hover:bg-muted/40 transition">
                      <MoreHorizontal className="h-4 w-4" />
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-44">
                    <DropdownMenuItem onClick={() => setIsEditModalOpen(true)}>
                      <Edit className="mr-2 h-4 w-4" /> Edit Profile
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      onClick={() => setIsDeleteClientOpen(true)}
                      className="text-destructive focus:text-destructive"
                    >
                      <Trash2 className="mr-2 h-4 w-4" /> Delete Client
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            </div>
          </div>

          {/* 4 KPI Cards */}
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-2xl border border-border/70 bg-card/70 p-5 hover-lift">
              <div className="text-[11px] uppercase tracking-widest text-muted-foreground">
                Total Billed
              </div>
              <div className="mt-2 text-3xl font-display tabular-nums">
                {formatCurrency(metrics.totalBilled, currency)}
              </div>
              <div className="mt-1 text-[12px] text-muted-foreground">
                {invoices.length} {invoices.length === 1 ? "invoice" : "invoices"}
              </div>
            </div>

            <div className="rounded-2xl border border-border/70 bg-card/70 p-5 hover-lift">
              <div className="text-[11px] uppercase tracking-widest text-muted-foreground">
                Collected Revenue
              </div>
              <div className="mt-2 text-3xl font-display text-success tabular-nums">
                {formatCurrency(metrics.totalPaid, currency)}
              </div>
              <div className="mt-1 text-[12px] text-muted-foreground">
                {payments.length} {payments.length === 1 ? "payment" : "payments"} recorded
              </div>
            </div>

            <div className="rounded-2xl border border-border/70 bg-card/70 p-5 hover-lift">
              <div className="text-[11px] uppercase tracking-widest text-muted-foreground">
                Outstanding Balance
              </div>
              <div
                className={`mt-2 text-3xl font-display tabular-nums ${
                  metrics.outstandingBalance > 0 ? "text-amber-600 dark:text-amber-400" : ""
                }`}
              >
                {formatCurrency(metrics.outstandingBalance, currency)}
              </div>
              <div className="mt-1 text-[12px] text-muted-foreground">
                Open receivable amount
              </div>
            </div>

            <div className="rounded-2xl border border-border/70 bg-card/70 p-5 hover-lift">
              <div className="text-[11px] uppercase tracking-widest text-muted-foreground">
                Active Projects
              </div>
              <div className="mt-2 text-3xl font-display text-primary tabular-nums">
                {metrics.activeProjectsCount}
              </div>
              <div className="mt-1 text-[12px] text-muted-foreground">
                {metrics.completedProjectsCount} completed • {metrics.documentsCount} docs
              </div>
            </div>
          </div>

          {/* Collapsible AI Client Brief Card */}
          <div className="rounded-3xl border border-border/70 bg-card/80 overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-3 px-6 py-4 bg-gradient-to-r from-primary/10 via-violet/10 to-transparent border-b border-border/60">
              <div className="flex items-center gap-2.5">
                <span className="grid h-8 w-8 place-items-center rounded-xl bg-gradient-to-br from-primary to-violet text-primary-foreground shadow-sm">
                  <Sparkles className="h-4 w-4" />
                </span>
                <div>
                  <div className="text-[13px] font-semibold flex items-center gap-2">
                    AI Client Brief
                    {aiBrief && (
                      <span
                        className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[10.5px] font-medium ${
                          healthToneMap[aiBrief.accountHealth] || healthToneMap.Healthy
                        }`}
                      >
                        {aiBrief.accountHealth}
                      </span>
                    )}
                  </div>
                  <div className="text-[11.5px] text-muted-foreground">
                    Executive account health & next-step analysis powered by Zenith AI
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  onClick={handleGenerateAiBrief}
                  disabled={isGeneratingBrief}
                  className="h-8 rounded-xl bg-primary text-primary-foreground text-[12px] font-medium shadow-float gap-1.5"
                >
                  {isGeneratingBrief ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 animate-spin" /> Generating…
                    </>
                  ) : (
                    <>
                      <Sparkles className="h-3.5 w-3.5" />{" "}
                      {aiBrief ? "Refresh Brief" : "Generate AI Brief"}
                    </>
                  )}
                </Button>
                <button
                  type="button"
                  onClick={() => setIsBriefExpanded((v) => !v)}
                  aria-label="Toggle AI Client Brief"
                  className="grid h-8 w-8 place-items-center rounded-xl border border-border bg-background/70 hover:bg-muted transition"
                >
                  {isBriefExpanded ? (
                    <ChevronUp className="h-4 w-4 text-muted-foreground" />
                  ) : (
                    <ChevronDown className="h-4 w-4 text-muted-foreground" />
                  )}
                </button>
              </div>
            </div>

            {isBriefExpanded && (
              <div className="p-6">
                {isGeneratingBrief ? (
                  <div className="flex items-center gap-2.5 text-[13px] text-muted-foreground py-2">
                    <Loader2 className="h-4 w-4 animate-spin text-primary" />
                    Synthesizing invoices, project progress, notes, and activity timeline…
                  </div>
                ) : aiBriefError ? (
                  <div className="rounded-2xl border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-[13px] text-amber-800 dark:text-amber-200 flex items-center gap-2.5">
                    <AlertCircle className="h-4 w-4 shrink-0" />
                    <span>{aiBriefError}</span>
                  </div>
                ) : aiBrief ? (
                  <div className="space-y-4">
                    <div>
                      <div className="text-[11px] uppercase tracking-widest text-muted-foreground mb-1">
                        Executive Summary
                      </div>
                      <p className="text-[13.5px] leading-relaxed text-foreground">
                        {aiBrief.executiveSummary}
                      </p>
                    </div>

                    <div className="grid gap-4 md:grid-cols-2 pt-2 border-t border-border/60">
                      <div>
                        <div className="text-[11px] uppercase tracking-widest text-muted-foreground mb-2">
                          Key Deliverables & Open Items
                        </div>
                        <ul className="space-y-1.5 text-[13px] text-foreground/90">
                          {aiBrief.keyDeliverablesAndOpenItems.map((item, idx) => (
                            <li key={idx} className="flex items-start gap-2">
                              <span className="mt-1.5 h-1.5 w-1.5 rounded-full bg-violet shrink-0" />
                              <span>{item}</span>
                            </li>
                          ))}
                        </ul>
                      </div>

                      <div>
                        <div className="text-[11px] uppercase tracking-widest text-muted-foreground mb-2">
                          Recommended Next Actions
                        </div>
                        <ul className="space-y-1.5 text-[13px] text-foreground/90">
                          {aiBrief.recommendedNextActions.map((action, idx) => (
                            <li key={idx} className="flex items-start gap-2">
                              <CheckCircle2 className="h-4 w-4 text-primary shrink-0 mt-0.5" />
                              <span>{action}</span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    </div>
                  </div>
                ) : (
                  <p className="text-[13px] text-muted-foreground">
                    Click <strong>Generate AI Brief</strong> to analyze{" "}
                    <strong>{clientName}</strong>&apos;s billing health, active projects, and recent
                    activity.
                  </p>
                )}
              </div>
            )}
          </div>

          {/* 4 Interactive Tabs */}
          <div className="flex flex-wrap items-center gap-1.5 rounded-2xl border border-border/70 bg-card/70 p-1.5">
            {(
              [
                { id: "overview", label: "Overview & Timeline", count: timeline.length },
                { id: "projects", label: "Projects", count: projects.length },
                { id: "invoices", label: "Invoices & Payments", count: invoices.length },
                {
                  id: "documents",
                  label: "Documents",
                  count: attachments.length + linkedDocs.length,
                },
              ] as Array<{ id: HubTab; label: string; count: number }>
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                className={`inline-flex items-center gap-2 rounded-xl px-4 py-2 text-[13px] font-medium transition ${
                  activeTab === tab.id
                    ? "bg-primary text-primary-foreground shadow-sm"
                    : "text-muted-foreground hover:text-foreground hover:bg-muted/50"
                }`}
              >
                <span>{tab.label}</span>
                <span
                  className={`rounded-full px-1.5 py-0.5 text-[10.5px] tabular-nums ${
                    activeTab === tab.id
                      ? "bg-white/20 text-primary-foreground"
                      : "bg-muted text-muted-foreground"
                  }`}
                >
                  {tab.count}
                </span>
              </button>
            ))}
          </div>

          {/* TAB 1: OVERVIEW & TIMELINE */}
          {activeTab === "overview" && (
            <div className="grid gap-5 xl:grid-cols-3">
              {/* Left: Chronological Activity Timeline */}
              <div className="xl:col-span-2 rounded-3xl border border-border/70 bg-card/70 overflow-hidden">
                <div className="flex items-center justify-between px-6 py-4 border-b border-border/60">
                  <div className="flex items-center gap-2">
                    <Clock className="h-4 w-4 text-violet" />
                    <span className="text-[12px] uppercase tracking-widest text-muted-foreground font-medium">
                      Activity Timeline ({timeline.length})
                    </span>
                  </div>
                </div>

                {timeline.length === 0 ? (
                  <div className="py-16 text-center text-muted-foreground text-[13px]">
                    No projects, invoices, payments, or documents recorded for {clientName} yet.
                  </div>
                ) : (
                  <div className="divide-y divide-border/60">
                    {timeline.map((event) => {
                      const icon =
                        event.type === "project" ? (
                          <FolderKanban className="h-4 w-4 text-primary" />
                        ) : event.type === "invoice" ? (
                          <FileText className="h-4 w-4 text-violet" />
                        ) : event.type === "payment" ? (
                          <CreditCard className="h-4 w-4 text-success" />
                        ) : (
                          <UploadCloud className="h-4 w-4 text-amber-500" />
                        );

                      const rowContent = (
                        <div className="flex items-start gap-3.5 px-6 py-4 hover:bg-muted/40 transition">
                          <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-muted/80">
                            {icon}
                          </span>
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span className="text-[13.5px] font-medium text-foreground">
                                {event.title}
                              </span>
                              {event.amountCents !== undefined && (
                                <span className="text-[13px] font-semibold tabular-nums">
                                  {formatCurrency(event.amountCents, event.currency || currency)}
                                </span>
                              )}
                            </div>
                            <div className="mt-1 flex flex-wrap items-center gap-2 text-[11.5px] text-muted-foreground">
                              <span>{event.subtitle}</span>
                              <span>•</span>
                              <span>
                                {new Date(event.timestamp).toLocaleDateString("en-US", {
                                  month: "short",
                                  day: "numeric",
                                  year: "numeric",
                                })}
                              </span>
                              {event.status && (
                                <span
                                  className={`rounded-full px-2 py-0.5 text-[10.5px] font-medium capitalize ${
                                    statusToneMap[event.status] || "bg-muted text-muted-foreground"
                                  }`}
                                >
                                  {event.status.replace(/_/g, " ")}
                                </span>
                              )}
                            </div>
                          </div>
                          {event.href && (
                            <ArrowUpRight className="h-4 w-4 text-muted-foreground shrink-0 mt-1" />
                          )}
                        </div>
                      );

                      return event.href ? (
                        <Link key={event.id} to={event.href as any} className="block">
                          {rowContent}
                        </Link>
                      ) : (
                        <div key={event.id}>{rowContent}</div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Right: Client Details, Key Contacts & Notes */}
              <div className="space-y-4">
                {/* Client Details Card */}
                <div className="rounded-3xl border border-border/70 bg-card/70 p-5 space-y-3">
                  <div className="flex items-center justify-between">
                    <div className="text-[12px] uppercase tracking-widest text-muted-foreground">
                      Client Details
                    </div>
                    <button
                      onClick={() => setIsEditModalOpen(true)}
                      className="text-[12px] text-primary hover:underline font-medium"
                    >
                      Edit
                    </button>
                  </div>
                  <dl className="space-y-2 text-[12.5px]">
                    <div className="flex justify-between gap-3">
                      <dt className="text-muted-foreground">Company</dt>
                      <dd className="font-medium text-right">{clientName}</dd>
                    </div>
                    <div className="flex justify-between gap-3">
                      <dt className="text-muted-foreground">Status</dt>
                      <dd className="font-medium text-right">{status}</dd>
                    </div>
                    <div className="flex justify-between gap-3">
                      <dt className="text-muted-foreground">Website</dt>
                      <dd className="text-right truncate max-w-[190px]">
                        {websiteHref ? (
                          <a
                            href={websiteHref}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="text-primary hover:underline"
                          >
                            {websiteHref}
                          </a>
                        ) : (
                          "—"
                        )}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-3">
                      <dt className="text-muted-foreground">Billing Address</dt>
                      <dd className="text-right text-foreground/90 max-w-[190px]">
                        {formattedAddress || "—"}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-3">
                      <dt className="text-muted-foreground">Client Since</dt>
                      <dd className="text-right">
                        {new Date(client.createdAt).toLocaleDateString("en-US", {
                          month: "short",
                          day: "numeric",
                          year: "numeric",
                        })}
                      </dd>
                    </div>
                  </dl>
                </div>

                {/* Key Contacts */}
                <div className="rounded-3xl border border-border/70 bg-card/70 p-5 space-y-4">
                  <div className="flex items-center justify-between">
                    <div className="text-[12px] uppercase tracking-widest text-muted-foreground">
                      Key Contacts ({contacts.length})
                    </div>
                    <button
                      onClick={handleOpenAddContact}
                      className="text-[12px] text-primary hover:underline font-medium inline-flex items-center gap-1"
                    >
                      <Plus className="h-3 w-3" /> Add contact
                    </button>
                  </div>

                  {contacts.length === 0 ? (
                    <div className="rounded-2xl border border-dashed border-border/70 p-6 text-center">
                      <User className="h-6 w-6 mx-auto text-muted-foreground/60 mb-2" />
                      <p className="text-xs text-muted-foreground">No contacts registered yet</p>
                      <button
                        onClick={handleOpenAddContact}
                        className="mt-2 text-xs text-primary font-medium hover:underline"
                      >
                        + Add first contact
                      </button>
                    </div>
                  ) : (
                    <div className="space-y-2.5">
                      {contacts.map((c) => (
                        <div
                          key={c.id}
                          className="rounded-2xl border border-border/60 bg-card/50 p-3.5 space-y-2 transition hover:border-violet/40"
                        >
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-2">
                                <span className="text-[13px] font-medium truncate">
                                  {c.firstName} {c.lastName}
                                </span>
                                {c.isPrimary && (
                                  <span className="inline-flex items-center gap-1 rounded-full bg-violet/10 px-2 py-0.5 text-[10px] font-medium text-violet">
                                    <Star className="h-2.5 w-2.5 fill-violet" /> Primary
                                  </span>
                                )}
                              </div>
                              {c.jobTitle && (
                                <div className="text-[11px] text-muted-foreground mt-0.5">
                                  {c.jobTitle}
                                </div>
                              )}
                            </div>

                            <DropdownMenu>
                              <DropdownMenuTrigger asChild>
                                <button className="grid h-7 w-7 place-items-center rounded-lg hover:bg-muted/60 text-muted-foreground transition">
                                  <MoreHorizontal className="h-3.5 w-3.5" />
                                </button>
                              </DropdownMenuTrigger>
                              <DropdownMenuContent align="end" className="w-44">
                                {!c.isPrimary && (
                                  <DropdownMenuItem onClick={() => handleSetPrimaryContact(c)}>
                                    <Star className="mr-2 h-3.5 w-3.5 text-amber-500" /> Set as
                                    Primary
                                  </DropdownMenuItem>
                                )}
                                <DropdownMenuItem onClick={() => handleOpenEditContact(c)}>
                                  <Edit className="mr-2 h-3.5 w-3.5" /> Edit Contact
                                </DropdownMenuItem>
                                <DropdownMenuSeparator />
                                <DropdownMenuItem
                                  onClick={() => setContactToDelete(c)}
                                  className="text-destructive focus:text-destructive"
                                >
                                  <Trash2 className="mr-2 h-3.5 w-3.5" /> Delete Contact
                                </DropdownMenuItem>
                              </DropdownMenuContent>
                            </DropdownMenu>
                          </div>

                          <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11.5px] text-muted-foreground pt-1 border-t border-border/40">
                            {c.email && (
                              <a
                                href={`mailto:${c.email}`}
                                className="inline-flex items-center gap-1 hover:text-foreground transition"
                              >
                                <Mail className="h-3 w-3" /> {c.email}
                              </a>
                            )}
                            {c.phone && (
                              <a
                                href={`tel:${c.phone}`}
                                className="inline-flex items-center gap-1 hover:text-foreground transition"
                              >
                                <Phone className="h-3 w-3" /> {c.phone}
                              </a>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Notes & Collaboration */}
                <div className="rounded-3xl border border-border/70 bg-card/70 p-5 space-y-4">
                  <div className="flex items-center justify-between">
                    <div className="text-[12px] uppercase tracking-widest text-muted-foreground">
                      Notes & Collaboration ({notes.length})
                    </div>
                    <button
                      onClick={() => setIsAddingNote(!isAddingNote)}
                      className="text-[12px] text-primary hover:underline font-medium"
                    >
                      {isAddingNote ? "Cancel" : "Add note"}
                    </button>
                  </div>

                  {isAddingNote && (
                    <form
                      onSubmit={handleCreateNote}
                      className="rounded-2xl border border-border/80 bg-background/50 p-3 space-y-3"
                    >
                      <Textarea
                        value={newNoteContent}
                        onChange={(e) => setNewNoteContent(e.target.value)}
                        placeholder="Add an internal note or context about this client..."
                        rows={3}
                        className="text-xs resize-none rounded-xl border-border/70 bg-card/60 focus:border-violet/60"
                        disabled={isSubmittingNote}
                        autoFocus
                      />
                      <div className="flex items-center justify-between pt-1">
                        <label className="flex items-center gap-2 text-xs text-muted-foreground cursor-pointer select-none">
                          <Checkbox
                            checked={newNotePinned}
                            onCheckedChange={(c) => setNewNotePinned(Boolean(c))}
                            disabled={isSubmittingNote}
                          />
                          <span>Pin to top</span>
                        </label>
                        <Button
                          type="submit"
                          size="sm"
                          disabled={isSubmittingNote || !newNoteContent.trim()}
                          className="h-8 rounded-xl bg-primary text-primary-foreground text-xs font-medium shadow-float"
                        >
                          {isSubmittingNote ? (
                            <>
                              <Loader2 className="mr-1 h-3 w-3 animate-spin" /> Saving…
                            </>
                          ) : (
                            "Post note"
                          )}
                        </Button>
                      </div>
                    </form>
                  )}

                  <div className="space-y-3">
                    {notes.length === 0 ? (
                      <div className="py-6 text-center text-muted-foreground text-xs">
                        No internal notes recorded yet.
                      </div>
                    ) : (
                      notes.map((n) => (
                        <div
                          key={n.id}
                          className={`group relative rounded-xl border p-3 text-[13px] transition ${
                            n.isPinned
                              ? "border-violet/40 bg-violet/5 shadow-xs"
                              : "border-border/60 bg-card/40 hover:border-border"
                          }`}
                        >
                          <div className="flex items-start justify-between gap-2">
                            <div className="flex items-center gap-2">
                              <span className="grid h-6 w-6 place-items-center rounded-full bg-gradient-to-br from-primary/30 to-violet/30 text-[10px] font-semibold text-foreground">
                                {n.author?.name ? n.author.name.slice(0, 2).toUpperCase() : "TM"}
                              </span>
                              <div>
                                <span className="text-xs font-medium text-foreground">
                                  {n.author?.name || "Teammate"}
                                </span>
                                <span className="ml-1.5 text-[11px] text-muted-foreground">
                                  {new Date(n.createdAt).toLocaleDateString("en-US", {
                                    month: "short",
                                    day: "numeric",
                                  })}
                                </span>
                              </div>
                            </div>

                            <div className="flex items-center gap-1 opacity-80 group-hover:opacity-100 transition">
                              <button
                                type="button"
                                onClick={() => handleTogglePinNote(n)}
                                title={n.isPinned ? "Unpin note" : "Pin note to top"}
                                className={`rounded-md p-1 hover:bg-muted transition ${
                                  n.isPinned
                                    ? "text-violet"
                                    : "text-muted-foreground hover:text-foreground"
                                }`}
                              >
                                {n.isPinned ? (
                                  <Pin className="h-3.5 w-3.5 fill-violet" />
                                ) : (
                                  <PinOff className="h-3.5 w-3.5" />
                                )}
                              </button>
                              <button
                                type="button"
                                onClick={() => setNoteToDelete(n)}
                                title="Delete note"
                                className="rounded-md p-1 text-muted-foreground hover:text-destructive hover:bg-destructive/10 transition"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          </div>

                          <div className="mt-2 text-xs leading-relaxed text-foreground/90 whitespace-pre-wrap">
                            {n.content}
                          </div>

                          {n.isPinned && (
                            <div className="mt-2 flex items-center gap-1 text-[10px] font-medium text-violet">
                              <Pin className="h-2.5 w-2.5 fill-violet" /> Pinned note
                            </div>
                          )}
                        </div>
                      ))
                    )}
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* TAB 2: PROJECTS */}
          {activeTab === "projects" && (
            <div className="rounded-3xl border border-border/70 bg-card/70 overflow-hidden">
              <div className="flex flex-wrap items-center justify-between gap-3 px-6 py-4 border-b border-border/60">
                <div>
                  <div className="text-[12px] uppercase tracking-widest text-muted-foreground">
                    Linked Projects ({projects.length})
                  </div>
                  <div className="text-[12px] text-muted-foreground mt-0.5">
                    {metrics.activeProjectsCount} active • {metrics.completedProjectsCount} completed
                  </div>
                </div>
                <Button
                  type="button"
                  size="sm"
                  onClick={() => setIsNewProjectModalOpen(true)}
                  className="h-9 rounded-xl bg-primary text-primary-foreground text-[12.5px] font-medium shadow-float gap-1.5"
                >
                  <Plus className="h-3.5 w-3.5" /> + New Project
                </Button>
              </div>

              {projects.length === 0 ? (
                <div className="py-16 text-center text-muted-foreground text-[13px] space-y-2">
                  <FolderKanban className="h-8 w-8 mx-auto text-muted-foreground/40" />
                  <div>No projects assigned to this client yet.</div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setIsNewProjectModalOpen(true)}
                    className="rounded-xl text-xs"
                  >
                    + New Project for {clientName}
                  </Button>
                </div>
              ) : (
                <div className="divide-y divide-border/60">
                  {projects.map((proj) => (
                    <Link
                      key={proj.id}
                      to="/app/projects/$id"
                      params={{ id: proj.id }}
                      className="flex flex-wrap items-center gap-4 px-6 py-4 hover:bg-muted/40 transition group"
                    >
                      <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-primary/10 text-primary">
                        <FolderKanban className="h-4 w-4" />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="text-[14px] font-medium group-hover:text-primary transition">
                            {proj.name}
                          </span>
                          {proj.code && (
                            <span className="rounded bg-muted px-1.5 py-0.5 text-[10.5px] font-mono text-muted-foreground">
                              {proj.code}
                            </span>
                          )}
                        </div>
                        <div className="text-[12px] text-muted-foreground mt-0.5">
                          {proj.dueDate
                            ? `Due ${new Date(proj.dueDate).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}`
                            : proj.startDate
                              ? `Started ${new Date(proj.startDate).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}`
                              : "Active deliverable"}
                        </div>
                      </div>

                      <div className="w-36 hidden sm:block">
                        <div className="flex items-center justify-between text-[11px] text-muted-foreground mb-1">
                          <span>Progress</span>
                          <span className="tabular-nums font-medium text-foreground">
                            {proj.totalTasks > 0
                              ? `${proj.completedTasks}/${proj.totalTasks} (${proj.progressPercent}%)`
                              : `${proj.progressPercent}%`}
                          </span>
                        </div>
                        <div className="h-1.5 w-full rounded-full bg-muted overflow-hidden">
                          <div
                            className="h-full rounded-full bg-primary transition-all"
                            style={{ width: `${proj.progressPercent}%` }}
                          />
                        </div>
                      </div>

                      <div className="text-right min-w-[90px]">
                        <div className="text-[13px] font-medium tabular-nums">
                          {formatCurrency(proj.budgetCents, currency)}
                        </div>
                        <div className="text-[10.5px] text-muted-foreground">Budget</div>
                      </div>

                      <span
                        className={`inline-flex rounded-full px-2.5 py-0.5 text-[11px] font-medium capitalize ${
                          statusToneMap[proj.status] || "bg-muted text-muted-foreground"
                        }`}
                      >
                        {proj.status.replace(/_/g, " ")}
                      </span>
                      <ArrowUpRight className="h-4 w-4 text-muted-foreground opacity-60 group-hover:opacity-100 transition" />
                    </Link>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* TAB 3: INVOICES & PAYMENTS */}
          {activeTab === "invoices" && (
            <div className="space-y-5">
              {/* Invoices Table */}
              <div className="rounded-3xl border border-border/70 bg-card/70 overflow-hidden">
                <div className="flex flex-wrap items-center justify-between gap-3 px-6 py-4 border-b border-border/60">
                  <div>
                    <div className="text-[12px] uppercase tracking-widest text-muted-foreground">
                      Client Invoices ({invoices.length})
                    </div>
                    <div className="text-[12px] text-muted-foreground mt-0.5">
                      Total billed {formatCurrency(metrics.totalBilled, currency)} • Outstanding{" "}
                      {formatCurrency(metrics.outstandingBalance, currency)}
                    </div>
                  </div>
                  <Link
                    to="/app/invoices/new"
                    search={{ clientId: id }}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-primary text-primary-foreground px-3.5 py-2 text-[12.5px] font-medium shadow-float hover:bg-primary/90 transition"
                  >
                    <Plus className="h-3.5 w-3.5" /> + New Invoice
                  </Link>
                </div>

                {invoices.length === 0 ? (
                  <div className="py-14 text-center text-muted-foreground text-[13px] space-y-2">
                    <FileText className="h-8 w-8 mx-auto text-muted-foreground/40" />
                    <div>No invoices created for this client yet.</div>
                    <Link
                      to="/app/invoices/new"
                      search={{ clientId: id }}
                      className="inline-flex items-center gap-1.5 rounded-xl border border-border px-3 py-1.5 text-xs font-medium text-foreground hover:bg-muted transition"
                    >
                      + New Invoice for {clientName}
                    </Link>
                  </div>
                ) : (
                  <div className="divide-y divide-border/60">
                    {invoices.map((inv) => (
                      <Link
                        key={inv.id}
                        to="/app/invoices/$id"
                        params={{ id: inv.id }}
                        className="flex flex-wrap items-center gap-4 px-6 py-4 hover:bg-muted/40 transition group"
                      >
                        <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-muted">
                          <FileText className="h-4 w-4 text-muted-foreground" />
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="text-[14px] font-medium group-hover:text-primary transition">
                            {inv.invoiceNumber}
                          </div>
                          <div className="text-[12px] text-muted-foreground">
                            Issued{" "}
                            {new Date(inv.issueDate).toLocaleDateString("en-US", {
                              month: "short",
                              day: "numeric",
                              year: "numeric",
                            })}{" "}
                            • Due{" "}
                            {new Date(inv.dueDate).toLocaleDateString("en-US", {
                              month: "short",
                              day: "numeric",
                              year: "numeric",
                            })}
                          </div>
                        </div>

                        <div className="text-right">
                          <div className="text-[13.5px] font-semibold tabular-nums">
                            {formatCurrency(inv.totalCents, inv.currency || currency)}
                          </div>
                          {inv.balanceCents > 0 && (
                            <div className="text-[11px] text-amber-600 dark:text-amber-400 tabular-nums">
                              Balance {formatCurrency(inv.balanceCents, inv.currency || currency)}
                            </div>
                          )}
                        </div>

                        <span
                          className={`inline-flex rounded-full px-2.5 py-0.5 text-[11px] font-medium capitalize ${
                            statusToneMap[inv.status] || "bg-muted text-muted-foreground"
                          }`}
                        >
                          {inv.status}
                        </span>
                        <button
                          type="button"
                          onClick={(e) => handleExportInvoicePdf(e, inv)}
                          disabled={exportingInvoiceId === inv.id}
                          title={`Export ${inv.invoiceNumber} PDF`}
                          className="inline-flex items-center gap-1 rounded-lg border border-border/80 bg-background/80 px-2 py-1 text-[11px] font-medium text-foreground hover:border-violet/50 hover:text-primary transition disabled:opacity-60"
                        >
                          {exportingInvoiceId === inv.id ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : (
                            <Download className="h-3 w-3" />
                          )}
                          PDF
                        </button>
                        <ArrowUpRight className="h-4 w-4 text-muted-foreground opacity-60 group-hover:opacity-100 transition" />
                      </Link>
                    ))}
                  </div>
                )}
              </div>

              {/* Payments Received Ledger */}
              <div className="rounded-3xl border border-border/70 bg-card/70 overflow-hidden">
                <div className="px-6 py-4 border-b border-border/60">
                  <div className="text-[12px] uppercase tracking-widest text-muted-foreground">
                    Payments Received ({payments.length})
                  </div>
                </div>
                {payments.length === 0 ? (
                  <div className="py-10 text-center text-muted-foreground text-[13px]">
                    No payments recorded for this client&apos;s invoices yet.
                  </div>
                ) : (
                  <div className="divide-y divide-border/60">
                    {payments.map((pay) => (
                      <Link
                        key={pay.id}
                        to="/app/invoices/$id"
                        params={{ id: pay.invoiceId }}
                        className="flex flex-wrap items-center gap-4 px-6 py-3.5 hover:bg-muted/40 transition"
                      >
                        <span className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-success/10 text-success">
                          <CreditCard className="h-4 w-4" />
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="text-[13.5px] font-medium">
                            {pay.invoiceNumber} • {pay.paymentMethod}
                          </div>
                          <div className="text-[11.5px] text-muted-foreground">
                            Paid{" "}
                            {new Date(pay.paidAt).toLocaleDateString("en-US", {
                              month: "short",
                              day: "numeric",
                              year: "numeric",
                            })}
                            {pay.transactionReference ? ` • Ref: ${pay.transactionReference}` : ""}
                          </div>
                        </div>
                        <div className="text-[13.5px] font-semibold text-success tabular-nums">
                          +{formatCurrency(pay.amountCents, pay.currency || currency)}
                        </div>
                      </Link>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* TAB 4: DOCUMENTS */}
          {activeTab === "documents" && (
            <div className="space-y-5">
              <input
                ref={fileInputRef}
                type="file"
                onChange={handleClientFileSelected}
                className="hidden"
              />

              <div className="rounded-3xl border border-border/70 bg-card/70 overflow-hidden">
                <div className="flex flex-wrap items-center justify-between gap-3 px-6 py-4 border-b border-border/60">
                  <div>
                    <div className="text-[12px] uppercase tracking-widest text-muted-foreground">
                      Client Files & Documents ({attachments.length + linkedDocs.length})
                    </div>
                    <div className="text-[12px] text-muted-foreground mt-0.5">
                      Stored securely in Supabase Storage (<code>silex-documents</code>) with
                      time-limited signed downloads
                    </div>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => fileInputRef.current?.click()}
                    disabled={isUploadingDoc}
                    className="h-9 rounded-xl bg-primary text-primary-foreground text-[12.5px] font-medium shadow-float gap-1.5"
                  >
                    {isUploadingDoc ? (
                      <>
                        <Loader2 className="h-3.5 w-3.5 animate-spin" /> Uploading…
                      </>
                    ) : (
                      <>
                        <UploadCloud className="h-3.5 w-3.5" /> Upload Document
                      </>
                    )}
                  </Button>
                </div>

                {attachments.length === 0 && linkedDocs.length === 0 ? (
                  <div className="py-16 text-center text-muted-foreground text-[13px] space-y-2">
                    <FileText className="h-8 w-8 mx-auto text-muted-foreground/40" />
                    <div>No files or documents linked to {clientName} yet.</div>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={isUploadingDoc}
                      onClick={() => fileInputRef.current?.click()}
                      className="rounded-xl text-xs gap-1.5"
                    >
                      <UploadCloud className="h-3.5 w-3.5" /> Upload first file
                    </Button>
                  </div>
                ) : (
                  <div className="divide-y divide-border/60">
                    {attachments.map((att) => (
                      <div
                        key={att.id}
                        className="flex flex-wrap items-center gap-4 px-6 py-4 hover:bg-muted/30 transition"
                      >
                        <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-primary/10 text-primary">
                          <FileText className="h-4 w-4" />
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="text-[13.5px] font-medium truncate">{att.fileName}</div>
                          <div className="text-[11.5px] text-muted-foreground mt-0.5">
                            {formatBytes(att.fileSizeBytes)} • {att.mimeType} • Uploaded{" "}
                            {new Date(att.createdAt).toLocaleDateString("en-US", {
                              month: "short",
                              day: "numeric",
                              year: "numeric",
                            })}
                          </div>
                        </div>

                        {att.attachedToType && (
                          <span className="rounded-full bg-muted px-2.5 py-0.5 text-[10.5px] font-medium capitalize text-muted-foreground">
                            {att.attachedToType}
                          </span>
                        )}

                        <div className="flex items-center gap-1.5">
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() => handleDownloadAttachment(att)}
                            disabled={downloadingId === att.id}
                            className="h-8 rounded-xl text-xs gap-1.5"
                          >
                            {downloadingId === att.id ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <Download className="h-3.5 w-3.5" />
                            )}
                            Download
                          </Button>
                          <button
                            type="button"
                            onClick={() => setAttachmentToDelete(att)}
                            title="Delete file"
                            className="grid h-8 w-8 place-items-center rounded-xl text-muted-foreground hover:text-destructive hover:bg-destructive/10 transition"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>
                    ))}

                    {linkedDocs.map((doc) => (
                      <Link
                        key={doc.id}
                        to="/app/documents/$id"
                        params={{ id: doc.id }}
                        className="flex flex-wrap items-center gap-4 px-6 py-4 hover:bg-muted/40 transition group"
                      >
                        <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-violet/10 text-violet">
                          <FileText className="h-4 w-4" />
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="text-[13.5px] font-medium group-hover:text-primary transition">
                            {doc.title}
                          </div>
                          <div className="text-[11.5px] text-muted-foreground mt-0.5">
                            Workspace Document • Updated{" "}
                            {new Date(doc.updatedAt).toLocaleDateString("en-US", {
                              month: "short",
                              day: "numeric",
                              year: "numeric",
                            })}
                          </div>
                        </div>
                        <ArrowUpRight className="h-4 w-4 text-muted-foreground opacity-60 group-hover:opacity-100 transition" />
                      </Link>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Modals & Confirmation Dialogs */}
          <EditClientModal
            open={isEditModalOpen}
            onOpenChange={setIsEditModalOpen}
            client={client}
            onClientUpdated={handleClientUpdated}
          />

          <ClientProjectModal
            open={isNewProjectModalOpen}
            onOpenChange={setIsNewProjectModalOpen}
            clientId={id}
            clientName={clientName}
            onProjectCreated={loadClientDetail}
          />

          <ClientProposalModal
            open={isProposalModalOpen}
            onOpenChange={setIsProposalModalOpen}
            clientId={id}
            clientName={clientName}
            defaultCurrency={currency}
            onSavedToDocuments={loadClientDetail}
          />

          <AlertDialog open={isDeleteClientOpen} onOpenChange={setIsDeleteClientOpen}>
            <AlertDialogContent className="rounded-3xl border-border/80 bg-card/95 backdrop-blur-xl p-6">
              <AlertDialogHeader>
                <AlertDialogTitle className="text-lg font-display">Delete Client</AlertDialogTitle>
                <AlertDialogDescription className="text-xs text-muted-foreground leading-relaxed">
                  Are you sure you want to delete <strong>{clientName}</strong>? This action will
                  soft-delete the client record and archive their associated notes. Active invoices
                  and projects will remain in the database.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter className="mt-4 flex items-center justify-end gap-2">
                <AlertDialogCancel
                  disabled={isDeletingClient}
                  className="rounded-xl border-border text-xs"
                >
                  Cancel
                </AlertDialogCancel>
                <AlertDialogAction
                  onClick={handleDeleteClient}
                  disabled={isDeletingClient}
                  className="rounded-xl bg-destructive text-destructive-foreground text-xs font-medium hover:bg-destructive/90 transition shadow-float"
                >
                  {isDeletingClient ? (
                    <>
                      <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> Deleting…
                    </>
                  ) : (
                    "Delete Client"
                  )}
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>

          <AlertDialog open={Boolean(noteToDelete)} onOpenChange={(o) => !o && setNoteToDelete(null)}>
            <AlertDialogContent className="rounded-3xl border-border/80 bg-card/95 backdrop-blur-xl p-6">
              <AlertDialogHeader>
                <AlertDialogTitle className="text-lg font-display">Delete Note</AlertDialogTitle>
                <AlertDialogDescription className="text-xs text-muted-foreground leading-relaxed">
                  Are you sure you want to delete this internal note? This action cannot be undone.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter className="mt-4 flex items-center justify-end gap-2">
                <AlertDialogCancel
                  disabled={isDeletingNote}
                  className="rounded-xl border-border text-xs"
                >
                  Cancel
                </AlertDialogCancel>
                <AlertDialogAction
                  onClick={handleDeleteNote}
                  disabled={isDeletingNote}
                  className="rounded-xl bg-destructive text-destructive-foreground text-xs font-medium hover:bg-destructive/90 transition shadow-float"
                >
                  {isDeletingNote ? (
                    <>
                      <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> Deleting…
                    </>
                  ) : (
                    "Delete Note"
                  )}
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>

          <ContactModal
            open={isContactModalOpen}
            onOpenChange={setIsContactModalOpen}
            clientId={id}
            contact={editingContact}
            onSuccess={() => loadClientDetail()}
          />

          <AlertDialog
            open={Boolean(contactToDelete)}
            onOpenChange={(o) => !o && setContactToDelete(null)}
          >
            <AlertDialogContent className="rounded-3xl border-border/80 bg-card/95 backdrop-blur-xl p-6">
              <AlertDialogHeader>
                <AlertDialogTitle className="text-lg font-display">Delete Contact</AlertDialogTitle>
                <AlertDialogDescription className="text-xs text-muted-foreground leading-relaxed">
                  Are you sure you want to remove{" "}
                  <strong>
                    {contactToDelete?.firstName} {contactToDelete?.lastName}
                  </strong>{" "}
                  from this client? If this person is the primary contact, another active contact
                  will automatically be promoted.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter className="mt-4 flex items-center justify-end gap-2">
                <AlertDialogCancel
                  disabled={isDeletingContact}
                  className="rounded-xl border-border text-xs"
                >
                  Cancel
                </AlertDialogCancel>
                <AlertDialogAction
                  onClick={handleDeleteContact}
                  disabled={isDeletingContact}
                  className="rounded-xl bg-destructive text-destructive-foreground text-xs font-medium hover:bg-destructive/90 transition shadow-float"
                >
                  {isDeletingContact ? (
                    <>
                      <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> Removing…
                    </>
                  ) : (
                    "Remove Contact"
                  )}
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>

          <AlertDialog
            open={Boolean(attachmentToDelete)}
            onOpenChange={(o) => !o && setAttachmentToDelete(null)}
          >
            <AlertDialogContent className="rounded-3xl border-border/80 bg-card/95 backdrop-blur-xl p-6">
              <AlertDialogHeader>
                <AlertDialogTitle className="text-lg font-display">Delete Document</AlertDialogTitle>
                <AlertDialogDescription className="text-xs text-muted-foreground leading-relaxed">
                  Remove <strong>{attachmentToDelete?.fileName}</strong> from this client&apos;s
                  documents?
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter className="mt-4 flex items-center justify-end gap-2">
                <AlertDialogCancel
                  disabled={isDeletingAttachment}
                  className="rounded-xl border-border text-xs"
                >
                  Cancel
                </AlertDialogCancel>
                <AlertDialogAction
                  onClick={handleDeleteAttachment}
                  disabled={isDeletingAttachment}
                  className="rounded-xl bg-destructive text-destructive-foreground text-xs font-medium hover:bg-destructive/90 transition shadow-float"
                >
                  {isDeletingAttachment ? (
                    <>
                      <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> Removing…
                    </>
                  ) : (
                    "Delete File"
                  )}
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </>
      )}
    </div>
  );
}
