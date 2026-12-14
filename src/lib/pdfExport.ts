import { jsPDF } from 'jspdf';
import { comparePdfAreas } from '@/lib/pdfAreaOrder';
import { Area, Checkpoint, FacadeElevationDrawing, Item, Location, Project, checkpointHasIssue, getCheckpointIssueState } from '@/types';
import {
  buildElevationMarkerReferenceMap,
  buildElevationMarkerReferences,
  type ElevationMarkerReference,
} from '@/lib/elevationMarkers';

export type PdfExportMode = 'full' | 'issues';
export type PdfExportOptions = {
  areaIds?: Iterable<string>;
};

type ImageSize = { width: number; height: number };

type LogoAssets = {
  base64: string | null;
  width: number;
  height: number;
};

type LayoutMetrics = {
  pageWidth: number;
  pageHeight: number;
  margin: number;
  headerHeight: number;
  footerHeight: number;
  contentTop: number;
  contentBottom: number;
  contentWidth: number;
  statusIconRadius: number;
};

type ExportProject = Omit<Project, 'areas'> & { areas: ExportArea[] };
type ExportArea = Omit<Area, 'locations'> & { locations: ExportLocation[] };
type ExportLocation = Omit<Location, 'items'> & { items: ExportItem[] };
type ExportItem = Omit<Item, 'checkpoints'> & { checkpoints: ExportCheckpoint[] };
type ExportCheckpoint = Checkpoint;

type SummaryArea = {
  areaId: string;
  areaName: string;
  createdAt?: Date | string | number;
  issueCount: number;
  sections: Array<{
    sectionId: string;
    sectionName: string;
    issueCount: number;
    entries: Array<{
      checkpointId: string;
      subItem: string;
      elevationRef: string;
      comment: string;
      photoRef: string;
    }>;
  }>;
};

let logoAssetsPromise: Promise<LogoAssets> | null = null;

async function loadLogoBase64(): Promise<string | null> {
  try {
    const response = await fetch('/uai-logo.png');
    const blob = await response.blob();
    return new Promise((resolve) => {
      const reader = new FileReader();
      reader.onloadend = () => resolve(reader.result as string);
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(blob);
    });
  } catch {
    return null;
  }
}

function getImageDimensions(base64: string): Promise<ImageSize> {
  return new Promise((resolve) => {
    const img = new window.Image();
    img.onload = () => resolve({ width: img.width, height: img.height });
    img.onerror = () => resolve({ width: 1, height: 1 });
    img.src = base64;
  });
}

async function loadLogoAssetsUncached(): Promise<LogoAssets> {
  const base64 = await loadLogoBase64();
  let width = 30;
  let height = 30;

  if (base64) {
    try {
      const dims = await getImageDimensions(base64);
      const maxLogoHeight = 15;
      const aspectRatio = dims.width / dims.height;
      height = maxLogoHeight;
      width = maxLogoHeight * aspectRatio;
    } catch {
      // Keep defaults.
    }
  }

  return { base64, width, height };
}

function loadLogoAssets(): Promise<LogoAssets> {
  logoAssetsPromise ??= loadLogoAssetsUncached();
  return logoAssetsPromise;
}

function createLayout(pdf: jsPDF): LayoutMetrics {
  const pageWidth = pdf.internal.pageSize.getWidth();
  const pageHeight = pdf.internal.pageSize.getHeight();
  const margin = 12;
  const headerHeight = 14;
  const footerHeight = 20;
  const contentTop = margin + headerHeight;
  const contentBottom = pageHeight - margin - footerHeight;
  const contentWidth = pageWidth - margin * 2;
  return {
    pageWidth,
    pageHeight,
    margin,
    headerHeight,
    footerHeight,
    contentTop,
    contentBottom,
    contentWidth,
    statusIconRadius: 1.6,
  };
}

function sanitizeText(value: string | undefined | null) {
  return (value ?? '').trim();
}

function formatPhotoRefRange(refs: string[]) {
  if (refs.length === 0) return '';
  if (refs.length === 1) return refs[0];
  return `${refs[0]}-${refs[refs.length - 1]}`;
}

function formatDate(value: Date | string | number | undefined, withTime = false) {
  if (!value) return '';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return withTime ? date.toLocaleString() : date.toLocaleDateString();
}

function formatAreaCreatedLabel(value: Date | string | number | undefined) {
  const createdDate = formatDate(value);
  return createdDate ? `Area created: ${createdDate}` : '';
}

function getCoverDateMetadata(project: ExportProject, forceReportDate: boolean) {
  if (!forceReportDate && project.areas.length === 1) {
    return {
      label: 'Date',
      value: formatDate(project.areas[0].createdAt) || formatDate(project.date) || 'N/A',
    };
  }

  return {
    label: 'Report Date',
    value: formatDate(new Date()) || 'N/A',
  };
}

function getGeneratedAt() {
  return formatDate(new Date(), true);
}

function fitImageSize(size: ImageSize, maxWidth: number, maxHeight: number): ImageSize {
  if (size.width <= 0 || size.height <= 0) {
    return { width: maxWidth, height: maxHeight };
  }
  const scale = Math.min(maxWidth / size.width, maxHeight / size.height);
  return { width: size.width * scale, height: size.height * scale };
}

async function normalizePhotoForPdf(source: string): Promise<{ src: string; size: ImageSize }> {
  return new Promise((resolve) => {
    const img = new window.Image();
    img.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, img.width);
        canvas.height = Math.max(1, img.height);
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          resolve({ src: source, size: { width: img.width, height: img.height } });
          return;
        }
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve({
          src: canvas.toDataURL('image/jpeg', 0.82),
          size: { width: img.width, height: img.height },
        });
      } catch {
        resolve({ src: source, size: { width: img.width, height: img.height } });
      }
    };
    img.onerror = () => resolve({ src: source, size: { width: 1, height: 1 } });
    img.src = source;
  });
}

