/**
 * SILEX 2.0 — Edge-Safe Pure-JS Proposal & SOW PDF Builder (`pdf-lib`)
 *
 * Generates A4 editorial Proposal / Scope of Work PDFs on Cloudflare Workers
 * and Node.js with zero `node:fs` usage and automatic multi-page pagination.
 */

import { PDFDocument, PageSizes, StandardFonts, rgb, type PDFFont, type PDFPage } from "pdf-lib";
import {
  COLORS,
  drawRightAlignedText,
  formatPdfCurrency,
  formatPdfDate,
  sanitizeForPdfFont,
  wrapLines,
} from "./invoice-pdf";

export interface ProposalPdfInput {
  proposal: {
    title: string;
    executiveOverview: string;
    deliverables: Array<{
      title: string;
      description: string;
      acceptanceCriteria: string;
    }>;
    timelinePhases: Array<{
      phase: string;
      duration: string;
      milestones: string[];
    }>;
    lineItems: Array<{
      description: string;
      quantity: number;
      unitPrice: number;
    }>;
    termsAndAssumptions: string[];
    currency?: string;
  };
  workspace: {
    name: string;
    contactEmail?: string | null;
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
  };
  generatedAt?: string;
}

function drawPricingTableHeader(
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
  page.drawText("ITEM / SCOPE", {
    x: marginX + 10,
    y: labelY,
    size: 8.5,
    font: boldFont,
    color: COLORS.muted,
  });
  drawRightAlignedText(page, "QTY", marginX + 340, labelY, boldFont, 8.5, COLORS.muted);
  drawRightAlignedText(page, "RATE", marginX + 425, labelY, boldFont, 8.5, COLORS.muted);
  drawRightAlignedText(
    page,
    "AMOUNT",
    marginX + contentWidth - 10,
    labelY,
    boldFont,
    8.5,
    COLORS.muted,
  );

  return y - rowHeight;
}

/**
 * Generates an A4 Proposal & Scope of Work PDF as raw `Uint8Array` bytes.
 */
