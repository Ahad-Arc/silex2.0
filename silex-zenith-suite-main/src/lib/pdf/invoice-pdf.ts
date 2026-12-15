/**
 * SILEX 2.0 — Edge-Safe Pure-JS Invoice PDF Builder (`pdf-lib`)
 *
 * Generates A4 editorial PDFs on Cloudflare Workers and Node.js with zero
 * native dependencies, zero `node:fs` usage, and automatic multi-page pagination.
 */

import { PDFDocument, PageSizes, StandardFonts, rgb, type PDFFont, type PDFPage } from "pdf-lib";

export interface InvoicePdfInput {
  invoice: {
    id: string;
    invoiceNumber: string;
    status: string;
    currency: string;
    subtotalCents: number;
    taxCents: number;
    discountCents: number;
    totalCents: number;
    amountPaidCents: number;
    issueDate: string;
    dueDate: string;
    notes?: string | null;
    terms?: string | null;
  };
  workspace: {
    name: string;
    contactEmail?: string | null;
    address?: string | null;
    taxId?: string | null;
  };
  client: {
    companyName: string;
    contactName?: string | null;
    contactEmail?: string | null;
    contactPhone?: string | null;
    website?: string | null;
    billingAddress?: {
      street?: string;
      city?: string;
      state?: string;
      postalCode?: string;
      country?: string;
    } | null;
  } | null;
  items: Array<{
    description: string;
    quantity: number;
    unitPriceCents: number;
    amountCents: number;
  }>;
  payments?: Array<{
    amountCents: number;
    currency?: string;
    paymentMethod: string;
    paidAt: string;
    transactionReference?: string | null;
  }>;
}

export const COLORS = {
  ink: rgb(15 / 255, 23 / 255, 42 / 255),
  muted: rgb(100 / 255, 116 / 255, 139 / 255),
  lightMuted: rgb(148 / 255, 163 / 255, 184 / 255),
  accent: rgb(79 / 255, 70 / 255, 229 / 255),
  border: rgb(226 / 255, 232 / 255, 240 / 255),
  panelBg: rgb(248 / 255, 250 / 255, 252 / 255),
  white: rgb(1, 1, 1),
  paidBg: rgb(220 / 255, 252 / 255, 231 / 255),
  paidText: rgb(22 / 255, 101 / 255, 52 / 255),
  sentBg: rgb(224 / 255, 231 / 255, 255 / 255),
  sentText: rgb(55 / 255, 48 / 255, 163 / 255),
  overdueBg: rgb(254 / 255, 226 / 255, 226 / 255),
  overdueText: rgb(185 / 255, 28 / 255, 28 / 255),
  draftBg: rgb(241 / 255, 245 / 255, 249 / 255),
  draftText: rgb(71 / 255, 85 / 255, 105 / 255),
};

export function sanitizeForPdfFont(text: string, font: PDFFont): string {
  const normalized = text
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/\t/g, "  ")
    .replace(/₹/g, "INR ")
    .replace(/₩/g, "KRW ")
    .replace(/₺/g, "TRY ");

  let out = "";
  for (const ch of normalized) {
    if (ch === "\n") {
      out += ch;
      continue;
    }
    try {
      font.encodeText(ch);
      out += ch;
    } catch {
      out += "?";
    }
  }
  return out;
}

export function formatPdfCurrency(cents: number, currency: string = "USD"): string {
  const safeCurrency = (currency || "USD").toUpperCase();
  const amount = (cents || 0) / 100;
  try {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: safeCurrency,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(amount);
  } catch {
    return `${safeCurrency} ${amount.toFixed(2)}`;
  }
}

export function formatPdfDate(isoOrDate: string): string {
  if (!isoOrDate) return "-";
  const d = new Date(isoOrDate);
  if (Number.isNaN(d.getTime())) return isoOrDate;
  return d.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
}