async function preparePdfPhotos(photos: string[]) {
  const prepared: Array<{ src: string; size: ImageSize }> = [];
  for (const photo of photos) {
    prepared.push(await normalizePhotoForPdf(photo));
  }
  return prepared;
}

function drawStatusIcon(pdf: jsPDF, checkpoint: Checkpoint, x: number, y: number, radius: number) {
  const centerY = y - 1.5;
  const issueState = getCheckpointIssueState(checkpoint);

  pdf.setLineWidth(0.35);

  if (issueState === 'open') {
    pdf.setDrawColor(239, 78, 36);
    pdf.setFillColor(239, 78, 36);
    pdf.circle(x, centerY, radius, 'F');
  } else if (issueState === 'resolved') {
    pdf.setDrawColor(217, 119, 6);
    pdf.setFillColor(217, 119, 6);
    pdf.circle(x, centerY, radius, 'F');
  } else if (issueState === 'verified') {
    pdf.setDrawColor(22, 163, 74);
    pdf.setFillColor(22, 163, 74);
    pdf.circle(x, centerY, radius, 'F');
  } else if (checkpoint.status === 'ok') {
    pdf.setDrawColor(51, 65, 85);
    pdf.circle(x, centerY, radius, 'S');
  } else {
    pdf.setDrawColor(148, 163, 184);
    pdf.circle(x, centerY, radius, 'S');
  }

  pdf.setDrawColor(0, 0, 0);
  pdf.setFillColor(0, 0, 0);
}

function addFooter(pdf: jsPDF, layout: LayoutMetrics, generatedAt: string, summaryPages: Set<number>) {
  const totalPages = pdf.getNumberOfPages();

  for (let page = 1; page <= totalPages; page += 1) {
    pdf.setPage(page);
    const footerFieldsY = layout.pageHeight - layout.margin - 10;
    const dividerY = layout.pageHeight - layout.margin - 5;
    const footerTextY = layout.pageHeight - layout.margin - 1.5;

    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(8);
    pdf.setTextColor(90, 90, 90);
    pdf.setLineWidth(0.2);
    if (summaryPages.has(page)) {
      pdf.setDrawColor(100, 116, 139);
      pdf.text('Date Completed by GC', layout.margin, footerFieldsY);
      pdf.line(layout.margin + 40, footerFieldsY + 0.3, layout.margin + 64, footerFieldsY + 0.3);
      pdf.text('Name', layout.margin + 68, footerFieldsY);
      pdf.line(layout.margin + 81, footerFieldsY + 0.3, layout.margin + 145, footerFieldsY + 0.3);
      pdf.text('Signature', layout.margin + 149, footerFieldsY);
      pdf.line(layout.margin + 167, footerFieldsY + 0.3, layout.pageWidth - layout.margin, footerFieldsY + 0.3);
    }

    pdf.setDrawColor(226, 232, 240);
    pdf.line(
      layout.margin,
      dividerY,
      layout.pageWidth - layout.margin,
      dividerY
    );
    pdf.setTextColor(120, 120, 120);
    pdf.text(`Generated ${generatedAt}`, layout.margin, footerTextY);
    pdf.text(`Page ${page} of ${totalPages}`, layout.pageWidth - layout.margin, footerTextY, {
      align: 'right',
    });
  }

  pdf.setTextColor(0, 0, 0);
}

function addProjectPageHeader(
  pdf: jsPDF,
  projectName: string,
  logo: LogoAssets,
  coverPage: number,
  startPage: number,
  endPage: number,
  layout: LayoutMetrics
) {
  const logoHeight = 5;
  const logoWidth = logo.height > 0 ? (logo.width / logo.height) * logoHeight : logoHeight;
  const logoY = layout.margin - 1;
  const textY = layout.margin + 3;

  for (let page = startPage; page <= endPage; page += 1) {
    if (page === coverPage) continue;

    pdf.setPage(page);
    let textX = layout.margin;

    if (logo.base64) {
      try {
        pdf.addImage(logo.base64, 'PNG', layout.margin, logoY, logoWidth, logoHeight);
        textX = layout.margin + logoWidth + 3;
      } catch {
        textX = layout.margin;
      }
    }

    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(9);
    pdf.setTextColor(71, 85, 105);
    pdf.text(projectName, textX, textY);
  }

  pdf.setTextColor(0, 0, 0);
}

function drawAreaHeader(pdf: jsPDF, area: Pick<ExportArea, 'name' | 'createdAt'>, y: number, layout: LayoutMetrics) {
  pdf.setFont('helvetica', 'bold');
  pdf.setFontSize(14);
  pdf.setTextColor(71, 85, 105);
  const nameLines = pdf.splitTextToSize(area.name, layout.contentWidth) as string[];
  pdf.text(nameLines, layout.margin, y);
  y += Math.max(0, nameLines.length - 1) * 6;

  const createdLabel = formatAreaCreatedLabel(area.createdAt);
  if (createdLabel) {
    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(8.5);
    pdf.setTextColor(107, 114, 128);
    pdf.text(createdLabel, layout.margin, y + 5);
    pdf.setTextColor(0, 0, 0);
    return y + 12;
  }

  pdf.setTextColor(0, 0, 0);
  return y + 8;
}

