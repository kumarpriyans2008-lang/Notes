import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { flushSync } from 'react-dom';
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

const MIN_ZOOM = 0.5;
const MAX_ZOOM = 4;
const MAX_DPR = 2;
const MAX_CANVAS_PIXELS = 14_000_000; // keeps big zoomed pages from exhausting phone memory
const EMPTY_ANNOTATIONS: AnnotationItem[] = [];

const clampZoom = (z: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z));

function fitScaleFor(availWidth: number, naturalWidth: number) {
  return Math.min(2.0, Math.max(0.15, availWidth / naturalWidth));
}

function pickDpr(cssWidth: number, cssHeight: number) {
  let dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
  const pixels = cssWidth * cssHeight * dpr * dpr;
  if (pixels > MAX_CANVAS_PIXELS) dpr = Math.sqrt(MAX_CANVAS_PIXELS / (cssWidth * cssHeight));
  return Math.max(0.5, dpr);
}

interface PageViewProps {
  pdfDoc: pdfjsLib.PDFDocumentProxy;
  pageNumber: number;
  scrollRoot: HTMLElement;
  availWidth: number;
  /** Zoom used for layout (changes instantly while zooming). */
  zoom: number;
  /** Zoom used for rasterising (debounced so rapid zooming does not re-render every step). */
  renderZoom: number;
  defaultSize: { w: number; h: number };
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

const PdfPageViewInner: React.FC<PageViewProps> = ({
  pdfDoc,
  pageNumber,
  scrollRoot,
  availWidth,
  zoom,
  renderZoom,
  defaultSize,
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

  // Natural (scale 1) page size. Starts from page 1's size so the whole document can be laid out
  // instantly without loading every page; corrected when the page itself is first loaded.
  const [natural, setNatural] = useState(defaultSize);
  // A page is "active" while it is within a few screens of the viewport. Inactive pages free their canvases.
  const [active, setActive] = useState(pageNumber <= 2);

  const fit = fitScaleFor(availWidth, natural.w);
  const layoutScale = fit * zoom;
  const renderScale = fit * renderZoom;
  const layoutW = natural.w * layoutScale;
  const layoutH = natural.h * layoutScale;
  const renderW = natural.w * renderScale;
  const renderH = natural.h * renderScale;

  const drawingRef = useRef<{
    active: boolean;
    pointerId: number | null;
    points: NormalizedPoint[];
  }>({ active: false, pointerId: null, points: [] });

  // Activate pages near the viewport (root MUST be the scroll container, otherwise rootMargin is
  // clipped by it and pages only start rendering once they are already on screen).
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const nearObserver = new IntersectionObserver(
      (entries) => {
        const last = entries[entries.length - 1];
        if (last?.isIntersecting) setActive(true);
      },
      { root: scrollRoot, rootMargin: '1400px 0px' }
    );
    const farObserver = new IntersectionObserver(
      (entries) => {
        const last = entries[entries.length - 1];
        if (last && !last.isIntersecting) setActive(false);
      },
      { root: scrollRoot, rootMargin: '4500px 0px' }
    );
    nearObserver.observe(el);
    farObserver.observe(el);
    return () => {
      nearObserver.disconnect();
      farObserver.disconnect();
    };
  }, [scrollRoot]);