export function wrapLines(
  text: string,
  font: PDFFont,
  fontSize: number,
  maxWidth: number,
): string[] {
  const safeText = sanitizeForPdfFont(text, font);
  const paragraphs = safeText.split("\n");
  const lines: string[] = [];

  for (const paragraph of paragraphs) {
    const trimmed = paragraph.trim();
    if (!trimmed) {
      lines.push("");
      continue;
    }

    const words = trimmed.split(/\s+/);
    let currentLine = "";

    for (const word of words) {
      const candidate = currentLine ? `${currentLine} ${word}` : word;
      if (font.widthOfTextAtSize(candidate, fontSize) <= maxWidth) {
        currentLine = candidate;
      } else {
        if (currentLine) {
          lines.push(currentLine);
          currentLine = word;
        } else {
          // Single very long word: slice cleanly to fit maxWidth
          let chunk = "";
          for (const ch of word) {
            if (font.widthOfTextAtSize(chunk + ch, fontSize) <= maxWidth) {
              chunk += ch;
            } else {
              if (chunk) lines.push(chunk);
              chunk = ch;
            }
          }
          currentLine = chunk;
        }
      }
    }

    if (currentLine) {
      lines.push(currentLine);
    }
  }

  return lines.length > 0 ? lines : [""];
}

function resolveDisplayStatus(invoice: InvoicePdfInput["invoice"]): {
  label: string;
  bg: ReturnType<typeof rgb>;
  text: ReturnType<typeof rgb>;
} {
  const raw = (invoice.status || "draft").trim().toLowerCase();
  const dueMs = new Date(invoice.dueDate).getTime();
  const isOverdue =
    raw === "overdue" ||
    (raw !== "paid" &&
      raw !== "cancelled" &&
      raw !== "draft" &&
      Number.isFinite(dueMs) &&
      dueMs < Date.now() &&
      invoice.totalCents > invoice.amountPaidCents);

  if (raw === "paid" || (invoice.totalCents > 0 && invoice.amountPaidCents >= invoice.totalCents)) {
    return { label: "PAID", bg: COLORS.paidBg, text: COLORS.paidText };
  }
  if (isOverdue) {
    return { label: "OVERDUE", bg: COLORS.overdueBg, text: COLORS.overdueText };
  }
  if (raw === "sent" || raw === "partial") {
    return {
      label: raw === "partial" ? "PARTIAL" : "SENT",
      bg: COLORS.sentBg,
      text: COLORS.sentText,
    };
  }
  return { label: raw.toUpperCase() || "DRAFT", bg: COLORS.draftBg, text: COLORS.draftText };
}

export function drawRightAlignedText(
  page: PDFPage,
  text: string,
  rightX: number,
  y: number,
  font: PDFFont,
  size: number,
  color: ReturnType<typeof rgb>,
): void {
  const safe = sanitizeForPdfFont(text, font);
  const width = font.widthOfTextAtSize(safe, size);
  page.drawText(safe, {
    x: rightX - width,
    y,
    size,
    font,
    color,
  });
}

function drawTableHeader(
  page: PDFPage,
  y: number,
  marginX: number,
  contentWidth: number,
  boldFont: PDFFont,
): number {
  const rowHeight = 24;
  page.drawRectangle({
    x: marginX,
    y: y - rowHeight,
    width: contentWidth,
    height: rowHeight,
    color: COLORS.panelBg,
    borderColor: COLORS.border,
    borderWidth: 0.75,
  });

  const labelY = y - 16;
  page.drawText("DESCRIPTION", {
    x: marginX + 10,
    y: labelY,
    size: 8.5,
    font: boldFont,
    color: COLORS.muted,
  });
  drawRightAlignedText(page, "QTY", marginX + 340, labelY, boldFont, 8.5, COLORS.muted);
  drawRightAlignedText(page, "UNIT PRICE", marginX + 425, labelY, boldFont, 8.5, COLORS.muted);
  drawRightAlignedText(
    page,
    "LINE TOTAL",
    marginX + contentWidth - 10,
    labelY,
    boldFont,
    8.5,
    COLORS.muted,
  );

  return y - rowHeight;
}

/**
 * Generates an A4 Invoice PDF as raw `Uint8Array` bytes using pure JS (`pdf-lib`).
 */