const SECTION_GAP = 4;
const GROUP_GAP = 3;
const ITEM_GAP = 3;
const GROUP_TO_ITEM_GAP = 5.5;
const GROUP_INDENT = 5;
const ITEM_INDENT = 10;
const BODY_INDENT = 14;
const IMAGE_RADIUS = 1.8;
const ELEVATION_MIN_IMAGE_HEIGHT = 150;
const ELEVATION_MAX_IMAGE_HEIGHT = 210;

function isGeneralNotesLocation(location: Location | ExportLocation) {
  const locationName = location.name.trim().toLowerCase();
  if (locationName !== 'other') return false;
  if (location.items.length !== 1) return false;
  const item = location.items[0];
  if (item.name.trim().toLowerCase() !== 'general notes') return false;
  return item.checkpoints.length === 1 && item.checkpoints[0].name.trim().toLowerCase() === 'notes';
}

function getCheckpointNotesLines(pdf: jsPDF, checkpoint: Checkpoint, textWidth: number) {
  const notes = sanitizeText(checkpoint.comments);
  return notes ? (pdf.splitTextToSize(notes, textWidth) as string[]) : [];
}

function getCheckpointFileLines(pdf: jsPDF, checkpoint: Checkpoint, textWidth: number) {
  const fileNames = (checkpoint.files ?? []).map((file) => file.name).filter(Boolean);
  return fileNames.length > 0 ? (pdf.splitTextToSize(`Files: ${fileNames.join(', ')}`, textWidth) as string[]) : [];
}

function getCheckpointPhotoSources(checkpoint: Checkpoint) {
  return checkpoint.photos
    .map((photo) => photo.imageData || photo.thumbnail)
    .filter((photo): photo is string => Boolean(photo));
}

function getPhotoGridMetrics(availableWidth: number) {
  const photosPerRow = 3;
  const photoGap = 4;
  const photoWidth = (availableWidth - photoGap * (photosPerRow - 1)) / photosPerRow;
  const photoHeight = photoWidth * 1.18;
  return { photosPerRow, photoGap, photoWidth, photoHeight };
}

function getUniqueCheckpoints(checkpoints: ExportCheckpoint[]) {
  const seenCheckpointIds = new Set<string>();
  return checkpoints.filter((checkpoint) => {
    if (seenCheckpointIds.has(checkpoint.id)) return false;
    seenCheckpointIds.add(checkpoint.id);
    return true;
  });
}

function getActiveAreas(project: Project, options?: PdfExportOptions) {
  const areaIds = options?.areaIds ? new Set(options.areaIds) : null;
  return project.areas
    .filter((area) => !area.deletedAt && (!areaIds || areaIds.has(area.id)))
    .sort((a, b) => comparePdfAreas(a, b, project.unitFloorNumbering));
}

function checkpointShouldRenderAsPdfIssue(checkpoint: Checkpoint) {
  return checkpoint.status === 'needsReview' && checkpointHasIssue(checkpoint);
}

function filterProjectForMode(project: Project, mode: PdfExportMode, options?: PdfExportOptions): ExportProject {
  const activeAreas = getActiveAreas(project, options);

  if (mode === 'full') {
    return {
      ...project,
      areas: activeAreas.map((area) => ({
        ...area,
        locations: area.locations.map((location) => ({
          ...location,
          items: location.items.map((item) => ({
            ...item,
            checkpoints: getUniqueCheckpoints(item.checkpoints),
          })),
        })),
      })),
    };
  }

  return {
    ...project,
    areas: activeAreas
      .map((area) => ({
        ...area,
        locations: area.locations
          .map((location) => ({
            ...location,
            items: location.items
              .map((item) => ({
                ...item,
                checkpoints: getUniqueCheckpoints(item.checkpoints).filter((checkpoint) => checkpointShouldRenderAsPdfIssue(checkpoint)),
              }))
              .filter((item) => item.checkpoints.length > 0),
          }))
          .filter((location) => location.items.length > 0),
      }))
      .filter((area) => area.locations.length > 0 || Boolean(sanitizeText(area.notes))),
  };
}

function hasRenderableContent(project: ExportProject, mode: PdfExportMode) {
  return project.areas.some((area) => {
    const printableLocations = getPrintableLocationsForMode(area, mode);
    return printableLocations.length > 0 || Boolean(sanitizeText(area.notes));
  });
}

function getPrintableLocationsForMode(area: ExportArea, mode: PdfExportMode): ExportLocation[] {
  if (mode === 'full') {
    return area.locations.filter((location) => location.items.length > 0 || isGeneralNotesLocation(location));
  }

  return area.locations
    .map((location) => ({
      ...location,
      items: location.items
        .map((item) => ({
          ...item,
          checkpoints: getUniqueCheckpoints(item.checkpoints).filter((checkpoint) => checkpointShouldRenderAsPdfIssue(checkpoint)),
        }))
        .filter((item) => item.checkpoints.length > 0),
    }))
    .filter((location) => location.items.length > 0);
}

function getEmptyProjectMessage(mode: PdfExportMode) {
  return mode === 'issues' ? 'No issues recorded.' : 'No checklist content recorded.';
}