export async function buildProposalPdfBytes(input: ProposalPdfInput): Promise<Uint8Array> {
  const pdfDoc = await PDFDocument.create();
  pdfDoc.setTitle(sanitizeForPdfFont(input.proposal.title || "Project Proposal", await pdfDoc.embedFont(StandardFonts.Helvetica)));
  pdfDoc.setCreator("Silex Zenith Suite");
  pdfDoc.setProducer("Silex Zenith Suite (pdf-lib)");

  const regularFont = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const boldFont = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

  const [pageWidth, pageHeight] = PageSizes.A4;
  const marginX = 44;
  const contentWidth = pageWidth - marginX * 2;
  const rightEdge = pageWidth - marginX;
  const bottomMargin = 54;

  let page = pdfDoc.addPage(PageSizes.A4);
  let cursorY = pageHeight - 48;

  const ensureSpace = (neededHeight: number) => {
    if (cursorY - neededHeight < bottomMargin) {
      page = pdfDoc.addPage(PageSizes.A4);
      cursorY = pageHeight - 48;
    }
  };

  // Top accent bar
  page.drawRectangle({
    x: 0,
    y: pageHeight - 8,
    width: pageWidth,
    height: 8,
    color: COLORS.accent,
  });

  // 1. HEADER
  const headerTopY = cursorY;
  page.drawText(sanitizeForPdfFont(input.workspace.name || "SILEX Workspace", boldFont), {
    x: marginX,
    y: headerTopY,
    size: 15,
    font: boldFont,
    color: COLORS.ink,
  });

  let leftInfoY = headerTopY - 17;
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

  drawRightAlignedText(page, "PROPOSAL & SOW", rightEdge, headerTopY - 1, boldFont, 18, COLORS.accent);
  drawRightAlignedText(
    page,
    `Date: ${formatPdfDate(input.generatedAt || new Date().toISOString())}`,
    rightEdge,
    headerTopY - 20,
    regularFont,
    9.5,
    COLORS.muted,
  );

  cursorY = Math.min(leftInfoY, headerTopY - 36) - 10;

  // Proposal Title Banner
  const titleLines = wrapLines(input.proposal.title || "Project Proposal", boldFont, 17, contentWidth);
  for (const line of titleLines) {
    page.drawText(line, {
      x: marginX,
      y: cursorY,
      size: 17,
      font: boldFont,
      color: COLORS.ink,
    });
    cursorY -= 21;
  }

  cursorY -= 4;
  page.drawLine({
    start: { x: marginX, y: cursorY },
    end: { x: rightEdge, y: cursorY },
    thickness: 0.75,
    color: COLORS.border,
  });
  cursorY -= 20;

  // 2. PREPARED FOR (CLIENT)
  page.drawText("PREPARED FOR", {
    x: marginX,
    y: cursorY,
    size: 8.5,
    font: boldFont,
    color: COLORS.muted,
  });
  cursorY -= 15;

  page.drawText(sanitizeForPdfFont(input.client.companyName, boldFont), {
    x: marginX,
    y: cursorY,
    size: 12,
    font: boldFont,
    color: COLORS.ink,
  });
  cursorY -= 14;

  const clientDetails: string[] = [];
  if (input.client.contactName) clientDetails.push(`Attn: ${input.client.contactName}`);
  const contactLine = [input.client.contactEmail, input.client.contactPhone].filter(Boolean).join("  |  ");
  if (contactLine) clientDetails.push(contactLine);
  if (input.client.website) clientDetails.push(input.client.website);
  const addr = input.client.billingAddress;
  if (addr) {
    const addrParts = [
      addr.street,
      [addr.city, addr.state, addr.postalCode].filter(Boolean).join(", "),
      addr.country,
    ].filter(Boolean);
    for (const part of addrParts) clientDetails.push(String(part));
  }

  for (const detail of clientDetails) {
    for (const line of wrapLines(detail, regularFont, 9.5, 340)) {
      page.drawText(line, {
        x: marginX,
        y: cursorY,
        size: 9.5,
        font: regularFont,
        color: COLORS.muted,
      });
      cursorY -= 13;
    }
  }

  cursorY -= 12;

  // 3. EXECUTIVE OVERVIEW
  ensureSpace(64);
  page.drawText("EXECUTIVE OVERVIEW", {
    x: marginX,
    y: cursorY,
    size: 9,
    font: boldFont,
    color: COLORS.accent,
  });
  cursorY -= 15;

  for (const line of wrapLines(input.proposal.executiveOverview || "", regularFont, 10, contentWidth)) {
    ensureSpace(16);
    page.drawText(line, {
      x: marginX,
      y: cursorY,
      size: 10,
      font: regularFont,
      color: COLORS.ink,
    });
    cursorY -= 14;
  }

  cursorY -= 14;

  // 4. DELIVERABLES
  if (input.proposal.deliverables.length > 0) {
    ensureSpace(46);
    page.drawText("SCOPE & DELIVERABLES", {
      x: marginX,
      y: cursorY,
      size: 9,
      font: boldFont,
      color: COLORS.accent,
    });
    cursorY -= 16;

    for (let i = 0; i < input.proposal.deliverables.length; i++) {
      const del = input.proposal.deliverables[i];
      const titleWrapped = wrapLines(`${i + 1}. ${del.title}`, boldFont, 10.5, contentWidth - 20);
      const descWrapped = wrapLines(del.description || "", regularFont, 9.5, contentWidth - 20);
      const criteriaWrapped = del.acceptanceCriteria
        ? wrapLines(`Acceptance Criteria: ${del.acceptanceCriteria}`, regularFont, 9, contentWidth - 20)
        : [];

      const boxHeight =
        16 +
        titleWrapped.length * 14 +
        descWrapped.length * 13 +
        (criteriaWrapped.length > 0 ? criteriaWrapped.length * 12 + 4 : 0);

      ensureSpace(boxHeight + 10);

      page.drawRectangle({
        x: marginX,
        y: cursorY - boxHeight,
        width: contentWidth,
        height: boxHeight,
        color: COLORS.panelBg,
        borderColor: COLORS.border,
        borderWidth: 0.75,
      });

      let innerY = cursorY - 15;
      for (const line of titleWrapped) {
        page.drawText(line, {
          x: marginX + 10,
          y: innerY,
          size: 10.5,
          font: boldFont,
          color: COLORS.ink,
        });
        innerY -= 14;
      }
      for (const line of descWrapped) {
        page.drawText(line, {
          x: marginX + 10,
          y: innerY,
          size: 9.5,
          font: regularFont,
          color: COLORS.ink,
        });
        innerY -= 13;
      }
      if (criteriaWrapped.length > 0) {
        innerY -= 3;
        for (const line of criteriaWrapped) {
          page.drawText(line, {
            x: marginX + 10,
            y: innerY,
            size: 9,
            font: regularFont,
            color: COLORS.muted,
          });
          innerY -= 12;
        }
      }

      cursorY -= boxHeight + 10;
    }

    cursorY -= 8;
  }

  // 5. TIMELINE PHASES
  if (input.proposal.timelinePhases.length > 0) {
    ensureSpace(46);
    page.drawText("PROJECT TIMELINE & MILESTONES", {
      x: marginX,
      y: cursorY,
      size: 9,
      font: boldFont,
      color: COLORS.accent,
    });
    cursorY -= 16;

    for (const phase of input.proposal.timelinePhases) {
      const milestonesText = (phase.milestones || []).filter(Boolean).join(" • ");
      const milestoneWrapped = wrapLines(milestonesText || "Milestone review", regularFont, 9.5, contentWidth - 16);
      const needed = 20 + milestoneWrapped.length * 13;
      ensureSpace(needed);

      page.drawText(sanitizeForPdfFont(`${phase.phase}`, boldFont), {
        x: marginX,
        y: cursorY,
        size: 10,
        font: boldFont,
        color: COLORS.ink,
      });
      if (phase.duration) {
        drawRightAlignedText(page, phase.duration, rightEdge, cursorY, boldFont, 9.5, COLORS.accent);
      }
      cursorY -= 14;

      for (const line of milestoneWrapped) {
        page.drawText(line, {
          x: marginX + 10,
          y: cursorY,
          size: 9.5,
          font: regularFont,
          color: COLORS.muted,
        });
        cursorY -= 13;
      }

      cursorY -= 6;
    }

    cursorY -= 10;
  }

  // 6. ITEMIZED PRICING TABLE
  ensureSpace(64);
  page.drawText("INVESTMENT & PRICING BREAKDOWN", {
    x: marginX,
    y: cursorY,
    size: 9,
    font: boldFont,
    color: COLORS.accent,
  });
  cursorY -= 14;

  cursorY = drawPricingTableHeader(page, cursorY, marginX, contentWidth, boldFont);

  const currency = (input.proposal.currency || "USD").toUpperCase();
  const items =
    input.proposal.lineItems.length > 0
      ? input.proposal.lineItems
      : [{ description: "Project Services", quantity: 1, unitPrice: 0 }];

  let totalCents = 0;

  for (let idx = 0; idx < items.length; idx++) {
    const item = items[idx];
    const unitCents = Math.round((Number(item.unitPrice) || 0) * 100);
    const qty = Number(item.quantity) || 1;
    const lineCents = Math.round(qty * unitCents);
    totalCents += lineCents;

    const wrappedDesc = wrapLines(item.description || "-", regularFont, 9.5, 265);
    const rowHeight = Math.max(24, wrappedDesc.length * 13 + 10);

    if (cursorY - rowHeight < bottomMargin) {
      page = pdfDoc.addPage(PageSizes.A4);
      cursorY = pageHeight - 48;
      cursorY = drawPricingTableHeader(page, cursorY, marginX, contentWidth, boldFont);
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
    wrappedDesc.forEach((line, lineIdx) => {
      page.drawText(line, {
        x: marginX + 10,
        y: firstLineY - lineIdx * 13,
        size: 9.5,
        font: regularFont,
        color: COLORS.ink,
      });
    });

    const qtyDisplay = Number.isInteger(qty) ? String(qty) : qty.toFixed(2);
    drawRightAlignedText(page, qtyDisplay, marginX + 340, firstLineY, regularFont, 9.5, COLORS.ink);
    drawRightAlignedText(
      page,
      formatPdfCurrency(unitCents, currency),
      marginX + 425,
      firstLineY,
      regularFont,
      9.5,
      COLORS.ink,
    );
    drawRightAlignedText(
      page,
      formatPdfCurrency(lineCents, currency),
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

  cursorY -= 18;
  ensureSpace(44);
  const summaryWidth = 225;
  const summaryLeftX = rightEdge - summaryWidth;
  page.drawRectangle({
    x: summaryLeftX - 6,
    y: cursorY - 6,
    width: summaryWidth + 6,
    height: 24,
    color: COLORS.panelBg,
  });
  page.drawText("Estimated Total Investment", {
    x: summaryLeftX,
    y: cursorY + 2,
    size: 10,
    font: boldFont,
    color: COLORS.accent,
  });
  drawRightAlignedText(
    page,
    formatPdfCurrency(totalCents, currency),
    rightEdge - 4,
    cursorY + 2,
    boldFont,
    11,
    COLORS.accent,
  );
  cursorY -= 26;

  // 7. TERMS & ASSUMPTIONS
  if (input.proposal.termsAndAssumptions.length > 0) {
    ensureSpace(44);
    page.drawText("TERMS & ASSUMPTIONS", {
      x: marginX,
      y: cursorY,
      size: 9,
      font: boldFont,
      color: COLORS.accent,
    });
    cursorY -= 15;

    for (const term of input.proposal.termsAndAssumptions) {
      const wrapped = wrapLines(`- ${term}`, regularFont, 9.5, contentWidth - 8);
      ensureSpace(wrapped.length * 13 + 4);
      for (const line of wrapped) {
        page.drawText(line, {
          x: marginX + 4,
          y: cursorY,
          size: 9.5,
          font: regularFont,
          color: COLORS.muted,
        });
        cursorY -= 13;
      }
    }
  }

  // 8. FOOTER ACROSS ALL PAGES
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