export async function buildInvoicePdfBytes(input: InvoicePdfInput): Promise<Uint8Array> {
  const pdfDoc = await PDFDocument.create();
  pdfDoc.setTitle(`Invoice ${input.invoice.invoiceNumber}`);
  pdfDoc.setCreator("Silex Zenith Suite");
  pdfDoc.setProducer("Silex Zenith Suite (pdf-lib)");

  const regularFont = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const boldFont = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

  const [pageWidth, pageHeight] = PageSizes.A4; // 595.28 x 841.89
  const marginX = 44;
  const contentWidth = pageWidth - marginX * 2;
  const bottomMargin = 54;

  let page = pdfDoc.addPage(PageSizes.A4);
  let cursorY = pageHeight - 48;

  // Accent bar at top edge
  page.drawRectangle({
    x: 0,
    y: pageHeight - 8,
    width: pageWidth,
    height: 8,
    color: COLORS.accent,
  });

  // 1. HEADER SECTION (Workspace left, INVOICE & Metadata right)
  const headerTopY = cursorY;
  const workspaceName = sanitizeForPdfFont(input.workspace.name || "SILEX Workspace", boldFont);
  page.drawText(workspaceName, {
    x: marginX,
    y: headerTopY,
    size: 16,
    font: boldFont,
    color: COLORS.ink,
  });

  let leftInfoY = headerTopY - 18;
  if (input.workspace.contactEmail) {
    page.drawText(sanitizeForPdfFont(input.workspace.contactEmail, regularFont), {
      x: marginX,
      y: leftInfoY,
      size: 9.5,
      font: regularFont,
      color: COLORS.muted,
    });
    leftInfoY -= 13;
  }
  if (input.workspace.address) {
    for (const addrLine of wrapLines(input.workspace.address, regularFont, 9.5, 240)) {
      page.drawText(addrLine, {
        x: marginX,
        y: leftInfoY,
        size: 9.5,
        font: regularFont,
        color: COLORS.muted,
      });
      leftInfoY -= 13;
    }
  }
  if (input.workspace.taxId) {
    page.drawText(sanitizeForPdfFont(`Tax ID: ${input.workspace.taxId}`, regularFont), {
      x: marginX,
      y: leftInfoY,
      size: 9.5,
      font: regularFont,
      color: COLORS.muted,
    });
    leftInfoY -= 13;
  }

  // Right header: INVOICE title, number, status pill, dates
  const rightEdge = pageWidth - marginX;
  drawRightAlignedText(page, "INVOICE", rightEdge, headerTopY - 2, boldFont, 24, COLORS.ink);
  drawRightAlignedText(
    page,
    input.invoice.invoiceNumber,
    rightEdge,
    headerTopY - 24,
    boldFont,
    11.5,
    COLORS.accent,
  );

  const badge = resolveDisplayStatus(input.invoice);
  const badgeTextWidth = boldFont.widthOfTextAtSize(badge.label, 8.5);
  const badgeWidth = badgeTextWidth + 16;
  const badgeHeight = 17;
  const badgeY = headerTopY - 47;
  page.drawRectangle({
    x: rightEdge - badgeWidth,
    y: badgeY,
    width: badgeWidth,
    height: badgeHeight,
    color: badge.bg,
  });
  page.drawText(badge.label, {
    x: rightEdge - badgeWidth + 8,
    y: badgeY + 5,
    size: 8.5,
    font: boldFont,
    color: badge.text,
  });

  const issueText = `Issued: ${formatPdfDate(input.invoice.issueDate)}`;
  const dueText = `Due: ${formatPdfDate(input.invoice.dueDate)}`;
  drawRightAlignedText(page, issueText, rightEdge, badgeY - 16, regularFont, 9.5, COLORS.muted);
  drawRightAlignedText(page, dueText, rightEdge, badgeY - 29, regularFont, 9.5, COLORS.muted);

  cursorY = Math.min(leftInfoY, badgeY - 44) - 12;

  // Divider
  page.drawLine({
    start: { x: marginX, y: cursorY },
    end: { x: rightEdge, y: cursorY },
    thickness: 0.75,
    color: COLORS.border,
  });
  cursorY -= 22;

  // 2. BILL TO SECTION
  page.drawText("BILL TO", {
    x: marginX,
    y: cursorY,
    size: 8.5,
    font: boldFont,
    color: COLORS.muted,
  });
  cursorY -= 15;

  const clientCompany = input.client?.companyName || "Client";
  page.drawText(sanitizeForPdfFont(clientCompany, boldFont), {
    x: marginX,
    y: cursorY,
    size: 12,
    font: boldFont,
    color: COLORS.ink,
  });
  cursorY -= 15;

  const billToLines: string[] = [];
  if (input.client?.contactName) {
    billToLines.push(`Attn: ${input.client.contactName}`);
  }
  const contactChannels = [input.client?.contactEmail, input.client?.contactPhone]
    .filter(Boolean)
    .join("  |  ");
  if (contactChannels) {
    billToLines.push(contactChannels);
  }
  if (input.client?.website) {
    billToLines.push(input.client.website);
  }
  const addr = input.client?.billingAddress;
  if (addr) {
    const line1 = addr.street?.trim();
    const line2 = [addr.city, addr.state, addr.postalCode].filter(Boolean).join(", ");
    const line3 = addr.country?.trim();
    if (line1) billToLines.push(line1);
    if (line2) billToLines.push(line2);
    if (line3) billToLines.push(line3);
  }

  for (const line of billToLines) {
    for (const wrapped of wrapLines(line, regularFont, 9.5, 300)) {
      page.drawText(wrapped, {
        x: marginX,
        y: cursorY,
        size: 9.5,
        font: regularFont,
        color: COLORS.muted,
      });
      cursorY -= 13;
    }
  }

  cursorY -= 14;

  // 3. LINE ITEMS TABLE (With multi-page pagination)
  cursorY = drawTableHeader(page, cursorY, marginX, contentWidth, boldFont);

  const items =
    input.items.length > 0
      ? input.items
      : [
          {
            description: "No line items recorded",
            quantity: 0,
            unitPriceCents: 0,
            amountCents: 0,
          },
        ];

  const currency = input.invoice.currency || "USD";
  const descMaxWidth = 265;

  for (let idx = 0; idx < items.length; idx++) {
    const item = items[idx];
    const wrappedDesc = wrapLines(item.description || "-", regularFont, 9.5, descMaxWidth);
    const rowHeight = Math.max(24, wrappedDesc.length * 13 + 10);

    if (cursorY - rowHeight < bottomMargin) {
      page = pdfDoc.addPage(PageSizes.A4);
      cursorY = pageHeight - 48;
      cursorY = drawTableHeader(page, cursorY, marginX, contentWidth, boldFont);
    }

    if (idx % 2 === 1) {
      page.drawRectangle({
        x: marginX,
        y: cursorY - rowHeight,
        width: contentWidth,
        height: rowHeight,
        color: rgb(251 / 255, 252 / 255, 254 / 255),
      });
    }

    const firstLineY = cursorY - 15;
    wrappedDesc.forEach((lineText, lineIdx) => {
      page.drawText(lineText, {
        x: marginX + 10,
        y: firstLineY - lineIdx * 13,
        size: 9.5,
        font: regularFont,
        color: COLORS.ink,
      });
    });

    const qtyDisplay = Number.isInteger(item.quantity)
      ? String(item.quantity)
      : Number(item.quantity).toFixed(2);
    drawRightAlignedText(page, qtyDisplay, marginX + 340, firstLineY, regularFont, 9.5, COLORS.ink);
    drawRightAlignedText(
      page,
      formatPdfCurrency(item.unitPriceCents, currency),
      marginX + 425,
      firstLineY,
      regularFont,
      9.5,
      COLORS.ink,
    );
    drawRightAlignedText(
      page,
      formatPdfCurrency(item.amountCents, currency),
      rightEdge - 10,
      firstLineY,
      boldFont,
      9.5,
      COLORS.ink,
    );

    cursorY -= rowHeight;
    page.drawLine({
      start: { x: marginX, y: cursorY },
      end: { x: rightEdge, y: cursorY },
      thickness: 0.5,
      color: COLORS.border,
    });
  }

  cursorY -= 20;

  // 4. TOTALS SUMMARY & NOTES (Ensure space before drawing)
  const balanceDueCents = Math.max(
    0,
    input.invoice.totalCents - input.invoice.amountPaidCents,
  );
  const neededBottomBlockHeight = 140;
  if (cursorY - neededBottomBlockHeight < bottomMargin) {
    page = pdfDoc.addPage(PageSizes.A4);
    cursorY = pageHeight - 48;
  }

  const summaryStartY = cursorY;

  // Left: Notes & Terms + Payment history
  let leftNotesY = summaryStartY;
  if (input.invoice.notes?.trim()) {
    page.drawText("NOTES", {
      x: marginX,
      y: leftNotesY,
      size: 8.5,
      font: boldFont,
      color: COLORS.muted,
    });
    leftNotesY -= 13;
    for (const line of wrapLines(input.invoice.notes, regularFont, 9, 250)) {
      page.drawText(line, {
        x: marginX,
        y: leftNotesY,
        size: 9,
        font: regularFont,
        color: COLORS.muted,
      });
      leftNotesY -= 12;
    }
    leftNotesY -= 8;
  }

  if (input.invoice.terms?.trim()) {
    page.drawText("TERMS", {
      x: marginX,
      y: leftNotesY,
      size: 8.5,
      font: boldFont,
      color: COLORS.muted,
    });
    leftNotesY -= 13;
    for (const line of wrapLines(input.invoice.terms, regularFont, 9, 250)) {
      page.drawText(line, {
        x: marginX,
        y: leftNotesY,
        size: 9,
        font: regularFont,
        color: COLORS.muted,
      });
      leftNotesY -= 12;
    }
    leftNotesY -= 8;
  }

  if (input.payments && input.payments.length > 0) {
    page.drawText("PAYMENTS RECEIVED", {
      x: marginX,
      y: leftNotesY,
      size: 8.5,
      font: boldFont,
      color: COLORS.muted,
    });
    leftNotesY -= 13;
    for (const pay of input.payments.slice(0, 5)) {
      const payLine = `${formatPdfDate(pay.paidAt)} - ${pay.paymentMethod}: ${formatPdfCurrency(
        pay.amountCents,
        pay.currency || currency,
      )}`;
      page.drawText(sanitizeForPdfFont(payLine, regularFont), {
        x: marginX,
        y: leftNotesY,
        size: 8.5,
        font: regularFont,
        color: COLORS.muted,
      });
      leftNotesY -= 11;
    }
  }

  // Right: Financial Summary Box
  const summaryWidth = 225;
  const summaryLeftX = rightEdge - summaryWidth;
  let summaryY = summaryStartY;

  const summaryRows: Array<{
    label: string;
    value: string;
    bold?: boolean;
    dividerTop?: boolean;
    highlight?: boolean;
  }> = [
    {
      label: "Subtotal",
      value: formatPdfCurrency(input.invoice.subtotalCents, currency),
    },
  ];

  if (input.invoice.taxCents > 0) {
    summaryRows.push({
      label: "Tax",
      value: formatPdfCurrency(input.invoice.taxCents, currency),
    });
  }
  if (input.invoice.discountCents > 0) {
    summaryRows.push({
      label: "Discount",
      value: `-${formatPdfCurrency(input.invoice.discountCents, currency)}`,
    });
  }

  summaryRows.push({
    label: "Total Amount",
    value: formatPdfCurrency(input.invoice.totalCents, currency),
    bold: true,
    dividerTop: true,
  });

  summaryRows.push({
    label: "Amount Paid",
    value: formatPdfCurrency(input.invoice.amountPaidCents, currency),
  });

  summaryRows.push({
    label: "Balance Due",
    value: formatPdfCurrency(balanceDueCents, currency),
    bold: true,
    dividerTop: true,
    highlight: true,
  });

  for (const row of summaryRows) {
    if (row.dividerTop) {
      summaryY += 4;
      page.drawLine({
        start: { x: summaryLeftX, y: summaryY },
        end: { x: rightEdge, y: summaryY },
        thickness: 0.75,
        color: COLORS.border,
      });
      summaryY -= 15;
    }

    if (row.highlight) {
      page.drawRectangle({
        x: summaryLeftX - 6,
        y: summaryY - 6,
        width: summaryWidth + 6,
        height: 21,
        color: COLORS.panelBg,
      });
    }

    const rowFont = row.bold ? boldFont : regularFont;
    const labelColor = row.highlight ? COLORS.accent : row.bold ? COLORS.ink : COLORS.muted;
    const valueColor = row.highlight ? COLORS.accent : COLORS.ink;

    page.drawText(row.label, {
      x: summaryLeftX,
      y: summaryY,
      size: row.bold ? 10.5 : 9.5,
      font: rowFont,
      color: labelColor,
    });
    drawRightAlignedText(
      page,
      row.value,
      rightEdge - (row.highlight ? 4 : 0),
      summaryY,
      rowFont,
      row.bold ? 10.5 : 9.5,
      valueColor,
    );

    summaryY -= 18;
  }

  // 5. FOOTER PASS ACROSS ALL PAGES
  const pages = pdfDoc.getPages();
  const totalPages = pages.length;
  for (let i = 0; i < totalPages; i++) {
    const p = pages[i];
    p.drawLine({
      start: { x: marginX, y: 38 },
      end: { x: rightEdge, y: 38 },
      thickness: 0.5,
      color: COLORS.border,
    });
    p.drawText("Generated by Silex Zenith Suite", {
      x: marginX,
      y: 24,
      size: 8.5,
      font: regularFont,
      color: COLORS.lightMuted,
    });
    drawRightAlignedText(
      p,
      `Page ${i + 1} of ${totalPages}`,
      rightEdge,
      24,
      regularFont,
      8.5,
      COLORS.lightMuted,
    );
  }

  return pdfDoc.save();
}