function getProjectIssueSummary(project: Project) {
  const activeAreas = getActiveAreas(project);
  let totalIssues = 0;
  const areasWithIssues = new Set<string>();
  const areas: SummaryArea[] = [];

  for (const area of activeAreas) {
    let areaIssueCount = 0;
    const sections: Array<{
      sectionId: string;
      sectionName: string;
      issueCount: number;
      entries: Array<{
        checkpointId: string;
        subItem: string;
        elevationRef: string;
        comment: string;
        photoRef: string;
      }>;
    }> = [];

    for (const location of area.locations) {
      let sectionIssueCount = 0;
      const entries: Array<{
        checkpointId: string;
        subItem: string;
        elevationRef: string;
        comment: string;
        photoRef: string;
      }> = [];
      const elevationRefsByCheckpoint = buildElevationMarkerReferenceMap(area, {
        drawingId: area.elevationDrawingId,
        issuesOnly: true,
      });

      for (const item of location.items) {
        for (const checkpoint of getUniqueCheckpoints(item.checkpoints)) {
          if (!checkpointShouldRenderAsPdfIssue(checkpoint)) continue;
          totalIssues += 1;
          areaIssueCount += 1;
          sectionIssueCount += 1;
          areasWithIssues.add(area.id);

          entries.push({
            checkpointId: checkpoint.id,
            subItem: `${item.name} - ${checkpoint.name}`,
            elevationRef: elevationRefsByCheckpoint.get(checkpoint.id)?.markerKey ?? '',
            comment: sanitizeText(checkpoint.comments),
            photoRef: '',
          });
        }
      }

      if (sectionIssueCount > 0) {
        sections.push({
          sectionId: location.id,
          sectionName: location.name,
          issueCount: sectionIssueCount,
          entries,
        });
      }
    }

    if (areaIssueCount > 0) {
      areas.push({
        areaId: area.id,
        areaName: area.name,
        createdAt: area.createdAt,
        issueCount: areaIssueCount,
        sections,
      });
    }
  }

  return {
    totalIssues,
    totalAreasInspected: activeAreas.length,
    totalAreasWithIssues: areasWithIssues.size,
    areas,
  };
}

function buildAreaPhotoReferenceData(area: ExportArea) {
  const checkpointPhotoRefs = new Map<string, string[]>();
  let nextPhotoNumber = 1;

  for (const location of area.locations) {
    for (const item of location.items) {
      for (const checkpoint of getUniqueCheckpoints(item.checkpoints)) {
        if (!checkpointShouldRenderAsPdfIssue(checkpoint)) continue;
        const photoCount = getCheckpointPhotoSources(checkpoint).length;
        if (photoCount === 0) continue;

        const refs = Array.from({ length: photoCount }, () => `P${nextPhotoNumber++}`);
        checkpointPhotoRefs.set(checkpoint.id, refs);
      }
    }
  }

  return { checkpointPhotoRefs };
}

function renderCoverPage(
  pdf: jsPDF,
  project: ExportProject,
  logo: LogoAssets,
  layout: LayoutMetrics,
  forceReportDate = false
) {
  let y = 20;
  const logoX = layout.margin;
  let titleX = layout.margin;
  let contentTopY = y;
  let logoCenterY = y;

  if (logo.base64) {
    try {
      contentTopY = y - 2;
      pdf.addImage(logo.base64, 'PNG', logoX, contentTopY, logo.width, logo.height);
      titleX = logoX + logo.width + 6;
      logoCenterY = contentTopY + logo.height / 2;
    } catch {
      titleX = layout.margin;
    }
  }

  const coverDate = getCoverDateMetadata(project, forceReportDate);
  const metadata = [
    sanitizeText(project.address) ? `Address: ${sanitizeText(project.address)}` : '',
    sanitizeText(project.inspector) ? `Inspector: ${sanitizeText(project.inspector)}` : '',
    `${coverDate.label}: ${coverDate.value}`,
    sanitizeText(project.gcName) ? `GC: ${sanitizeText(project.gcName)}` : '',
  ].filter(Boolean);

  pdf.setFont('helvetica', 'bold');
  pdf.setFontSize(18);
  pdf.setTextColor(71, 85, 105);
  const titleLines = pdf.splitTextToSize(`${project.projectName} | PUNCHLIST`, layout.pageWidth - titleX - layout.margin) as string[];

  pdf.setFontSize(8.75);
  const metadataLine = metadata.join(' | ');
  const metadataLines = pdf.splitTextToSize(metadataLine, layout.pageWidth - titleX - layout.margin) as string[];

  const titleBlockHeight = titleLines.length * 6.5;
  const metadataBlockHeight = metadataLines.length > 0 ? metadataLines.length * 4.5 : 0;
  const interBlockGap = metadataLines.length > 0 ? 2 : 0;
  const textBlockHeight = titleBlockHeight + interBlockGap + metadataBlockHeight;
  const titleBaselineY = logo.base64
    ? logoCenterY - textBlockHeight / 2 + 5.5
    : contentTopY + 5.5;

  pdf.setFont('helvetica', 'bold');
  pdf.setFontSize(18);
  pdf.text(titleLines, titleX, titleBaselineY);
  y = titleBaselineY + titleBlockHeight - 1.5;

  if (metadataLines.length > 0) {
    pdf.setFontSize(8.75);
    pdf.text(metadataLines, titleX, y + interBlockGap);
    y += interBlockGap + metadataBlockHeight;
  }

  y += 4;
  pdf.setDrawColor(226, 232, 240);
  pdf.line(layout.margin, y, layout.pageWidth - layout.margin, y);
  y += 4;
  pdf.setTextColor(0, 0, 0);

  return y + 4;
}

function renderIntroPages(
  pdf: jsPDF,
  project: ExportProject,
  logo: LogoAssets,
  layout: LayoutMetrics,
  forceReportDate = false
) {
  return renderCoverPage(pdf, project, logo, layout, forceReportDate);
}

function renderEmptyIssuesMessage(pdf: jsPDF, layout: LayoutMetrics, startY: number, message: string) {
  pdf.setFont('helvetica', 'normal');
  pdf.setFontSize(10);
  pdf.setTextColor(71, 85, 105);
  pdf.text(message, layout.margin, startY);
  pdf.setTextColor(0, 0, 0);
}