  // Rasterise the page. Draws into an offscreen canvas first and then swaps it in, so zooming never
  // shows a blank flash.
  useEffect(() => {
    const canvas = pdfCanvasRef.current;
    if (!canvas) return;

    if (!active) {
      if (canvas.width > 1) {
        canvas.width = 1;
        canvas.height = 1;
      }
      return;
    }

    let cancelled = false;
    let renderTask: pdfjsLib.RenderTask | null = null;

    (async () => {
      const page = await pdfDoc.getPage(pageNumber);
      if (cancelled) return;

      const base = page.getViewport({ scale: 1 });
      setNatural((prev) =>
        Math.abs(prev.w - base.width) > 0.5 || Math.abs(prev.h - base.height) > 0.5
          ? { w: base.width, h: base.height }
          : prev
      );

      const cssScale = fitScaleFor(availWidth, base.width) * renderZoom;
      const dpr = pickDpr(base.width * cssScale, base.height * cssScale);
      const viewport = page.getViewport({ scale: cssScale * dpr });

      const off = document.createElement('canvas');
      off.width = Math.max(1, Math.floor(viewport.width));
      off.height = Math.max(1, Math.floor(viewport.height));
      const offCtx = off.getContext('2d');
      if (!offCtx) return;

      renderTask = page.render({ canvasContext: offCtx, viewport, canvas: off });
      await renderTask.promise;
      if (cancelled) return;

      const target = pdfCanvasRef.current;
      const targetCtx = target?.getContext('2d');
      if (!target || !targetCtx) return;
      target.width = off.width;
      target.height = off.height;
      targetCtx.drawImage(off, 0, 0);
    })().catch(() => {
      // Render cancellation is expected when zoom/scroll changes quickly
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
  }, [pdfDoc, pageNumber, availWidth, renderZoom, active]);

  // Selectable text layer is only needed for the "Highlight" tool, so it is only built then.
  const wantText = tool === 'text-highlight';
  useEffect(() => {
    const textDiv = textLayerRef.current;
    if (!textDiv) return;
    if (!active || !wantText) {
      if (textDiv.firstChild) textDiv.textContent = '';
      return;
    }

    let cancelled = false;
    (async () => {
      const page = await pdfDoc.getPage(pageNumber);
      if (cancelled) return;
      const base = page.getViewport({ scale: 1 });
      const computedScale = fitScaleFor(availWidth, base.width) * renderZoom;
      const viewport = page.getViewport({ scale: computedScale });
      const textContent = await page.getTextContent();
      if (cancelled) return;

      const frag = document.createDocumentFragment();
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
        frag.appendChild(span);
      }
      textDiv.textContent = '';
      textDiv.appendChild(frag);
    })().catch(() => {
      // ignore
    });

    return () => {
      cancelled = true;
    };
  }, [pdfDoc, pageNumber, availWidth, renderZoom, active, wantText]);

  const isInkInteractive =
    tool === 'pen' || tool === 'highlighter' || tool === 'eraser' || tool === 'note';
  const needsInk = active && (annotations.length > 0 || isInkInteractive);

  // Draw persisted strokes + highlights on inkCanvas
  const redrawInkCanvas = useCallback(
    (livePoints?: NormalizedPoint[]) => {
      const canvas = inkCanvasRef.current;
      if (!canvas) return;

      if (!needsInk) {
        if (canvas.width > 1) {
          canvas.width = 1;
          canvas.height = 1;
        }
        return;
      }

      const dpr = pickDpr(renderW, renderH);
      const pxW = Math.max(1, Math.floor(renderW * dpr));
      const pxH = Math.max(1, Math.floor(renderH * dpr));
      // Only resize when needed: assigning width/height reallocates and clears the bitmap.
      if (canvas.width !== pxW || canvas.height !== pxH) {
        canvas.width = pxW;
        canvas.height = pxH;
      }
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, renderW, renderH);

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
        ctx.lineWidth = Math.max(1.2, widthVal * Math.max(0.55, renderScale));
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';

        if (pts.length === 1) {
          ctx.beginPath();
          ctx.arc(
            pts[0].x * renderW,
            pts[0].y * renderH,
            Math.max(1, (widthVal * Math.max(0.55, renderScale)) / 2),
            0,
            Math.PI * 2
          );
          ctx.fill();
          ctx.restore();
          return;
        }

        ctx.beginPath();
        ctx.moveTo(pts[0].x * renderW, pts[0].y * renderH);
        for (let i = 1; i < pts.length - 1; i++) {
          const xc = ((pts[i].x + pts[i + 1].x) / 2) * renderW;
          const yc = ((pts[i].y + pts[i + 1].y) / 2) * renderH;
          ctx.quadraticCurveTo(pts[i].x * renderW, pts[i].y * renderH, xc, yc);
        }
        const last = pts[pts.length - 1];
        ctx.lineTo(last.x * renderW, last.y * renderH);
        ctx.stroke();
        ctx.restore();
      };

      for (const ann of annotations) {
        if (ann.kind === 'text-highlight') {
          ctx.save();
          ctx.globalAlpha = 0.36;
          ctx.fillStyle = ann.color;
          for (const r of ann.rects) {
            ctx.fillRect(r.x * renderW, r.y * renderH, r.w * renderW, r.h * renderH);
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
    [annotations, needsInk, renderW, renderH, renderScale, tool, color, strokeWidth]
  );

  useEffect(() => {
    redrawInkCanvas();
  }, [redrawInkCanvas]);

  // Coalesce live-stroke redraws to one per animation frame
  const redrawRef = useRef(redrawInkCanvas);
  redrawRef.current = redrawInkCanvas;
  const rafRef = useRef(0);
  const livePtsRef = useRef<NormalizedPoint[] | undefined>(undefined);
  const scheduleLiveRedraw = (pts: NormalizedPoint[]) => {
    livePtsRef.current = pts;
    if (rafRef.current) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = 0;
      redrawRef.current(livePtsRef.current);
    });
  };
  useEffect(
    () => () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
    },
    []
  );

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
    scheduleLiveRedraw([pt]);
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
    scheduleLiveRedraw(pts);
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
