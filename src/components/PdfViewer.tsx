import React, { useCallback, useEffect, useRef, useState } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import {
  ArrowLeft,
  Download,
  Eraser,
  Hand,
  Highlighter,
  MessageSquarePlus,
  Moon,
  MoreHorizontal,
  PenTool,
  Redo2,
  Sun,
  Trash2,
  Type,
  Undo2,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type {
  AnnotationItem,
  NormalizedPoint,
  NormalizedRect,
  NoteFileItem,
  ToolMode,
} from '../types';
import { buildAnnotatedPdfBytes, triggerBlobDownload } from '../services/pdfExport';
import { sanitizeId } from '../services/offlineDb';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

interface PdfViewerProps {
  file: NoteFileItem;
  pdfBuffer: ArrayBuffer;
  annotations: AnnotationItem[];
  previewOnly?: boolean;
  viewerLabel?: string;
  initialTool?: ToolMode;
  isDarkTheme: boolean;
  onClose: () => void;
  onAddAnnotation: (ann: AnnotationItem) => Promise<void>;
  onUpdateAnnotation: (ann: AnnotationItem) => Promise<void>;
  onDeleteAnnotation: (id: string) => Promise<void>;
  onOpenWith: (file: NoteFileItem) => void;
  onExportReady?: (filename: string, bytes: Uint8Array) => void;
}

const PEN_COLORS = [
  { id: 'yellow', hex: '#FACC15', label: 'Yellow' },
  { id: 'sky', hex: '#38BDF8', label: 'Sky Blue' },
  { id: 'rose', hex: '#FB7185', label: 'Rose' },
  { id: 'emerald', hex: '#34D399', label: 'Green' },
  { id: 'ink', hex: '#1E293B', label: 'Dark Ink' },
];

const STROKE_WIDTHS = [2, 4, 8];

interface PageViewProps {
  pdfDoc: pdfjsLib.PDFDocumentProxy;
  pageNumber: number;
  availWidth: number;
  zoomMultiplier: number;
  nightPaper: boolean;
  tool: ToolMode;
  color: string;
  strokeWidth: number;
  annotations: AnnotationItem[];
  fileId: string;
  onCommitAnnotation: (ann: AnnotationItem) => void;
  onDeleteAnnotation: (id: string) => void;
  onSelectNote: (ann: AnnotationItem) => void;
  onCreateNoteAt: (pageNumber: number, pt: NormalizedPoint) => void;
}

const PdfPageView: React.FC<PageViewProps> = ({
  pdfDoc,
  pageNumber,
  availWidth,
  zoomMultiplier,
  nightPaper,
  tool,
  color,
  strokeWidth,
  annotations,
  fileId,
  onCommitAnnotation,
  onDeleteAnnotation,
  onSelectNote,
  onCreateNoteAt,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const pdfCanvasRef = useRef<HTMLCanvasElement>(null);
  const textLayerRef = useRef<HTMLDivElement>(null);
  const inkCanvasRef = useRef<HTMLCanvasElement>(null);

  const [dims, setDims] = useState({ width: Math.max(280, availWidth), height: Math.round(Math.max(280, availWidth) * 1.35) });
  const [pageScale, setPageScale] = useState(1);
  const [isNearViewport, setIsNearViewport] = useState(pageNumber <= 3);
  const drawingRef = useRef<{
    active: boolean;
    pointerId: number | null;
    points: NormalizedPoint[];
  }>({ active: false, pointerId: null, points: [] });

  // Lazy-render pages near the viewport so 40+ page PDFs scroll smoothly
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setIsNearViewport(true);
        }
      },
      { rootMargin: '900px 0px' }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Measure page dimensions & render PDF page + selectable text layer
  useEffect(() => {
    let cancelled = false;
    let renderTask: pdfjsLib.RenderTask | null = null;

    async function renderPage() {
      const page = await pdfDoc.getPage(pageNumber);
      if (cancelled) return;

      const baseViewport = page.getViewport({ scale: 1 });
      const fitScale = Math.min(2.0, Math.max(0.15, availWidth / baseViewport.width));
      const computedScale = fitScale * zoomMultiplier;
      const viewport = page.getViewport({ scale: computedScale });
      const dpr = Math.min(window.devicePixelRatio || 1, 2.5);

      setPageScale(computedScale);
      setDims({ width: viewport.width, height: viewport.height });

      if (!isNearViewport) return;

      const canvas = pdfCanvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      canvas.width = Math.floor(viewport.width * dpr);
      canvas.height = Math.floor(viewport.height * dpr);
      canvas.style.width = `${viewport.width}px`;
      canvas.style.height = `${viewport.height}px`;

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      renderTask = page.render({ canvasContext: ctx, viewport, canvas });
      await renderTask.promise;
      if (cancelled) return;

      // Render selectable text spans
      const textDiv = textLayerRef.current;
      if (textDiv) {
        textDiv.innerHTML = '';
        const textContent = await page.getTextContent();
        if (cancelled) return;

        for (const item of textContent.items) {
          if (!('str' in item) || !item.str) continue;
          const tx = pdfjsLib.Util.transform(viewport.transform, item.transform);
          const fontHeight = Math.hypot(tx[2], tx[3]);
          const span = document.createElement('span');
          span.textContent = item.str;
          span.style.left = `${tx[4]}px`;
          span.style.top = `${tx[5] - fontHeight}px`;
          span.style.fontSize = `${fontHeight}px`;
          span.style.fontFamily = 'sans-serif';
          const angle = Math.atan2(tx[1], tx[0]);
          if (Math.abs(angle) > 0.001) {
            span.style.transform = `rotate(${angle}rad)`;
          }
          if (item.width > 0) {
            span.style.width = `${item.width * computedScale}px`;
            span.style.display = 'inline-block';
          }
          textDiv.appendChild(span);
        }
      }
    }

    renderPage().catch(() => {
      // Render cancellation is expected when zoom/page changes rapidly
    });

    return () => {
      cancelled = true;
      if (renderTask) {
        try {
          renderTask.cancel();
        } catch {
          // ignore
        }
      }
    };
  }, [pdfDoc, pageNumber, availWidth, zoomMultiplier, isNearViewport]);

  // Draw persisted strokes + highlights on inkCanvas
  const redrawInkCanvas = useCallback(
    (livePoints?: NormalizedPoint[]) => {
      const canvas = inkCanvasRef.current;
      if (!canvas) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
      canvas.width = Math.floor(dims.width * dpr);
      canvas.height = Math.floor(dims.height * dpr);
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, dims.width, dims.height);

      const drawStroke = (
        pts: NormalizedPoint[],
        strokeColor: string,
        widthVal: number,
        alpha: number
      ) => {
        if (pts.length === 0) return;
        ctx.save();
        ctx.globalAlpha = alpha;
        ctx.strokeStyle = strokeColor;
        ctx.fillStyle = strokeColor;
        ctx.lineWidth = Math.max(1.2, widthVal * Math.max(0.55, pageScale));
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';

        if (pts.length === 1) {
          ctx.beginPath();
          ctx.arc(
            pts[0].x * dims.width,
            pts[0].y * dims.height,
            Math.max(1, (widthVal * Math.max(0.55, pageScale)) / 2),
            0,
            Math.PI * 2
          );
          ctx.fill();
          ctx.restore();
          return;
        }

        ctx.beginPath();
        ctx.moveTo(pts[0].x * dims.width, pts[0].y * dims.height);
        for (let i = 1; i < pts.length - 1; i++) {
          const xc = ((pts[i].x + pts[i + 1].x) / 2) * dims.width;
          const yc = ((pts[i].y + pts[i + 1].y) / 2) * dims.height;
          ctx.quadraticCurveTo(pts[i].x * dims.width, pts[i].y * dims.height, xc, yc);
        }
        const last = pts[pts.length - 1];
        ctx.lineTo(last.x * dims.width, last.y * dims.height);
        ctx.stroke();
        ctx.restore();
      };

      for (const ann of annotations) {
        if (ann.kind === 'text-highlight') {
          ctx.save();
          ctx.globalAlpha = 0.36;
          ctx.fillStyle = ann.color;
          for (const r of ann.rects) {
            ctx.fillRect(
              r.x * dims.width,
              r.y * dims.height,
              r.w * dims.width,
              r.h * dims.height
            );
          }
          ctx.restore();
        } else if (ann.kind === 'pen' || ann.kind === 'highlighter') {
          drawStroke(ann.points, ann.color, ann.strokeWidth, ann.opacity);
        }
      }

      if (livePoints && livePoints.length > 0) {
        const isMarker = tool === 'highlighter';
        drawStroke(
          livePoints,
          color,
          isMarker ? Math.max(14, strokeWidth * 3.5) : strokeWidth,
          isMarker ? 0.35 : 0.95
        );
      }
    },
    [annotations, dims.height, dims.width, pageScale, tool, color, strokeWidth]
  );

  useEffect(() => {
    redrawInkCanvas();
  }, [redrawInkCanvas]);

  const toNormalized = (clientX: number, clientY: number): NormalizedPoint => {
    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect || rect.width === 0 || rect.height === 0) return { x: 0, y: 0 };
    return {
      x: Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)),
      y: Math.max(0, Math.min(1, (clientY - rect.top) / rect.height)),
    };
  };

  const eraseNearPoint = (pt: NormalizedPoint) => {
    const hitRadius = 0.025;
    for (const ann of annotations) {
      if (ann.kind === 'text-highlight') {
        const hitRect = ann.rects.some(
          (r) =>
            pt.x >= r.x - 0.01 &&
            pt.x <= r.x + r.w + 0.01 &&
            pt.y >= r.y - 0.01 &&
            pt.y <= r.y + r.h + 0.01
        );
        if (hitRect) {
          onDeleteAnnotation(ann.id);
          return;
        }
      } else {
        const hitPt = ann.points.some(
          (p) => Math.hypot(p.x - pt.x, p.y - pt.y) <= hitRadius
        );
        if (hitPt) {
          onDeleteAnnotation(ann.id);
          return;
        }
      }
    }
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (tool === 'hand' || tool === 'text-highlight') return;
    e.preventDefault();

    const pt = toNormalized(e.clientX, e.clientY);
    if (tool === 'note') {
      onCreateNoteAt(pageNumber, pt);
      return;
    }
    if (tool === 'eraser') {
      drawingRef.current = { active: true, pointerId: e.pointerId, points: [] };
      eraseNearPoint(pt);
      return;
    }

    e.currentTarget.setPointerCapture(e.pointerId);
    drawingRef.current = {
      active: true,
      pointerId: e.pointerId,
      points: [pt],
    };
    redrawInkCanvas([pt]);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!drawingRef.current.active || drawingRef.current.pointerId !== e.pointerId) return;
    const pt = toNormalized(e.clientX, e.clientY);

    if (tool === 'eraser') {
      eraseNearPoint(pt);
      return;
    }

    const pts = drawingRef.current.points;
    const last = pts[pts.length - 1];
    if (last && Math.hypot(pt.x - last.x, pt.y - last.y) < 0.0025) return;
    if (pts.length >= 490) return; // Bounded to stay well under Firestore 500-point limit

    pts.push(pt);
    redrawInkCanvas(pts);
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!drawingRef.current.active || drawingRef.current.pointerId !== e.pointerId) return;
    const pts = [...drawingRef.current.points];
    drawingRef.current = { active: false, pointerId: null, points: [] };

    if (tool === 'eraser' || pts.length === 0) return;

    const isMarker = tool === 'highlighter';
    const now = Date.now();
    onCommitAnnotation({
      id: sanitizeId('ann'),
      fileId,
      pageNumber,
      kind: isMarker ? 'highlighter' : 'pen',
      color,
      strokeWidth: isMarker ? Math.max(14, strokeWidth * 3.5) : strokeWidth,
      opacity: isMarker ? 0.35 : 0.95,
      points: pts,
      rects: [],
      noteText: '',
      createdAtMs: now,
      updatedAtMs: now,
      synced: false,
    });
  };

  // Handle text selection highlighting when tool === 'text-highlight'
  const handleTextMouseUp = () => {
    if (tool !== 'text-highlight') return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !containerRef.current) return;

    const containerRect = containerRef.current.getBoundingClientRect();
    const range = sel.getRangeAt(0);
    const clientRects = Array.from(range.getClientRects());
    const normalizedRects: NormalizedRect[] = [];

    for (const r of clientRects) {
      if (r.width < 2 || r.height < 2) continue;
      if (
        r.right < containerRect.left ||
        r.left > containerRect.right ||
        r.bottom < containerRect.top ||
        r.top > containerRect.bottom
      ) {
        continue;
      }
      normalizedRects.push({
        x: Math.max(0, (r.left - containerRect.left) / containerRect.width),
        y: Math.max(0, (r.top - containerRect.top) / containerRect.height),
        w: Math.min(1, r.width / containerRect.width),
        h: Math.min(1, r.height / containerRect.height),
      });
    }

    if (normalizedRects.length > 0) {
      const selectedText = sel.toString().trim().slice(0, 240);
      const now = Date.now();
      onCommitAnnotation({
        id: sanitizeId('hl'),
        fileId,
        pageNumber,
        kind: 'text-highlight',
        color,
        strokeWidth: 0,
        opacity: 0.36,
        points: [],
        rects: normalizedRects.slice(0, 50),
        noteText: selectedText,
        createdAtMs: now,
        updatedAtMs: now,
        synced: false,
      });
      sel.removeAllRanges();
    }
  };

  const isInkInteractive =
    tool === 'pen' || tool === 'highlighter' || tool === 'eraser' || tool === 'note';

  const notePins = annotations.filter((a) => a.kind === 'note' && a.points.length > 0);

  return (
    <div
      ref={containerRef}
      onMouseUp={handleTextMouseUp}
      onTouchEnd={handleTextMouseUp}
      className="relative mx-auto my-4 shadow-xl rounded-sm overflow-hidden bg-white select-none"
      style={{ width: dims.width, height: dims.height }}
    >
      <canvas
        ref={pdfCanvasRef}
        className={`block w-full h-full transition-[filter] duration-200 ${
          nightPaper ? 'invert-[0.91] hue-rotate-180 contrast-[0.95]' : ''
        }`}
      />

      <div
        ref={textLayerRef}
        className={`pdf-text-layer ${
          tool === 'text-highlight' ? 'pointer-events-auto z-20' : 'pointer-events-none z-10'
        }`}
      />

      <canvas
        ref={inkCanvasRef}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        className={`absolute inset-0 w-full h-full ${
          isInkInteractive ? 'z-30 touch-none cursor-crosshair' : 'z-10 pointer-events-none'
        }`}
      />

      {/* Note Pins */}
      {notePins.map((note) => (
        <button
          key={note.id}
          type="button"
          onClick={() => onSelectNote(note)}
          title={note.noteText || 'Note'}
          style={{
            left: `${note.points[0].x * 100}%`,
            top: `${note.points[0].y * 100}%`,
          }}
          className="absolute z-40 -translate-x-1/2 -translate-y-1/2 w-8 h-8 rounded-full bg-amber-400 text-slate-950 shadow-md flex items-center justify-center hover:scale-110 transition-transform ring-2 ring-white"
        >
          <MessageSquarePlus className="w-4 h-4" />
        </button>
      ))}
    </div>
  );
};