function renderSummary(
  pdf: jsPDF, areas: SummaryArea[], layout: LayoutMetrics, startY: number,
  nextPage: () => number, combined: boolean
) {
  if (!areas.some(area => area.sections.length)) return startY;
  const showKey = areas.some(area => area.sections.some(section => section.entries.some(entry => entry.elevationRef)));
  const labels = [
    ...(combined ? ['AREA', 'CREATED'] : []), combined ? 'LEVEL' : 'AREA',
    ...(showKey ? ['KEY'] : []), 'INSPECTED ITEM', 'COMMENTS', 'PHOTOS', 'QTY',
  ];
  const leading = [...(combined ? [29, 21] : []), combined ? 23 : 30, ...(showKey ? [12] : [])];
  const remaining = layout.contentWidth - leading.reduce((a, b) => a + b, 0) - 30;
  const widths = [...leading, remaining * 0.46, remaining * 0.54, 19, 11];
  const xs = widths.map((_, i) => layout.margin + 1 + widths.slice(0, i).reduce((a, b) => a + b, 0));
  const line = 3.6;
  const title = combined ? 'Selected Areas Summary' : 'Area Summary';
  let y = startY;
  let freshPage = false;
  function header(continued: boolean) {
    pdf.setTextColor(71, 85, 105);
    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(10);
    pdf.text(title + (continued ? ' (continued)' : combined ? ` (${areas.length} areas)` : ''), layout.margin, y);
    y += 6;
    pdf.setFillColor(241, 245, 249);
    pdf.rect(layout.margin, y - 4, layout.contentWidth, 6, 'F');
    pdf.setFontSize(7.4);
    labels.forEach((label, i) => pdf.text(label, xs[i], y));
    y += 6;
    pdf.setFont('helvetica', 'normal');
    pdf.setTextColor(55, 65, 81);
    pdf.setFontSize(combined ? 7.6 : 8.1);
  }
  if (y + 18 > layout.contentBottom) y = nextPage();
  header(false);
  for (const area of areas) {
    let showArea = true;
    for (const section of area.sections) {
      let first = true;
      for (const entry of section.entries) {
        const cells = [
          ...(combined ? [area.areaName, formatDate(area.createdAt)] : []),
          section.sectionName, ...(showKey ? [entry.elevationRef] : []),
          entry.subItem, entry.comment, entry.photoRef, first ? String(section.issueCount) : '',
        ].map((value, i) => value ? pdf.splitTextToSize(value, widths[i] - 2) as string[] : []);
        // The detail block always carries the full comment. Keep the index scannable.
        const comments = cells[labels.indexOf('COMMENTS')];
        if (comments.length > 5) comments.splice(4, comments.length - 4, '... see full note in details');
        const labelCount = combined ? 3 : 1;
        let offset = 0;
        let remainingLines = 1;
        while (remainingLines > 0) {
          const visible = cells.map((lines, i) => {
            if (offset && i < labelCount) return lines.length <= offset ? [] : lines.slice(offset);
            if (combined && i < 2) return showArea ? lines : [];
            if (i === labelCount - 1) return first || showArea ? lines : [];
            return lines.slice(offset);
          });
          const total = Math.max(1, ...visible.map(lines => lines.length));
          const capacity = Math.floor((layout.contentBottom - y) / line);
          // Keep ordinary entries together. Split very long comments only on line boundaries.
          const fitsFreshPage = total * line <= layout.contentBottom - layout.contentTop - 24;
          if (capacity < 1 || (!freshPage && capacity < total && fitsFreshPage)) {
            y = nextPage();
            header(true);
            freshPage = true;
            showArea = true;
            continue;
          }
          const count = Math.min(capacity, total);
          visible.forEach((lines, i) => {
            if (lines.length) pdf.text(lines.slice(0, count), xs[i], y, { lineHeightFactor: line * pdf.internal.scaleFactor / pdf.getFontSize() });
          });
          freshPage = false;
          offset += count;
          remainingLines = total - count;
          first = false;
          showArea = false;
          y += count * line + 1;
        }
      }
      pdf.setDrawColor(218, 226, 235);
      pdf.setLineWidth(0.2);
      pdf.line(layout.margin, y - 1.5, layout.margin + layout.contentWidth, y - 1.5);
      y += 2.5;
    }
  }
  pdf.setTextColor(0, 0, 0);
  return y + 3;
}

function getAreaElevationDrawing(project: ExportProject, area: ExportArea): FacadeElevationDrawing | null {
  if (area.areaTypeKey !== 'facade' || !area.elevationDrawingId) return null;
  return project.facadeElevationDrawings?.find((drawing) => drawing.id === area.elevationDrawingId) ?? null;
}

async function prepareElevationDrawingForPdf(drawing: FacadeElevationDrawing) {
  if (!drawing.mimeType.startsWith('image/')) {
    return null;
  }

  return normalizePhotoForPdf(drawing.dataUrl);
}

function drawElevationMarker(
  pdf: jsPDF,
  marker: ElevationMarkerReference,
  imageX: number,
  imageY: number,
  imageWidth: number,
  imageHeight: number
) {
  const x = imageX + (marker.xPercent / 100) * imageWidth;
  const y = imageY + (marker.yPercent / 100) * imageHeight;
  const radius = 3.1;
  const markerText = marker.markerKey.replace(/^E/, '');

  pdf.setDrawColor(255, 255, 255);
  pdf.setFillColor(239, 78, 36);
  pdf.setLineWidth(0.45);
  pdf.circle(x, y, radius, 'FD');
  pdf.setFont('helvetica', 'bold');
  pdf.setFontSize(markerText.length > 1 ? 4.8 : 5.6);
  pdf.setTextColor(255, 255, 255);
  pdf.text(markerText, x, y + 1.45, { align: 'center' });
  pdf.setTextColor(0, 0, 0);
}

async function renderAreaElevationReferenceBlock(
  pdf: jsPDF,
  project: ExportProject,
  area: ExportArea,
  layout: LayoutMetrics,
  startY: number,
  startAreaPage: () => number
) {
  const drawing = getAreaElevationDrawing(project, area);
  if (!drawing) return startY;

  let y = startY + 4;
  const titleBlockHeight = 8;
  const remainingImageHeight = layout.contentBottom - (y + titleBlockHeight) - 9;
  if (remainingImageHeight < ELEVATION_MIN_IMAGE_HEIGHT) {
    y = startAreaPage() + 2;
  }

  pdf.setFont('helvetica', 'bold');
  pdf.setFontSize(10);
  pdf.setTextColor(71, 85, 105);
  pdf.text('Elevation Reference', layout.margin, y);

  pdf.setFont('helvetica', 'normal');
  pdf.setFontSize(7.8);
  pdf.setTextColor(107, 114, 128);
  pdf.text(drawing.name || drawing.fileName, layout.margin, y + 4.2);
  y += 8;

  const markerReferences = buildElevationMarkerReferences(area, {
    drawingId: drawing.id,
    issuesOnly: true,
  });
  const preparedDrawing = await prepareElevationDrawingForPdf(drawing);

  if (!preparedDrawing) {
    const placeholderHeight = 26;
    pdf.setDrawColor(203, 213, 225);
    pdf.setFillColor(248, 250, 252);
    pdf.roundedRect(layout.margin, y, layout.contentWidth, placeholderHeight, 2, 2, 'FD');
    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(8.2);
    pdf.setTextColor(71, 85, 105);
    pdf.text('Elevation drawing preview is available in the app.', layout.margin + 4, y + 10);
    pdf.text(drawing.fileName, layout.margin + 4, y + 16);
    pdf.setTextColor(0, 0, 0);
    return y + placeholderHeight + 5;
  }

  const availableHeight = Math.max(
    46,
    Math.min(ELEVATION_MAX_IMAGE_HEIGHT, layout.contentBottom - y - 9)
  );
  const fitted = fitImageSize(preparedDrawing.size, layout.contentWidth, availableHeight);
  const imageX = layout.margin + (layout.contentWidth - fitted.width) / 2;
  const imageY = y;

  try {
    pdf.addImage(preparedDrawing.src, 'JPEG', imageX, imageY, fitted.width, fitted.height);
  } catch {
    pdf.setFillColor(229, 231, 235);
    pdf.roundedRect(imageX, imageY, fitted.width, fitted.height, IMAGE_RADIUS, IMAGE_RADIUS, 'F');
  }

  for (const marker of markerReferences) {
    drawElevationMarker(pdf, marker, imageX, imageY, fitted.width, fitted.height);
  }

  y += fitted.height + 4;

  if (markerReferences.length > 0 && y + 4 <= layout.contentBottom) {
    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(7.3);
    pdf.setTextColor(107, 114, 128);
    pdf.text('Elevation keys match the Area Summary KEY column.', layout.margin, y);
    y += 4.5;
  }

  pdf.setTextColor(0, 0, 0);
  return y + 2;
}

async function renderCheckpointBlock(
  pdf: jsPDF, checkpoint: Checkpoint, refs: string[], layout: LayoutMetrics,
  y: number, headingHeight: number, drawHeadings: (y: number) => number,
  nextPage: () => number
) {
  const x = layout.margin + BODY_INDENT;
  const width = layout.contentWidth - BODY_INDENT - 2;
  pdf.setFont('helvetica', 'normal');
  pdf.setFontSize(9);
  const title = pdf.splitTextToSize(checkpoint.name, width) as string[];
  pdf.setFont('helvetica', 'italic');
  pdf.setFontSize(8);
  const notes = getCheckpointNotesLines(pdf, checkpoint, width);
  pdf.setFont('helvetica', 'normal');
  pdf.setFontSize(7.8);
  const files = getCheckpointFileLines(pdf, checkpoint, width);
  const photos = await preparePdfPhotos(getCheckpointPhotoSources(checkpoint));
  const grid = getPhotoGridMetrics(width);
  const rows = [];
  for (let i = 0; i < photos.length; i += grid.photosPerRow) {
    const images = photos.slice(i, i + grid.photosPerRow).map((photo, j) => ({
      src: photo.src, ref: refs[i + j],
      ...fitImageSize(photo.size, grid.photoWidth, grid.photoHeight),
    }));
    rows.push({ images, height: Math.max(...images.map(image => image.height)) });
  }

  const titleHeight = title.length * 4.2;
  const intro = titleHeight + notes.length * 3.5 + files.length * 3.5;
  const firstRow = rows.length ? rows[0].height + 5 : 0;
  const startHeight = intro + firstRow;
  // Place headings only when the checkpoint can start on the same page.
  const freshSpace = layout.contentBottom - layout.contentTop - 26;
  const required = startHeight <= freshSpace ? startHeight : Math.min(intro, titleHeight + 7);
  y = y + headingHeight + required > layout.contentBottom ? nextPage() : drawHeadings(y);

  function heading() {
    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(9);
    pdf.setTextColor(0, 0, 0);
    drawStatusIcon(pdf, checkpoint, layout.margin + ITEM_INDENT, y, layout.statusIconRadius);
    for (const line of title) {
      pdf.text(line, x, y);
      y += 4.2;
    }
  }
  heading();
  const body = [...notes.map(text => ({ text, note: true })), ...files.map(text => ({ text, note: false }))];
  for (const [index, line] of body.entries()) {
    const remaining = (body.length - index) * 3.5;
    if (y + 3.5 > layout.contentBottom ||
      (remaining <= 7 && y + remaining + firstRow > layout.contentBottom)) {
      y = nextPage();
      heading();
    }
    pdf.setFont('helvetica', line.note ? 'italic' : 'normal');
    pdf.setFontSize(line.note ? 8 : 7.8);
    pdf.setTextColor(90, 101, 116);
    pdf.text(line.text, x, y);
    y += 3.5;
  }
  pdf.setTextColor(0, 0, 0);

  for (const row of rows) {
    if (y + 5 + row.height > layout.contentBottom) {
      y = nextPage();
      heading();
    }
    const top = y + 5;
    row.images.forEach((image, col) => {
      const left = x + col * (grid.photoWidth + grid.photoGap) + (grid.photoWidth - image.width) / 2;
      if (image.ref) {
        pdf.setFont('helvetica', 'bold');
        pdf.setFontSize(7.2);
        pdf.setTextColor(71, 85, 105);
        pdf.text(image.ref, left, top - 1.2);
        pdf.setTextColor(0, 0, 0);
      }
      try {
        pdf.addImage(image.src, 'JPEG', left, top, image.width, image.height);
      } catch {
        pdf.setFillColor(229, 231, 235);
        pdf.roundedRect(left, top, image.width, image.height, IMAGE_RADIUS, IMAGE_RADIUS, 'F');
      }
    });
    y = top + row.height;
  }
  return y + (rows.length ? 6 : ITEM_GAP);
}