export const PdfViewer: React.FC<PdfViewerProps> = ({
  file,
  pdfBuffer,
  annotations,
  previewOnly = false,
  viewerLabel,
  initialTool = 'hand',
  onClose,
  onAddAnnotation,
  onUpdateAnnotation,
  onDeleteAnnotation,
  onOpenWith,
  onExportReady,
}) => {
  const viewportRef = useRef<HTMLElement>(null);
  const [pdfDoc, setPdfDoc] = useState<pdfjsLib.PDFDocumentProxy | null>(null);
  const [numPages, setNumPages] = useState(file.pageCount || 1);
  const [zoomMultiplier, setZoomMultiplier] = useState(1);
  const [availWidth, setAvailWidth] = useState(() =>
    typeof window !== 'undefined'
      ? Math.min(920, Math.max(280, window.innerWidth - (window.innerWidth < 640 ? 16 : 64)))
      : 720
  );
  const [tool, setTool] = useState<ToolMode>(previewOnly ? 'hand' : initialTool);
  const [color, setColor] = useState('#FACC15');
  const [strokeWidth, setStrokeWidth] = useState(4);
  const [nightPaper, setNightPaper] = useState(false);
  const [undoStack, setUndoStack] = useState<AnnotationItem[]>([]);
  const [redoStack, setRedoStack] = useState<AnnotationItem[]>([]);
  const [exporting, setExporting] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Margin note modal state
  const [draftNote, setDraftNote] = useState<{
    existing?: AnnotationItem;
    pageNumber: number;
    point: NormalizedPoint;
    text: string;
  } | null>(null);

  // Measure container width so pages always fit edge-to-edge without cropping
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const updateWidth = () => {
      const horizontalPadding = window.innerWidth < 640 ? 16 : 64;
      const w = Math.min(920, Math.max(280, el.clientWidth - horizontalPadding));
      setAvailWidth(w);
    };
    updateWidth();
    const ro = new ResizeObserver(updateWidth);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    let cancelled = false;
    setLoadError(null);
    const copy = pdfBuffer.slice(0);
    const loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(copy) });
    loadingTask.promise
      .then((doc) => {
        if (cancelled) {
          void loadingTask.destroy();
          return;
        }
        setPdfDoc(doc);
        setNumPages(doc.numPages);
      })
      .catch((err) => {
        if (!cancelled) {
          setLoadError(err instanceof Error ? err.message : 'Unable to parse PDF file.');
        }
      });

    return () => {
      cancelled = true;
      void loadingTask.destroy();
    };
  }, [pdfBuffer]);

  const handleCommitAnnotation = async (ann: AnnotationItem) => {
    setUndoStack((prev) => [...prev.slice(-24), ann]);
    setRedoStack([]);
    await onAddAnnotation(ann);
  };

  const handleUndo = async () => {
    const last = undoStack[undoStack.length - 1];
    if (!last) return;
    setUndoStack((prev) => prev.slice(0, -1));
    setRedoStack((prev) => [...prev, last]);
    await onDeleteAnnotation(last.id);
  };

  const handleRedo = async () => {
    const item = redoStack[redoStack.length - 1];
    if (!item) return;
    setRedoStack((prev) => prev.slice(0, -1));
    setUndoStack((prev) => [...prev, item]);
    await onAddAnnotation(item);
  };

  const handleExportAnnotated = async () => {
    setExporting(true);
    try {
      const outBytes = await buildAnnotatedPdfBytes(pdfBuffer, annotations);
      const baseName = file.name.replace(/\.pdf$/i, '');
      const outName = `${baseName}-annotated.pdf`;
      triggerBlobDownload(outName, outBytes);
      onExportReady?.(outName, outBytes);
    } finally {
      setExporting(false);
    }
  };

  const saveDraftNote = async () => {
    if (!draftNote) return;
    const trimmed = draftNote.text.trim();
    if (!trimmed) {
      setDraftNote(null);
      return;
    }
    const now = Date.now();
    if (draftNote.existing) {
      await onUpdateAnnotation({
        ...draftNote.existing,
        noteText: trimmed.slice(0, 1000),
        updatedAtMs: now,
        synced: false,
      });
    } else {
      const newAnn: AnnotationItem = {
        id: sanitizeId('note'),
        fileId: file.id,
        pageNumber: draftNote.pageNumber,
        kind: 'note',
        color,
        strokeWidth: 0,
        opacity: 1,
        points: [draftNote.point],
        rects: [],
        noteText: trimmed.slice(0, 1000),
        createdAtMs: now,
        updatedAtMs: now,
        synced: false,
      };
      await handleCommitAnnotation(newAnn);
    }
    setDraftNote(null);
  };

  return (
    <div className="fixed inset-0 z-40 flex flex-col bg-slate-100 dark:bg-black text-slate-900 dark:text-white">
      {/* Top Reader Bar */}
      <header className="h-14 shrink-0 px-3 sm:px-5 flex items-center justify-between gap-2 border-b border-slate-200 dark:border-zinc-800 bg-white/95 dark:bg-[#0D0D10]/95 backdrop-blur-md">
        <div className="flex items-center gap-2.5 min-w-0">
          <button
            type="button"
            onClick={onClose}
            className="p-2 rounded-xl hover:bg-slate-100 dark:hover:bg-zinc-800 min-w-[40px] min-h-[40px] flex items-center justify-center shrink-0"
            aria-label="Back to files"
          >
            <ArrowLeft className="w-5 h-5" />
          </button>
          <div className="min-w-0">
            <h1 className="text-sm sm:text-base font-medium truncate">{file.name}</h1>
            <p className="text-[11px] text-slate-500 dark:text-zinc-400 truncate">
              {numPages} {numPages === 1 ? 'page' : 'pages'} · {annotations.length}{' '}
              {annotations.length === 1 ? 'annotation' : 'annotations'}
              {viewerLabel ? ` · ${viewerLabel}` : ''}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={() => setZoomMultiplier((z) => Math.max(0.6, Number((z - 0.15).toFixed(2))))}
            className="flex p-2 rounded-xl hover:bg-slate-100 dark:hover:bg-zinc-800 min-w-[36px] min-h-[36px] items-center justify-center"
            aria-label="Zoom out"
          >
            <ZoomOut className="w-4 h-4" />
          </button>
          <span className="hidden sm:inline-block text-xs text-slate-500 dark:text-zinc-400 w-11 text-center">
            {Math.round(zoomMultiplier * 100)}%
          </span>
          <button
            type="button"
            onClick={() => setZoomMultiplier((z) => Math.min(2.4, Number((z + 0.15).toFixed(2))))}
            className="flex p-2 rounded-xl hover:bg-slate-100 dark:hover:bg-zinc-800 min-w-[36px] min-h-[36px] items-center justify-center"
            aria-label="Zoom in"
          >
            <ZoomIn className="w-4 h-4" />
          </button>

          <button
            type="button"
            onClick={() => setNightPaper((v) => !v)}
            className={`p-2 rounded-xl min-w-[36px] min-h-[36px] flex items-center justify-center transition-colors ${
              nightPaper
                ? 'bg-sky-500/15 text-sky-400'
                : 'hover:bg-slate-100 dark:hover:bg-zinc-800 text-slate-600 dark:text-zinc-300'
            }`}
            title="Invert page colors"
            aria-label="Invert page colors"
          >
            {nightPaper ? <Moon className="w-4 h-4" /> : <Sun className="w-4 h-4" />}
          </button>

          <button
            type="button"
            disabled={exporting}
            onClick={handleExportAnnotated}
            className="inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-2 rounded-xl bg-sky-500 text-white text-xs font-medium hover:bg-sky-600 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0 min-h-[36px]"
          >
            <Download className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">{exporting ? 'Exporting...' : 'Export PDF'}</span>
          </button>

          <button
            type="button"
            onClick={() => onOpenWith(file)}
            className="p-2 rounded-xl hover:bg-slate-100 dark:hover:bg-zinc-800 min-w-[36px] min-h-[36px] flex items-center justify-center"
            aria-label="Open with options"
            title="Open with..."
          >
            <MoreHorizontal className="w-5 h-5" />
          </button>
        </div>
      </header>

      {/* Scrollable PDF Pages Viewport */}
      <main ref={viewportRef} className="flex-1 overflow-auto px-2 sm:px-8 py-3 pb-28">
        {loadError ? (
          <div className="max-w-md mx-auto mt-16 p-6 rounded-2xl border border-red-500/30 bg-red-500/10 text-center space-y-3">
            <p className="text-sm font-medium text-red-500">{loadError}</p>
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 rounded-xl bg-slate-900 dark:bg-white text-white dark:text-black text-xs font-medium"
            >
              Return to File Manager
            </button>
          </div>
        ) : !pdfDoc ? (
          <div className="flex flex-col items-center justify-center py-24 space-y-3">
            <div className="w-8 h-8 rounded-full border-2 border-sky-500 border-t-transparent animate-spin" />
            <p className="text-sm text-slate-500 dark:text-zinc-400">Rendering PDF pages...</p>
          </div>
        ) : (
          Array.from({ length: numPages }, (_, idx) => idx + 1).map((pageNum) => (
            <PdfPageView
              key={pageNum}
              pdfDoc={pdfDoc}
              pageNumber={pageNum}
              availWidth={availWidth}
              zoomMultiplier={zoomMultiplier}
              nightPaper={nightPaper}
              tool={previewOnly ? 'hand' : tool}
              color={color}
              strokeWidth={strokeWidth}
              annotations={annotations.filter((a) => a.pageNumber === pageNum)}
              fileId={file.id}
              onCommitAnnotation={handleCommitAnnotation}
              onDeleteAnnotation={onDeleteAnnotation}
              onSelectNote={(ann) =>
                setDraftNote({
                  existing: ann,
                  pageNumber: ann.pageNumber,
                  point: ann.points[0] || { x: 0.5, y: 0.5 },
                  text: ann.noteText,
                })
              }
              onCreateNoteAt={(pNum, pt) =>
                setDraftNote({ pageNumber: pNum, point: pt, text: '' })
              }
            />
          ))
        )}
      </main>

      {/* Bottom Annotation Dock */}
      {!previewOnly && (
        <div className="fixed bottom-4 left-1/2 -translate-x-1/2 z-40 max-w-[96vw] overflow-x-auto rounded-2xl bg-white/95 dark:bg-[#1C1C20]/95 backdrop-blur-md border border-slate-200 dark:border-zinc-800 shadow-2xl px-2.5 py-2 flex items-center gap-2">
          {/* Tools */}
          <div className="flex items-center gap-1">
            {[
              { id: 'hand' as ToolMode, icon: Hand, label: 'Read' },
              { id: 'text-highlight' as ToolMode, icon: Type, label: 'Highlight' },
              { id: 'pen' as ToolMode, icon: PenTool, label: 'Write' },
              { id: 'highlighter' as ToolMode, icon: Highlighter, label: 'Marker' },
              { id: 'note' as ToolMode, icon: MessageSquarePlus, label: 'Note' },
              { id: 'eraser' as ToolMode, icon: Eraser, label: 'Erase' },
            ].map((item) => {
              const Icon = item.icon;
              const active = tool === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setTool(item.id)}
                  title={item.label}
                  aria-label={item.label}
                  className={`flex items-center gap-1.5 px-2.5 py-2 rounded-xl text-xs font-medium transition-colors whitespace-nowrap shrink-0 min-h-[40px] ${
                    active
                      ? 'bg-sky-500 text-white'
                      : 'text-slate-600 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800'
                  }`}
                >
                  <Icon className="w-4 h-4" />
                  <span className="hidden md:inline">{item.label}</span>
                </button>
              );
            })}
          </div>

          {/* Colors & Stroke Width — expanded only when writing/highlighting */}
          {tool !== 'hand' && (
            <>
              <div className="flex items-center gap-1.5 pl-2 pr-2 border-l border-r border-slate-200 dark:border-zinc-800">
                {PEN_COLORS.map((swatch) => (
                  <button
                    key={swatch.id}
                    type="button"
                    onClick={() => setColor(swatch.hex)}
                    aria-label={swatch.label}
                    title={swatch.label}
                    className={`w-6 h-6 rounded-full transition-transform shrink-0 ${
                      color === swatch.hex
                        ? 'scale-115 ring-2 ring-sky-500 ring-offset-2 ring-offset-white dark:ring-offset-zinc-900'
                        : 'hover:scale-105'
                    }`}
                    style={{ backgroundColor: swatch.hex }}
                  />
                ))}
              </div>

              {(tool === 'pen' || tool === 'highlighter') && (
                <div className="flex items-center gap-1 pr-2 border-r border-slate-200 dark:border-zinc-800">
                  {STROKE_WIDTHS.map((w) => (
                    <button
                      key={w}
                      type="button"
                      onClick={() => setStrokeWidth(w)}
                      aria-label={`Stroke width ${w}px`}
                      className={`w-8 h-8 rounded-lg flex items-center justify-center transition-colors ${
                        strokeWidth === w
                          ? 'bg-slate-200 dark:bg-zinc-700'
                          : 'hover:bg-slate-100 dark:hover:bg-zinc-800'
                      }`}
                    >
                      <span
                        className="rounded-full bg-slate-800 dark:bg-white"
                        style={{ width: w + 3, height: w + 3 }}
                      />
                    </button>
                  ))}
                </div>
              )}

              <div className="flex items-center gap-1">
                <button
                  type="button"
                  disabled={undoStack.length === 0}
                  onClick={handleUndo}
                  aria-label="Undo"
                  className="p-2 rounded-xl hover:bg-slate-100 dark:hover:bg-zinc-800 disabled:opacity-30 min-w-[38px] min-h-[38px] flex items-center justify-center"
                >
                  <Undo2 className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  disabled={redoStack.length === 0}
                  onClick={handleRedo}
                  aria-label="Redo"
                  className="p-2 rounded-xl hover:bg-slate-100 dark:hover:bg-zinc-800 disabled:opacity-30 min-w-[38px] min-h-[38px] flex items-center justify-center"
                >
                  <Redo2 className="w-4 h-4" />
                </button>
              </div>
            </>
          )}
        </div>
      )}

      {/* Margin Note Modal */}
      {draftNote && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
          onClick={() => setDraftNote(null)}
        >
          <div
            className="w-full max-w-sm rounded-2xl bg-white dark:bg-[#1C1C20] border border-slate-200 dark:border-zinc-800 p-5 shadow-2xl space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold">
                {draftNote.existing ? 'Edit Page Note' : `Add Note · Page ${draftNote.pageNumber}`}
              </h3>
              {draftNote.existing && (
                <button
                  type="button"
                  onClick={async () => {
                    if (draftNote.existing) {
                      await onDeleteAnnotation(draftNote.existing.id);
                    }
                    setDraftNote(null);
                  }}
                  className="p-1.5 rounded-lg text-red-500 hover:bg-red-500/10"
                  aria-label="Delete note"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              )}
            </div>
            <textarea
              autoFocus
              rows={3}
              maxLength={1000}
              value={draftNote.text}
              onChange={(e) =>
                setDraftNote((prev) => (prev ? { ...prev, text: e.target.value } : null))
              }
              placeholder="Write a margin note or formula reminder..."
              className="w-full rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-900 px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-sky-500"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setDraftNote(null)}
                className="px-3.5 py-2 rounded-xl text-xs font-medium text-slate-600 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={saveDraftNote}
                className="px-4 py-2 rounded-xl text-xs font-medium bg-sky-500 text-white hover:bg-sky-600"
              >
                Save Note
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