async function renderProjectDetailPages(
  pdf: jsPDF,
  project: ExportProject,
  mode: PdfExportMode,
  logo: LogoAssets,
  layout: LayoutMetrics,
  forceReportDate = false
) {
  const coverPage = pdf.getNumberOfPages();
  const startPage = coverPage;
  const projectSummary = getProjectIssueSummary(project);
  const summaryByArea = new Map(projectSummary.areas.map((area) => [area.areaId, area] as const));
  const summaryPages = new Set<number>();

  for (const area of project.areas) {
    const printableLocations = getPrintableLocationsForMode(area, mode);
    const areaSummary = summaryByArea.get(area.id);
    if (!areaSummary) continue;
    const areaPhotoRefs = buildAreaPhotoReferenceData({ ...area, locations: printableLocations });
    areaSummary.sections = areaSummary.sections.map((section) => ({
      ...section,
      entries: section.entries.map((entry) => ({
        ...entry,
        photoRef: formatPhotoRefRange(areaPhotoRefs.checkpointPhotoRefs.get(entry.checkpointId) ?? []),
      })),
    }));
  }

  let introEndY = renderIntroPages(pdf, project, logo, layout, forceReportDate);
  let firstAreaStartsOnCurrentPage = true;

  if (project.areas.length > 1 && projectSummary.areas.length > 1) {
    summaryPages.add(pdf.getCurrentPageInfo().pageNumber);
    renderSummary(
      pdf,
      projectSummary.areas,
      layout,
      introEndY,
      () => {
        pdf.addPage();
        summaryPages.add(pdf.getCurrentPageInfo().pageNumber);
        return layout.contentTop;
      },
      true
    );
    pdf.addPage();
    introEndY = layout.contentTop;
  }

  for (const area of project.areas) {
    const hasAreaNotes = Boolean(sanitizeText(area.notes));
    if (area.locations.length === 0 && !hasAreaNotes) {
      continue;
    }

    const printableLocations = getPrintableLocationsForMode(area, mode);

    if (printableLocations.length === 0 && !hasAreaNotes) {
      continue;
    }

    const printableArea = { ...area, locations: printableLocations };
    const areaSummary = summaryByArea.get(area.id);
    const areaPhotoRefs = buildAreaPhotoReferenceData(printableArea);
    const areaElevationRefsByCheckpoint = buildElevationMarkerReferenceMap(printableArea, {
      drawingId: printableArea.elevationDrawingId,
      issuesOnly: true,
    });
    const getPrintableCheckpoint = (checkpoint: ExportCheckpoint): ExportCheckpoint => {
      const elevationRef = areaElevationRefsByCheckpoint.get(checkpoint.id)?.markerKey;
      return elevationRef ? { ...checkpoint, name: `${elevationRef} - ${checkpoint.name}` } : checkpoint;
    };
    const drawAreaIntro = (baseY: number, includeSummary: boolean) => {
      let y = drawAreaHeader(pdf, area, baseY, layout);
      if (hasAreaNotes && includeSummary) {
        pdf.setFont('helvetica', 'italic');
        pdf.setFontSize(8.5);
        const lines = pdf.splitTextToSize(sanitizeText(area.notes), layout.contentWidth - 2) as string[];
        for (const line of lines) {
          if (y + 3.8 > layout.contentBottom) y = startAreaPage(false);
          pdf.setFont('helvetica', 'italic');
          pdf.setFontSize(8.5);
          pdf.setTextColor(107, 114, 128);
          pdf.text(line, layout.margin, y);
          y += 3.8;
        }
        pdf.setTextColor(0, 0, 0);
        y += 3;
      }
      if (includeSummary && areaSummary) {
        y = renderSummary(pdf, [areaSummary], layout, y, () => {
          const top = startAreaPage(false);
          summaryPages.add(pdf.getCurrentPageInfo().pageNumber);
          return top;
        }, false);
      }
      return y;
    };
    const startAreaPage = (includeSummary: boolean) => {
      if (firstAreaStartsOnCurrentPage) {
        firstAreaStartsOnCurrentPage = false;
        if (includeSummary) {
          summaryPages.add(pdf.getCurrentPageInfo().pageNumber);
        }
        return drawAreaIntro(introEndY, includeSummary);
      }
      pdf.addPage();
      if (includeSummary) {
        summaryPages.add(pdf.getCurrentPageInfo().pageNumber);
      }
      return drawAreaIntro(layout.contentTop, includeSummary);
    };

    let y = startAreaPage(true);
    y = await renderAreaElevationReferenceBlock(
      pdf,
      project,
      printableArea,
      layout,
      y,
      () => startAreaPage(false)
    );
    for (const location of printableLocations) {
      pdf.setFont('helvetica', 'bold');
      pdf.setFontSize(12);
      const locationLines = pdf.splitTextToSize(location.name, layout.contentWidth) as string[];
      const locationHeight = 7.5 + (locationLines.length - 1) * 5;
      let showLocation = true;
      for (const item of location.items) {
        const checkpoints = getUniqueCheckpoints(item.checkpoints)
          .filter(checkpoint => mode === 'full' || checkpointShouldRenderAsPdfIssue(checkpoint));
        if (!checkpoints.length) continue;
        pdf.setFont('helvetica', 'bold');
        pdf.setFontSize(10);
        const itemLines = pdf.splitTextToSize(item.name, layout.contentWidth - GROUP_INDENT) as string[];
        const itemHeight = GROUP_TO_ITEM_GAP + (itemLines.length - 1) * 4.2;
        let showItem = true;
        const drawHeadings = (top: number, repeat = false) => {
          if (showLocation || repeat) {
            pdf.setFont('helvetica', 'bold');
            pdf.setFontSize(12);
            pdf.setTextColor(71, 85, 105);
            pdf.text(locationLines, layout.margin, top);
            pdf.setTextColor(0, 0, 0);
            top += locationHeight;
          }
          if (showItem || repeat) {
            pdf.setFont('helvetica', 'bold');
            pdf.setFontSize(10);
            pdf.text(itemLines, layout.margin + GROUP_INDENT, top);
            top += itemHeight;
          }
          return top;
        };
        for (const checkpoint of checkpoints) {
          const headingHeight = (showLocation ? locationHeight : 0) + (showItem ? itemHeight : 0);
          y = await renderCheckpointBlock(
            pdf, getPrintableCheckpoint(checkpoint), areaPhotoRefs.checkpointPhotoRefs.get(checkpoint.id) ?? [],
            layout, y, headingHeight, drawHeadings, () => drawHeadings(startAreaPage(false), true)
          );
          showItem = false;
          showLocation = false;
        }
        y += GROUP_GAP;
      }
      y += SECTION_GAP;
    }
  }

  addProjectPageHeader(pdf, project.projectName, logo, coverPage, startPage, pdf.getNumberOfPages(), layout);
  return summaryPages;
}

export async function generateProjectPDF(project: Project, mode: PdfExportMode = 'full', options?: PdfExportOptions): Promise<Blob> {
  const pdf = new jsPDF('p', 'mm', 'a4');
  const logo = await loadLogoAssets();
  const layout = createLayout(pdf);
  const exportProject = filterProjectForMode(project, mode, options);
  const generatedAt = getGeneratedAt();
  const forceReportDate = exportProject.areas.length !== 1;

  const summaryPages = hasRenderableContent(exportProject, mode)
    ? await renderProjectDetailPages(pdf, exportProject, mode, logo, layout, forceReportDate)
    : (() => {
        let messageY = renderCoverPage(pdf, exportProject, logo, layout, forceReportDate);
        const selectedAreas = getActiveAreas(project, options);
        if (options?.areaIds && selectedAreas.length === 1) {
          messageY = drawAreaHeader(pdf, selectedAreas[0], messageY, layout);
        }
        renderEmptyIssuesMessage(pdf, layout, messageY, getEmptyProjectMessage(mode));
        return new Set<number>();
      })();
  addFooter(pdf, layout, generatedAt, summaryPages);
  return pdf.output('blob');
}

export async function generateMultiProjectPDF(projects: Project[], mode: PdfExportMode = 'full'): Promise<Blob> {
  const pdf = new jsPDF('p', 'mm', 'a4');
  const logo = await loadLogoAssets();
  const layout = createLayout(pdf);
  const generatedAt = getGeneratedAt();

  const summaryPages = new Set<number>();
  let renderedProjectCount = 0;
  for (const project of projects) {
    const exportProject = filterProjectForMode(project, mode);

    if (renderedProjectCount > 0) {
      pdf.addPage();
    }

    if (hasRenderableContent(exportProject, mode)) {
      const projectSummaryPages = await renderProjectDetailPages(pdf, exportProject, mode, logo, layout, true);
      for (const page of projectSummaryPages) {
        summaryPages.add(page);
      }
    } else {
      const messageY = renderCoverPage(pdf, exportProject, logo, layout, true);
      renderEmptyIssuesMessage(pdf, layout, messageY, getEmptyProjectMessage(mode));
    }

    renderedProjectCount += 1;
  }

  if (renderedProjectCount === 0) {
    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(10);
    pdf.setTextColor(71, 85, 105);
    pdf.text(
      mode === 'issues'
        ? 'No issues recorded for the selected projects.'
        : 'No checklist content recorded for the selected projects.',
      layout.margin,
      layout.contentTop
    );
    pdf.setTextColor(0, 0, 0);
  }

  addFooter(pdf, layout, generatedAt, summaryPages);
  return pdf.output('blob');
}

export function downloadPDF(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  URL.revokeObjectURL(url);
}
