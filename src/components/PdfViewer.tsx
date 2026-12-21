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
import {
  ArrowLeft,
  ChevronsUpDown,
  Download,
  Eraser,
  Hand,
  Highlighter,
  Maximize2,
  MessageSquarePlus,
  Minimize2,
  Moon,
  MoreHorizontal,
  PenTool,
  Redo2,
  Sun,
  Trash2,
  Type,
  Undo2,
  X,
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
import { StudyBuddy, type PageContext } from './StudyBuddy';

pdfjsLib.GlobalWorkerOptions.workerSrc = '/pdf.worker.min.mjs';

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
  backInterceptorRef?: React.MutableRefObject<(() => boolean) | null>;
}

const PEN_COLORS = [
  { id: 'yellow', hex: '#FACC15', label: 'Yellow' },
  { id: 'sky', hex: '#38BDF8', label: 'Sky Blue' },
  { id: 'rose', hex: '#FB7185', label: 'Rose' },
  { id: 'emerald', hex: '#34D399', label: 'Green' },
  { id: 'ink', hex: '#1E293B', label: 'Dark Ink' },
];

const STROKE_WIDTHS = [2, 4, 8];

const MIN_ZOOM = 0.4;
const MAX_ZOOM = 5;
const EMPTY_ANNOTATIONS: AnnotationItem[] = [];

const clampZoom = (z: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z));

function isMobileViewport() {
  return typeof window !== 'undefined' && window.innerWidth < 768;
}

const PDF_LAYOUT_KEY = 'notes-pdf-layout';
type PdfLayoutMode = 'vertical' | 'horizontal';

function loadPdfLayout(): PdfLayoutMode {
  try {
    return localStorage.getItem(PDF_LAYOUT_KEY) === 'horizontal' ? 'horizontal' : 'vertical';
  } catch {
    return 'vertical';
  }
}

function bucketWidth(w: number) {
  return Math.max(240, Math.round(w / 8) * 8);
}

function fitScaleFor(availWidth: number, naturalWidth: number) {
  return Math.min(4, Math.max(0.15, availWidth / naturalWidth));
}

function pickDpr(cssWidth: number, cssHeight: number, forceOne = false) {
  if (forceOne) return 1;
  const mobile = isMobileViewport();
  const maxDpr = mobile ? 1.75 : 2;
  const maxPixels = mobile ? 4_500_000 : 12_000_000;
  let dpr = Math.min(window.devicePixelRatio || 1, maxDpr);
  const pixels = cssWidth * cssHeight * dpr * dpr;
  if (pixels > maxPixels) dpr = Math.sqrt(maxPixels / Math.max(1, cssWidth * cssHeight));
  return Math.max(0.75, dpr);
}

/** Sub-0.05ms check: detects a 100% transparent/unpainted canvas so blank renders never get cached as done. */
function isCanvasBlank(canvas: HTMLCanvasElement): boolean {
  const ctx = canvas.getContext('2d');
  if (!ctx || canvas.width < 2 || canvas.height < 2) return true;
  try {
    for (let ry = 1; ry <= 4; ry++) {
      const y = Math.min(canvas.height - 1, Math.floor((canvas.height * ry) / 5));
      for (let rx = 1; rx <= 4; rx++) {
        const x = Math.min(canvas.width - 1, Math.floor((canvas.width * rx) / 5));
        const px = ctx.getImageData(x, y, 1, 1).data;
        if (px[3] > 0) return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

type CachedBitmapSource = ImageBitmap | HTMLCanvasElement;

interface CachedPageBitmap {
  pageNumber: number;
  width: number;
  height: number;
  pixels: number;
  renderKey: string;
  isFullRes: boolean;
  source: CachedBitmapSource;
}

/**
 * Pixel-budgeted LRU cache of rendered page bitmaps so scrolling back to previously
 * viewed slides paints in <1ms and zooming/resizing shows an instant placeholder
 * instead of a blank spinner.
 */
class PdfBitmapCache {
  private entries = new Map<number, CachedPageBitmap>();
  private totalPixels = 0;
  private readonly maxPixels: number;
  private readonly maxEntries: number;

  constructor(maxPixels: number, maxEntries: number) {
    this.maxPixels = maxPixels;
    this.maxEntries = maxEntries;
  }

  get(pageNumber: number): CachedPageBitmap | undefined {
    const entry = this.entries.get(pageNumber);
    if (!entry) return undefined;
    // Touch for LRU ordering
    this.entries.delete(pageNumber);
    this.entries.set(pageNumber, entry);
    return entry;
  }

  set(entry: CachedPageBitmap) {
    const prev = this.entries.get(entry.pageNumber);
    if (prev) {
      if (prev.source !== entry.source) this.releaseSource(prev.source);
      this.totalPixels = Math.max(0, this.totalPixels - prev.pixels);
      this.entries.delete(entry.pageNumber);
    }
    if (entry.pixels > this.maxPixels) {
      this.releaseSource(entry.source);
      return;
    }
    this.entries.set(entry.pageNumber, entry);
    this.totalPixels += entry.pixels;
    this.evictIfNeeded();
  }

  private evictIfNeeded() {
    while (
      this.entries.size > 1 &&
      (this.totalPixels > this.maxPixels || this.entries.size > this.maxEntries)
    ) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (oldest) {
        this.totalPixels = Math.max(0, this.totalPixels - oldest.pixels);
        this.releaseSource(oldest.source);
      }
    }
  }

  private releaseSource(source: CachedBitmapSource) {
    try {
      if (typeof ImageBitmap !== 'undefined' && source instanceof ImageBitmap) {
        source.close();
      } else if (source instanceof HTMLCanvasElement) {
        source.width = 0;
        source.height = 0;
      }
    } catch {
      // ignore
    }
  }

  clear() {
    for (const entry of this.entries.values()) {
      this.releaseSource(entry.source);
    }
    this.entries.clear();
    this.totalPixels = 0;
  }
}

interface RenderJob {
  id: number;
  pageNumber: number;
  /** Lower number = higher priority (0: on-screen, 1: adjacent, 2: prefetch, 3: HiDPI upgrade). */
  isUpgrade: boolean;
  cancelled: boolean;
  preempted: boolean;
  abortActive?: () => void;
  run: () => Promise<void>;
  resolve: () => void;
  reject: (err: unknown) => void;
}

/**
 * Directional, preemptive priority queue for PDF.js rasterisation:
 * - Always renders on-screen pages first, then pages ahead in the scroll direction.
 * - Preempts far off-screen active renders when the user jumps/scrolls to a new page
 *   so PDF.js's single worker immediately focuses on what is actually visible.
 */
class PdfRenderQueue {
  private queue: RenderJob[] = [];
  private active = new Set<RenderJob>();
  private nextId = 1;
  private readonly maxConcurrent: number;
  private readonly getCurrentPage: () => number;
  private readonly getScrollDir: () => number;
  private readonly isVisible: (pageNumber: number) => boolean;

  constructor(
    maxConcurrent: number,
    getCurrentPage: () => number,
    getScrollDir: () => number,
    isVisible: (pageNumber: number) => boolean
  ) {
    this.maxConcurrent = maxConcurrent;
    this.getCurrentPage = getCurrentPage;
    this.getScrollDir = getScrollDir;
    this.isVisible = isVisible;
  }

  private jobScore(job: RenderJob, target: number, dir: number) {
    const dist = Math.abs(job.pageNumber - target);
    const vis = this.isVisible(job.pageNumber);
    const tier = vis ? (job.isUpgrade ? 2 : 0) : job.isUpgrade ? 4 : dist <= 2 ? 1 : 3;
    const aheadBonus = dir !== 0 && (job.pageNumber - target) * dir > 0 ? -0.35 : 0;
    return tier * 1000 + dist + aheadBonus;
  }

  enqueue(
    pageNumber: number,
    run: () => Promise<void>,
    opts?: { isUpgrade?: boolean; onPreempt?: () => void }
  ) {
    let job!: RenderJob;
    const promise = new Promise<void>((resolve, reject) => {
      job = {
        id: this.nextId++,
        pageNumber,
        isUpgrade: Boolean(opts?.isUpgrade),
        cancelled: false,
        preempted: false,
        abortActive: opts?.onPreempt,
        run,
        resolve,
        reject,
      };
    });
    this.queue.push(job);
    this.reprioritize();
    return {
      promise,
      cancel: () => {
        job.cancelled = true;
        const idx = this.queue.indexOf(job);
        if (idx >= 0) {
          this.queue.splice(idx, 1);
          job.resolve();
        }
      },
    };
  }

  /** Re-score queued jobs and preempt far background jobs if a visible page is waiting. */
  reprioritize() {
    const target = this.getCurrentPage();
    if (this.active.size >= this.maxConcurrent && this.queue.length > 0) {
      const hasUrgent = this.queue.some(
        (j) => !j.cancelled && !j.isUpgrade && (this.isVisible(j.pageNumber) || Math.abs(j.pageNumber - target) <= 1)
      );
      if (hasUrgent) {
        for (const running of this.active) {
          if (running.preempted || running.cancelled) continue;
          const far = Math.abs(running.pageNumber - target) >= 3 && !this.isVisible(running.pageNumber);
          if (far || running.isUpgrade) {
            running.preempted = true;
            running.abortActive?.();
          }
        }
      }
    }
    this.pump();
  }

  private pump() {
    while (this.active.size < this.maxConcurrent && this.queue.length > 0) {
      const target = this.getCurrentPage();
      const dir = this.getScrollDir();
      let bestIdx = 0;
      let bestScore = this.jobScore(this.queue[0], target, dir);
      for (let i = 1; i < this.queue.length; i++) {
        const s = this.jobScore(this.queue[i], target, dir);
        if (s < bestScore) {
          bestScore = s;
          bestIdx = i;
        }
      }
      const [job] = this.queue.splice(bestIdx, 1);
      if (job.cancelled) {
        job.resolve();
        continue;
      }
      this.active.add(job);
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        this.active.delete(job);
        this.pump();
      };
      // Safety net so one heavy/corrupt page can never deadlock the entire viewer
      const timeoutId = window.setTimeout(() => {
        if (!settled) {
          console.warn(`[PdfRenderQueue] page ${job.pageNumber} timed out; releasing slot`);
          job.abortActive?.();
          job.resolve();
          finish();
        }
      }, 15_000);
      job
        .run()
        .then(
          () => {
            if (!settled) {
              if (job.preempted && !job.cancelled) {
                job.preempted = false;
                this.queue.push(job);
              } else {
                job.resolve();
              }
            }
          },
          (err) => {
            if (!settled) {
              if (job.preempted && !job.cancelled) {
                job.preempted = false;
                this.queue.push(job);
              } else {
                job.reject(err);
              }
            }
          }
        )
        .finally(() => {
          window.clearTimeout(timeoutId);
          finish();
        });
    }
  }
}

interface PageViewProps {
  pdfDoc: pdfjsLib.PDFDocumentProxy;
  renderQueue: PdfRenderQueue;
  bitmapCache: PdfBitmapCache;
  pageNumber: number;
  initialActive: boolean;
  scrollRoot: HTMLElement;
  availWidth: number;
  layoutMode: PdfLayoutMode;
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
  onVisibilityChange: (pageNumber: number, visible: boolean) => void;
  onCommitAnnotation: (ann: AnnotationItem) => void;
  onDeleteAnnotation: (id: string) => void;
  onSelectNote: (ann: AnnotationItem) => void;
  onCreateNoteAt: (pageNumber: number, pt: NormalizedPoint) => void;
}

const PdfPageViewInner: React.FC<PageViewProps> = ({
  pdfDoc,
  renderQueue,
  bitmapCache,
  pageNumber,
  initialActive,
  scrollRoot,
  availWidth,
  layoutMode,
  zoom,
  renderZoom,
  defaultSize,
  nightPaper,
  tool,
  color,
  strokeWidth,
  annotations,
  fileId,
  onVisibilityChange,
  onCommitAnnotation,
  onDeleteAnnotation,
  onSelectNote,
  onCreateNoteAt,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const pdfCanvasRef = useRef<HTMLCanvasElement>(null);
  const textLayerRef = useRef<HTMLDivElement>(null);
  const inkCanvasRef = useRef<HTMLCanvasElement>(null);
  const pageProxyRef = useRef<pdfjsLib.PDFPageProxy | null>(null);
  const hasFullRenderRef = useRef(false);
  const lastRenderKeyRef = useRef('');

  // Natural (scale 1) page size. Starts from the anchor page's size so the whole document lays out
  // instantly without loading every page; corrected when the page itself is first loaded.
  const [natural, setNatural] = useState(defaultSize);
  // A page is "active" while it is near the viewport. Inactive pages free DOM canvases while the
  // bounded LRU bitmap cache keeps recently viewed pages ready for instant (<1ms) revisit.
  const [active, setActive] = useState(initialActive);
  const [rendered, setRendered] = useState(false);
  const [renderFailed, setRenderFailed] = useState(false);
  const [retryToken, setRetryToken] = useState(0);

  const isHoriz = layoutMode === 'horizontal';
  const naturalRef = useRef(natural);
  naturalRef.current = natural;
  // Keep vertical slide stack cleanly fitted across the full landscape width (no cramped side margins)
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

  // Track exact on-screen visibility (for priority 0 rendering) plus generous prefetch/release bands.
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const rr = scrollRoot.getBoundingClientRect();
    const er = el.getBoundingClientRect();
    const isNowVisible = er.bottom >= rr.top && er.top <= rr.bottom;
    onVisibilityChange(pageNumber, isNowVisible);
    if (er.bottom >= rr.top - 1000 && er.top <= rr.bottom + 1000) {
      setActive(true);
    }

    const visObserver = new IntersectionObserver(
      (entries) => {
        const last = entries[entries.length - 1];
        if (last) onVisibilityChange(pageNumber, last.isIntersecting);
      },
      { root: scrollRoot, rootMargin: '80px 0px' }
    );
    const nearObserver = new IntersectionObserver(
      (entries) => {
        const last = entries[entries.length - 1];
        if (last?.isIntersecting) setActive(true);
      },
      { root: scrollRoot, rootMargin: '1000px 0px' }
    );
    const farObserver = new IntersectionObserver(
      (entries) => {
        const last = entries[entries.length - 1];
        if (last && !last.isIntersecting) setActive(false);
      },
      { root: scrollRoot, rootMargin: '3200px 0px' }
    );
    visObserver.observe(el);
    nearObserver.observe(el);
    farObserver.observe(el);
    return () => {
      onVisibilityChange(pageNumber, false);
      visObserver.disconnect();
      nearObserver.disconnect();
      farObserver.disconnect();
    };
  }, [scrollRoot, pageNumber, onVisibilityChange]);

  // Fast cached blit + two-pass progressive rendering (instant 1x preview -> crisp full-DPR upgrade)
  // through the preemptive priority queue.
  useEffect(() => {
    const canvas = pdfCanvasRef.current;
    if (!canvas) return;

    if (!active) {
      if (canvas.width > 0 || hasFullRenderRef.current) {
        canvas.width = 0;
        canvas.height = 0;
        hasFullRenderRef.current = false;
        lastRenderKeyRef.current = '';
        setRendered(false);
        setRenderFailed(false);
      }
      if (pageProxyRef.current) {
        try {
          pageProxyRef.current.cleanup();
        } catch {
          // ignore
        }
        // Drop cleaned-up proxy so returning to this page always gets a live proxy
        pageProxyRef.current = null;
      }
      return;
    }

    const wBucket = bucketWidth(availWidth);
    const renderKey = `${wBucket}_${renderZoom.toFixed(2)}_${retryToken}`;

    const blitToCanvas = (src: CachedBitmapSource, w: number, h: number) => {
      const target = pdfCanvasRef.current;
      const tCtx = target?.getContext('2d');
      if (!target || !tCtx) return false;
      target.width = w;
      target.height = h;
      tCtx.clearRect(0, 0, w, h);
      tCtx.imageSmoothingEnabled = true;
      tCtx.imageSmoothingQuality = 'high';
      tCtx.drawImage(src, 0, 0, w, h);
      return true;
    };

    // Instant <1ms cache hit path!
    const cached = bitmapCache.get(pageNumber);
    if (cached && cached.renderKey === renderKey && cached.isFullRes && retryToken === 0) {
      if (lastRenderKeyRef.current !== renderKey || canvas.width === 0) {
        if (blitToCanvas(cached.source, cached.width, cached.height)) {
          hasFullRenderRef.current = true;
          lastRenderKeyRef.current = renderKey;
          setRendered(true);
          setRenderFailed(false);
        }
      }
      return;
    }

    if (hasFullRenderRef.current && lastRenderKeyRef.current === renderKey && canvas.width > 0) {
      return;
    }

    // Show stale/lower-res cached bitmap immediately so the user NEVER stares at a blank spinner
    // while the crisp version renders in the background.
    let hasPreviewDisplayed = canvas.width > 0;
    if (cached && canvas.width === 0) {
      if (blitToCanvas(cached.source, cached.width, cached.height)) {
        setRendered(true);
        hasPreviewDisplayed = true;
      }
    }

    let cancelled = false;
    let currentTask: pdfjsLib.RenderTask | null = null;
    let retryTimer = 0;
    let upgradeHandle: { cancel: () => void } | null = null;
    setRenderFailed(false);

    const cancelActiveTask = () => {
      if (currentTask) {
        try {
          currentTask.cancel();
        } catch {
          // ignore
        }
        currentTask = null;
      }
    };

    const drawPass = async (
      forceLowDpr: boolean,
      freshProxy: boolean,
      isFullRes: boolean
    ): Promise<{ dpr: number; targetDpr: number } | null> => {
      if (freshProxy) pageProxyRef.current = null;
      const page = pageProxyRef.current ?? (await pdfDoc.getPage(pageNumber));
      pageProxyRef.current = page;
      if (cancelled) return null;

      const base = page.getViewport({ scale: 1 });
      setNatural((prev) =>
        Math.abs(prev.w - base.width) > 2 || Math.abs(prev.h - base.height) > 2
          ? { w: base.width, h: base.height }
          : prev
      );

      const cssScale = fitScaleFor(availWidth, base.width) * renderZoom;
      const targetDpr = pickDpr(base.width * cssScale, base.height * cssScale, false);
      const dpr = forceLowDpr ? Math.min(1, targetDpr) : targetDpr;
      const viewport = page.getViewport({ scale: cssScale * dpr });
      const pxW = Math.max(1, Math.floor(viewport.width));
      const pxH = Math.max(1, Math.floor(viewport.height));

      // Render into an isolated offscreen canvas (avoids PDF.js same-canvas collisions on cancel/zoom)
      const off = document.createElement('canvas');
      off.width = pxW;
      off.height = pxH;
      const offCtx = off.getContext('2d');
      if (!offCtx) return null;
      let shouldReleaseOff = true;
      try {
        currentTask = page.render({ canvasContext: offCtx, canvas: off, viewport, intent: 'display' });
        await currentTask.promise;
        currentTask = null;
        if (cancelled) return null;

        // Guard against silent PDF.js blank/transparent page outputs so they never cache as white squares
        if (isCanvasBlank(off)) {
          throw new Error(`Page ${pageNumber} rendered blank`);
        }

        // Paint straight to screen first for lowest possible time-to-first-pixel
        if (!blitToCanvas(off, pxW, pxH)) return null;
        setRendered(true);
        if (isFullRes) {
          hasFullRenderRef.current = true;
          lastRenderKeyRef.current = renderKey;
        }

        // Cache rendered canvas directly (avoids async ImageBitmap copy & Android GPU texture blanks)
        bitmapCache.set({
          pageNumber,
          width: pxW,
          height: pxH,
          pixels: pxW * pxH,
          renderKey,
          isFullRes,
          source: off,
        });
        shouldReleaseOff = false;

        return { dpr, targetDpr };
      } finally {
        if (shouldReleaseOff) {
          off.width = 0;
          off.height = 0;
        }
      }
    };

    const runWithRetry = async (initialLowDpr: boolean, initialFullRes: boolean) => {
      try {
        return await drawPass(initialLowDpr, false, initialFullRes);
      } catch (err) {
        if (cancelled) return null;
        const name = (err as { name?: string } | null)?.name;
        if (name === 'RenderingCancelledException') return null;
        // Retry once with a fresh page proxy at 1x DPR (recovers stale proxy & mobile GPU caps)
        try {
          return await drawPass(true, true, true);
        } catch (retryErr) {
          if (cancelled) return null;
          const retryName = (retryErr as { name?: string } | null)?.name;
          if (retryName === 'RenderingCancelledException') return null;
          console.error(`[PdfViewer] Failed rendering page ${pageNumber}:`, retryErr);
          if (retryToken === 0) {
            retryTimer = window.setTimeout(() => {
              if (!cancelled) setRetryToken(1);
            }, 400);
          } else {
            setRenderFailed(true);
          }
          return null;
        }
      }
    };

    // Determine whether to do a fast 1x preview pass first and then upgrade to crisp DPR.
    const nat = naturalRef.current;
    const approxFit = fitScaleFor(availWidth, nat.w);
    const approxCssScale = approxFit * renderZoom;
    const approxTargetDpr = pickDpr(nat.w * approxCssScale, nat.h * approxCssScale, false);
    const needTwoPass = !hasPreviewDisplayed && approxTargetDpr > 1.2 && retryToken === 0;

    const mainHandle = renderQueue.enqueue(
      pageNumber,
      async () => {
        if (cancelled) return;
        const res = await runWithRetry(needTwoPass, !needTwoPass);
        if (cancelled || !res) return;

        if (needTwoPass && res.targetDpr > res.dpr + 0.08) {
          upgradeHandle = renderQueue.enqueue(
            pageNumber,
            async () => {
              if (cancelled) return;
              try {
                await drawPass(false, false, true);
              } catch (err) {
                const name = (err as { name?: string } | null)?.name;
                if (name !== 'RenderingCancelledException' && !cancelled) {
                  // Preview is already cleanly visible; mark done so we don't spin or fail
                  hasFullRenderRef.current = true;
                  lastRenderKeyRef.current = renderKey;
                }
              }
            },
            { isUpgrade: true, onPreempt: cancelActiveTask }
          );
        } else if (!hasFullRenderRef.current) {
          hasFullRenderRef.current = true;
          lastRenderKeyRef.current = renderKey;
        }
      },
      { isUpgrade: false, onPreempt: cancelActiveTask }
    );

    return () => {
      cancelled = true;
      window.clearTimeout(retryTimer);
      mainHandle.cancel();
      upgradeHandle?.cancel();
      cancelActiveTask();
    };
  }, [pdfDoc, renderQueue, bitmapCache, pageNumber, availWidth, renderZoom, active, retryToken]);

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
  const drawSettingsRef = useRef({ tool, color, strokeWidth });
  drawSettingsRef.current = { tool, color, strokeWidth };

  // Draw persisted strokes + highlights on inkCanvas (does not re-run when only tool/color changes)
  const redrawInkCanvas = useCallback(
    (livePoints?: NormalizedPoint[]) => {
      const canvas = inkCanvasRef.current;
      if (!canvas) return;

      if (!needsInk) {
        if (canvas.width > 1) {
          canvas.width = 0;
          canvas.height = 0;
        }
        return;
      }

      const dpr = pickDpr(renderW, renderH);
      const pxW = Math.max(1, Math.floor(renderW * dpr));
      const pxH = Math.max(1, Math.floor(renderH * dpr));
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
        const ds = drawSettingsRef.current;
        const isMarker = ds.tool === 'highlighter';
        drawStroke(
          livePoints,
          ds.color,
          isMarker ? Math.max(14, ds.strokeWidth * 3.5) : ds.strokeWidth,
          isMarker ? 0.35 : 0.95
        );
      }
    },
    [annotations, needsInk, renderW, renderH, renderScale]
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

  const notePins = annotations.filter((a) => a.kind === 'note' && a.points.length > 0);
  const textScale = renderScale > 0 ? layoutScale / renderScale : 1;

  return (
    <div
      ref={containerRef}
      data-page={pageNumber}
      onMouseUp={handleTextMouseUp}
      onTouchEnd={handleTextMouseUp}
      className={`relative mx-auto overflow-hidden select-none transition-colors duration-150 ${
        isHoriz ? 'my-px rounded-none shadow-none' : 'my-3 sm:my-4 rounded-sm shadow-xl'
      } ${
        rendered
          ? nightPaper
            ? 'bg-[#121216]'
            : 'bg-white'
          : 'bg-[#111115] border border-zinc-800/70'
      }`}
      style={{ width: layoutW, height: layoutH, contain: 'layout' }}
    >
      {!rendered && !renderFailed && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 pointer-events-none">
          <div className="w-5 h-5 rounded-full border-2 border-zinc-700 border-t-sky-500 animate-spin" />
          <span className="text-[11px] text-zinc-500 tabular-nums">Page {pageNumber}</span>
        </div>
      )}

      {renderFailed && (
        <div className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-2 bg-[#141418] p-4 text-center">
          <span className="text-xs text-zinc-400">Could not load page {pageNumber}</span>
          <button
            type="button"
            onClick={() => setRetryToken((t) => t + 1)}
            className="px-3 py-1.5 rounded-lg bg-sky-500 text-white text-xs font-medium hover:bg-sky-600"
          >
            Tap to retry
          </button>
        </div>
      )}

      <canvas
        ref={pdfCanvasRef}
        className={`block w-full h-full transition-opacity duration-150 ${
          rendered ? 'opacity-100' : 'opacity-0'
        } ${nightPaper ? 'invert-[0.91] hue-rotate-180 contrast-[0.95]' : ''}`}
      />

      <div
        ref={textLayerRef}
        className={`pdf-text-layer ${
          tool === 'text-highlight' ? 'pointer-events-auto z-20' : 'pointer-events-none z-10'
        }`}
        style={{
          width: renderW,
          height: renderH,
          transform: Math.abs(textScale - 1) > 0.001 ? `scale(${textScale})` : undefined,
          transformOrigin: '0 0',
        }}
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

const PdfPageView = React.memo(PdfPageViewInner);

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
  backInterceptorRef,
}) => {
  const viewportRef = useRef<HTMLElement | null>(null);
  const pagesRef = useRef<HTMLDivElement>(null);
  const [scrollRoot, setScrollRoot] = useState<HTMLElement | null>(null);
  const setViewportEl = useCallback((el: HTMLElement | null) => {
    viewportRef.current = el;
    setScrollRoot(el);
  }, []);

  const [pdfDoc, setPdfDoc] = useState<pdfjsLib.PDFDocumentProxy | null>(null);
  const [numPages, setNumPages] = useState(file.pageCount || 1);
  const [defaultSize, setDefaultSize] = useState({ w: 595, h: 842 });
  const [zoomMultiplier, setZoomMultiplier] = useState(1);
  const [renderZoom, setRenderZoom] = useState(1);
  const zoomRef = useRef(1);
  const lastPageKey = `notes-pdf-lastpage:${file.id}`;
  const initialPage = useMemo(() => {
    try {
      const saved = parseInt(localStorage.getItem(lastPageKey) || '1', 10) || 1;
      return Math.max(1, saved);
    } catch {
      return 1;
    }
  }, [lastPageKey]);

  const [currentPage, setCurrentPage] = useState(initialPage);
  const currentPageRef = useRef(initialPage);
  currentPageRef.current = currentPage;
  const scrollDirRef = useRef(1);
  const visiblePagesRef = useRef<Set<number>>(new Set());
  const scrubberRef = useRef<HTMLDivElement>(null);
  const [pageInput, setPageInput] = useState<string | null>(null);
  const [availWidth, setAvailWidth] = useState(() =>
    typeof window !== 'undefined'
      ? Math.max(280, window.innerWidth - (window.innerWidth < 640 ? 12 : 32))
      : 720
  );
  const [layoutMode, setLayoutMode] = useState<PdfLayoutMode>(loadPdfLayout);
  const isHorizontal = layoutMode === 'horizontal';
  const [headerVisible, setHeaderVisible] = useState(() => loadPdfLayout() !== 'horizontal');
  const [dockVisible, setDockVisible] = useState(() => loadPdfLayout() !== 'horizontal');
  const [isScrubbing, setIsScrubbing] = useState(false);
  const layoutModeRef = useRef<PdfLayoutMode>(layoutMode);
  layoutModeRef.current = layoutMode;
  const [tool, setTool] = useState<ToolMode>(previewOnly ? 'hand' : initialTool);
  const [color, setColor] = useState('#FACC15');
  const [strokeWidth, setStrokeWidth] = useState(4);
  const [nightPaper, setNightPaper] = useState(false);
  const [undoStack, setUndoStack] = useState<AnnotationItem[]>([]);
  const [redoStack, setRedoStack] = useState<AnnotationItem[]>([]);
  const [exporting, setExporting] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const renderQueue = useMemo(
    () =>
      new PdfRenderQueue(
        isMobileViewport() ? 1 : 2,
        () => currentPageRef.current,
        () => scrollDirRef.current,
        (p) => visiblePagesRef.current.has(p)
      ),
    // Recreate queue per loaded document so cancelled/stale jobs never carry across files
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pdfDoc]
  );

  const bitmapCache = useMemo(
    () =>
      new PdfBitmapCache(
        isMobileViewport() ? 22_000_000 : 48_000_000,
        isMobileViewport() ? 18 : 30
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pdfDoc]
  );

  useEffect(() => () => bitmapCache.clear(), [bitmapCache]);

  const handleVisibilityChange = useCallback(
    (pageNumber: number, visible: boolean) => {
      if (visible) visiblePagesRef.current.add(pageNumber);
      else visiblePagesRef.current.delete(pageNumber);
    },
    []
  );

  // Margin note modal state
  const [draftNote, setDraftNote] = useState<{
    existing?: AnnotationItem;
    pageNumber: number;
    point: NormalizedPoint;
    text: string;
  } | null>(null);

  // Latest props in a ref so callbacks passed to memoised pages stay referentially stable
  const latest = useRef({ onAddAnnotation, onDeleteAnnotation });
  latest.current = { onAddAnnotation, onDeleteAnnotation };

  // Let hardware/phone Back close the note modal or exit highlighting before closing the PDF
  useEffect(() => {
    if (!backInterceptorRef) return;
    backInterceptorRef.current = () => {
      if (draftNote) {
        setDraftNote(null);
        return true;
      }
      if (tool !== 'hand') {
        setTool('hand');
        setDockVisible(false);
        return true;
      }
      return false;
    };
    return () => {
      backInterceptorRef.current = null;
    };
  }, [backInterceptorRef, draftNote, tool]);

  // Group annotations per page and keep each page's array identity stable unless its contents change,
  // so unrelated pages never re-render or redraw when one annotation changes.
  const pageAnnCache = useRef(new Map<number, AnnotationItem[]>());
  const annotationsByPage = useMemo(() => {
    const grouped = new Map<number, AnnotationItem[]>();
    for (const a of annotations) {
      const list = grouped.get(a.pageNumber);
      if (list) list.push(a);
      else grouped.set(a.pageNumber, [a]);
    }
    const prev = pageAnnCache.current;
    const next = new Map<number, AnnotationItem[]>();
    for (const [page, list] of grouped) {
      const old = prev.get(page);
      next.set(
        page,
        old && old.length === list.length && old.every((x, i) => x === list[i]) ? old : list
      );
    }
    pageAnnCache.current = next;
    return next;
  }, [annotations]);

  // Measure full viewport width so slides cover 100% of the screen edge-to-edge in horizontal mode
  useEffect(() => {
    const el = scrollRoot;
    if (!el) return;
    const updateSize = () => {
      const horiz = layoutModeRef.current === 'horizontal';
      const cs = getComputedStyle(el);
      const padX = horiz ? 0 : (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
      const baseW = horiz
        ? Math.max(el.clientWidth, window.innerWidth, window.visualViewport?.width || 0)
        : el.clientWidth;
      const cap = horiz ? 3200 : 1040;
      const w = Math.min(cap, Math.max(280, Math.floor(baseW - padX)));
      setAvailWidth((prev) => (Math.abs(prev - w) < 4 ? prev : w));
    };
    updateSize();
    const ro = new ResizeObserver(updateSize);
    ro.observe(el);
    window.addEventListener('resize', updateSize);
    window.addEventListener('orientationchange', updateSize);
    window.visualViewport?.addEventListener('resize', updateSize);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', updateSize);
      window.removeEventListener('orientationchange', updateSize);
      window.visualViewport?.removeEventListener('resize', updateSize);
    };
  }, [scrollRoot, isHorizontal]);

  // Load the document with bundled PDF.js decoder assets (WASM JPX/JBIG2/QCMS, CMaps, ICCs, standard fonts)
  // so lecture slides and scanned pages never render as blank white rectangles.
  useEffect(() => {
    let cancelled = false;
    setLoadError(null);
    setPdfDoc(null);
    visiblePagesRef.current.clear();
    const loadingTask = pdfjsLib.getDocument({
      data: new Uint8Array(pdfBuffer.slice(0)),
      wasmUrl: '/pdfjs/wasm/',
      cMapUrl: '/pdfjs/cmaps/',
      cMapPacked: true,
      standardFontDataUrl: '/pdfjs/standard_fonts/',
      iccUrl: '/pdfjs/iccs/',
      useWasm: true,
      useSystemFonts: true,
      enableXfa: false,
      enableHWA: false,
      fontExtraProperties: false,
    });
    (async () => {
      try {
        const doc = await loadingTask.promise;
        if (cancelled) {
          void loadingTask.destroy();
          return;
        }
        const anchorNum = Math.min(doc.numPages, Math.max(1, initialPage));
        const anchorPage = await doc.getPage(anchorNum);
        if (cancelled) return;
        const vp = anchorPage.getViewport({ scale: 1 });
        currentPageRef.current = anchorNum;
        setCurrentPage(anchorNum);
        setDefaultSize({ w: vp.width, h: vp.height });
        setNumPages(doc.numPages);
        setPdfDoc(doc);
      } catch (err) {
        if (!cancelled) {
          setLoadError(err instanceof Error ? err.message : 'Unable to parse PDF file.');
        }
      }
    })();

    return () => {
      cancelled = true;
      void loadingTask.destroy();
    };
  }, [pdfBuffer, initialPage]);

  // Debounce rasterisation while the user is zooming; layout still follows the zoom instantly
  useEffect(() => {
    const t = window.setTimeout(() => setRenderZoom(zoomMultiplier), 140);
    return () => window.clearTimeout(t);
  }, [zoomMultiplier]);

  /** Index of the page whose box contains clientY (binary search; pages are in document order). */
  const findPageIndexAtClientY = useCallback((clientY: number) => {
    const wrap = pagesRef.current;
    if (!wrap || wrap.children.length === 0) return 0;
    let lo = 0;
    let hi = wrap.children.length - 1;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if ((wrap.children[mid] as HTMLElement).getBoundingClientRect().top <= clientY) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }, []);

  /** Index of the page whose box contains clientX (binary search for horizontal mode). */
  const findPageIndexAtClientX = useCallback((clientX: number) => {
    const wrap = pagesRef.current;
    if (!wrap || wrap.children.length === 0) return 0;
    let lo = 0;
    let hi = wrap.children.length - 1;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if ((wrap.children[mid] as HTMLElement).getBoundingClientRect().left <= clientX) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }, []);

  // Zoom around a point, keeping the content under it in place
  const pendingAnchorRef = useRef<{
    idx: number;
    frac: number;
    xFracInPage: number;
    cx: number;
    cy: number;
    xFrac: number;
  } | null>(null);

  const applyZoom = useCallback(
    (next: number, anchor?: { x: number; y: number }, sync = false) => {
      const clamped = clampZoom(next);
      if (Math.abs(clamped - zoomRef.current) < 0.001) return;
      const root = viewportRef.current;
      const wrap = pagesRef.current;
      if (root && wrap && wrap.children.length > 0) {
        const rr = root.getBoundingClientRect();
        const cx = anchor?.x ?? root.clientWidth / 2;
        const cy = anchor?.y ?? root.clientHeight / 2;
        const idx = findPageIndexAtClientY(rr.top + cy);
        const r = (wrap.children[idx] as HTMLElement).getBoundingClientRect();
        pendingAnchorRef.current = {
          idx,
          frac: (rr.top + cy - r.top) / Math.max(1, r.height),
          xFracInPage: (rr.left + cx - r.left) / Math.max(1, r.width),
          cx,
          cy,
          xFrac: (root.scrollLeft + cx) / Math.max(1, root.scrollWidth),
        };
      }
      zoomRef.current = clamped;
      if (sync) flushSync(() => setZoomMultiplier(clamped));
      else setZoomMultiplier(clamped);
    },
    [findPageIndexAtClientY]
  );

  useLayoutEffect(() => {
    const a = pendingAnchorRef.current;
    const root = viewportRef.current;
    const wrap = pagesRef.current;
    if (!a || !root || !wrap) return;
    pendingAnchorRef.current = null;
    const el = wrap.children[a.idx] as HTMLElement | undefined;
    if (!el) return;
    const rr = root.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    root.scrollTop = Math.max(0, r.top - rr.top + root.scrollTop + a.frac * r.height - a.cy);
    if (zoomRef.current <= 1.01) {
      root.scrollLeft = 0;
    } else if (layoutModeRef.current === 'horizontal') {
      root.scrollLeft = Math.max(0, r.left - rr.left + root.scrollLeft + a.xFracInPage * r.width - a.cx);
    } else {
      root.scrollLeft = Math.max(0, a.xFrac * root.scrollWidth - a.cx);
    }
  }, [zoomMultiplier]);

  // Page indicator + scroll direction + ref-based scrubber thumb update (zero React re-render per scroll frame!)
  const scrollRafRef = useRef(0);
  const saveTimerRef = useRef(0);
  const lastScrollTopRef = useRef(0);
  const updateScrubberPosition = useCallback((frac: number) => {
    const el = scrubberRef.current;
    if (!el || layoutModeRef.current !== 'horizontal') return;
    const clamped = Math.min(1, Math.max(0, frac));
    const topPx = Math.min(window.innerHeight - 80, Math.max(72, 76 + clamped * (window.innerHeight - 152)));
    el.style.top = `${topPx}px`;
  }, []);

  const handleScroll = useCallback(() => {
    if (scrollRafRef.current) return;
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = 0;
      const root = viewportRef.current;
      if (!root) return;
      const st = root.scrollTop;
      if (Math.abs(st - lastScrollTopRef.current) > 2) {
        scrollDirRef.current = st > lastScrollTopRef.current ? 1 : -1;
        lastScrollTopRef.current = st;
      }
      const maxScroll = Math.max(1, root.scrollHeight - root.clientHeight);
      updateScrubberPosition(st / maxScroll);

      const rr = root.getBoundingClientRect();
      const page = findPageIndexAtClientY(rr.top + Math.min(root.clientHeight * 0.35, 220)) + 1;
      if (page !== currentPageRef.current) {
        currentPageRef.current = page;
        setCurrentPage(page);
        renderQueue.reprioritize();
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = window.setTimeout(() => {
          try {
            localStorage.setItem(lastPageKey, String(page));
          } catch {
            // storage unavailable
          }
        }, 450);
      }
    });
  }, [findPageIndexAtClientY, lastPageKey, renderQueue, updateScrubberPosition]);

  useEffect(
    () => () => {
      if (scrollRafRef.current) cancelAnimationFrame(scrollRafRef.current);
      window.clearTimeout(saveTimerRef.current);
    },
    []
  );

  const goToPage = useCallback((n: number, smooth = false) => {
    const root = viewportRef.current;
    const wrap = pagesRef.current;
    if (!root || !wrap || wrap.children.length === 0) return;
    const idx = Math.min(wrap.children.length, Math.max(1, Math.round(n))) - 1;
    const rr = root.getBoundingClientRect();
    const r = (wrap.children[idx] as HTMLElement).getBoundingClientRect();
    const targetTop = Math.max(0, root.scrollTop + (r.top - rr.top) - 8);
    root.scrollTo({ top: targetTop, behavior: smooth ? 'smooth' : 'auto' });
  }, []);

  const enterLandscapeLock = useCallback(() => {
    try {
      const el = document.documentElement;
      if (!document.fullscreenElement && el.requestFullscreen) {
        const req = el.requestFullscreen({ navigationUI: 'hide' }).catch(() => el.requestFullscreen());
        void req
          .then(() => {
            (screen.orientation as any)?.lock?.('landscape')?.catch(() => {});
          })
          .catch(() => {});
      } else {
        (screen.orientation as any)?.lock?.('landscape')?.catch(() => {});
      }
    } catch {
      // ignore unsupported browsers
    }
  }, []);

  const exitLandscapeLock = useCallback(() => {
    try {
      (screen.orientation as any)?.unlock?.();
      if (document.fullscreenElement && document.exitFullscreen) {
        void document.exitFullscreen().catch(() => {});
      }
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    return () => {
      exitLandscapeLock();
    };
  }, [exitLandscapeLock]);

  const toggleLayoutMode = useCallback(() => {
    const targetPage = currentPageRef.current;
    setLayoutMode((prev) => {
      const next: PdfLayoutMode = prev === 'horizontal' ? 'vertical' : 'horizontal';
      layoutModeRef.current = next;
      setHeaderVisible(next !== 'horizontal');
      setDockVisible(next !== 'horizontal');
      try {
        localStorage.setItem(PDF_LAYOUT_KEY, next);
      } catch {
        // ignore storage errors
      }
      if (next === 'horizontal') enterLandscapeLock();
      else exitLandscapeLock();
      requestAnimationFrame(() => {
        requestAnimationFrame(() => goToPage(targetPage, false));
      });
      return next;
    });
  }, [enterLandscapeLock, exitLandscapeLock, goToPage]);

  // Right-edge draggable scroll handle (updates DOM directly for 60fps scrubbing)
  const handleScrubPointer = useCallback(
    (clientY: number) => {
      const root = viewportRef.current;
      if (!root) return;
      const trackTop = 76;
      const trackBottom = window.innerHeight - 76;
      const frac = Math.min(1, Math.max(0, (clientY - trackTop) / Math.max(1, trackBottom - trackTop)));
      updateScrubberPosition(frac);
      const maxScroll = Math.max(0, root.scrollHeight - root.clientHeight);
      root.scrollTop = frac * maxScroll;
    },
    [updateScrubberPosition]
  );

  // Resume where the reader left off (once per opened document)
  useLayoutEffect(() => {
    if (!pdfDoc || !scrollRoot) return;
    let saved = 1;
    try {
      saved = parseInt(localStorage.getItem(lastPageKey) || '1', 10) || 1;
    } catch {
      // ignore
    }
    if (saved > 1 && saved <= pdfDoc.numPages) {
      goToPage(saved);
      currentPageRef.current = saved;
      setCurrentPage(saved);
      const maxScroll = Math.max(1, scrollRoot.scrollHeight - scrollRoot.clientHeight);
      updateScrubberPosition(scrollRoot.scrollTop / maxScroll);
      renderQueue.reprioritize();
    }
  }, [pdfDoc, scrollRoot, goToPage, lastPageKey, updateScrubberPosition, renderQueue]);

  // Real, silky 60fps two-finger pinch-to-zoom with midpoint pan + zero-snap flushSync commit
  const canGesture = tool === 'hand';
  useEffect(() => {
    const el = scrollRoot;
    const wrap = pagesRef.current;
    if (!el || !wrap || !pdfDoc) return;

    let active = false;
    let startDist = 1;
    let startZoom = 1;
    let startMid = { x: 0, y: 0 };
    let curMid = { x: 0, y: 0 };
    let liveFactor = 1;

    const dist = (t: TouchList) =>
      Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
    const midpoint = (t: TouchList, rr: DOMRect) => ({
      x: (t[0].clientX + t[1].clientX) / 2 - rr.left,
      y: (t[0].clientY + t[1].clientY) / 2 - rr.top,
    });

    const resetTransform = () => {
      wrap.style.transform = '';
      wrap.style.transformOrigin = '';
      wrap.style.willChange = '';
    };

    const beginPinch = (touches: TouchList) => {
      active = true;
      const rr = el.getBoundingClientRect();
      startDist = Math.max(12, dist(touches));
      startZoom = zoomRef.current;
      liveFactor = 1;
      startMid = midpoint(touches, rr);
      curMid = startMid;
      wrap.style.transformOrigin = `${startMid.x + el.scrollLeft - wrap.offsetLeft}px ${
        startMid.y + el.scrollTop - wrap.offsetTop
      }px`;
      wrap.style.willChange = 'transform';
    };

    const onTouchStart = (e: TouchEvent) => {
      if (!canGesture || e.touches.length !== 2) return;
      if (e.cancelable) e.preventDefault();
      beginPinch(e.touches);
    };

    const onTouchMove = (e: TouchEvent) => {
      if (!canGesture || e.touches.length !== 2) return;
      if (e.cancelable) e.preventDefault();
      // Catch Android staggered two-finger pinch even if touchstart fired mid-scroll
      if (!active) {
        beginPinch(e.touches);
        return;
      }
      const rr = el.getBoundingClientRect();
      const newZoom = clampZoom(startZoom * (dist(e.touches) / startDist));
      liveFactor = newZoom / Math.max(0.01, startZoom);
      curMid = midpoint(e.touches, rr);
      const panX = curMid.x - startMid.x;
      const panY = curMid.y - startMid.y;
      wrap.style.transform = `translate3d(${panX}px, ${panY}px, 0) scale(${liveFactor})`;
    };

    const onTouchEnd = (e: TouchEvent) => {
      if (!active || e.touches.length >= 2) return;
      active = false;
      const finalZoom = clampZoom(startZoom * liveFactor);
      const panX = curMid.x - startMid.x;
      const panY = curMid.y - startMid.y;
      const rr = el.getBoundingClientRect();
      const anchorIdx = findPageIndexAtClientY(rr.top + startMid.y);
      const anchorEl = wrap.children[anchorIdx] as HTMLElement | undefined;
      let anchorFrac = 0;
      let anchorXFrac = 0.5;
      if (anchorEl) {
        const r = anchorEl.getBoundingClientRect();
        anchorFrac = (rr.top + startMid.y - r.top) / Math.max(1, r.height);
        anchorXFrac = (el.scrollLeft + startMid.x) / Math.max(1, el.scrollWidth);
      }
      resetTransform();
      zoomRef.current = finalZoom;
      flushSync(() => setZoomMultiplier(finalZoom));
      if (anchorEl) {
        const r2 = anchorEl.getBoundingClientRect();
        el.scrollTop = Math.max(0, r2.top - rr.top + el.scrollTop + anchorFrac * r2.height - (startMid.y + panY));
        el.scrollLeft = finalZoom <= 1.01 ? 0 : Math.max(0, anchorXFrac * el.scrollWidth - (startMid.x + panX));
      }
    };

    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey || !canGesture) return;
      e.preventDefault();
      const rr = el.getBoundingClientRect();
      applyZoom(zoomRef.current * Math.exp(-e.deltaY * 0.01), {
        x: e.clientX - rr.left,
        y: e.clientY - rr.top,
      });
    };

    el.addEventListener('touchstart', onTouchStart, { passive: false });
    el.addEventListener('touchmove', onTouchMove, { passive: false });
    el.addEventListener('touchend', onTouchEnd, { passive: true });
    el.addEventListener('touchcancel', onTouchEnd, { passive: true });
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      el.removeEventListener('touchstart', onTouchStart);
      el.removeEventListener('touchmove', onTouchMove);
      el.removeEventListener('touchend', onTouchEnd);
      el.removeEventListener('touchcancel', onTouchEnd);
      el.removeEventListener('wheel', onWheel);
      resetTransform();
    };
  }, [scrollRoot, pdfDoc, canGesture, applyZoom, findPageIndexAtClientY]);

  // Horizontal mode: double-tap toggles the upper banner; triple-tap toggles the bottom highlighter banner (no single-tap trigger, no double-tap zoom).
  const tapCountRef = useRef(0);
  const lastTapRef = useRef({ t: 0, x: 0, y: 0 });
  const tapTimerRef = useRef(0);
  useEffect(() => () => window.clearTimeout(tapTimerRef.current), []);
  const handleMainClick = (e: React.MouseEvent<HTMLElement>) => {
    if (tool !== 'hand') return;
    if ((e.target as HTMLElement).closest('button, input, a')) return;
    if (!isHorizontal) return;
    const now = performance.now();
    const last = lastTapRef.current;
    const sameSpot = now - last.t < 320 && Math.hypot(e.clientX - last.x, e.clientY - last.y) < 40;
    const count = sameSpot ? tapCountRef.current + 1 : 1;
    tapCountRef.current = count;
    lastTapRef.current = { t: now, x: e.clientX, y: e.clientY };

    window.clearTimeout(tapTimerRef.current);
    if (count >= 3) {
      tapCountRef.current = 0;
      lastTapRef.current = { t: 0, x: 0, y: 0 };
      setDockVisible((v) => !v);
      return;
    }
    tapTimerRef.current = window.setTimeout(() => {
      const finalCount = tapCountRef.current;
      tapCountRef.current = 0;
      if (finalCount === 2) {
        setHeaderVisible((v) => !v);
      }
    }, 320);
  };

  // Lets the study buddy "see" the page being read (reuses cached bitmap when available for instant response)
  const pageCtxCacheRef = useRef<Map<string, string>>(new Map());
  const getPageContext = useCallback(async (): Promise<PageContext | null> => {
    if (!pdfDoc) return null;
    const pageNumber = Math.min(pdfDoc.numPages, Math.max(1, currentPageRef.current));
    const cacheKey = `${file.id}:${pageNumber}`;
    const cached = pageCtxCacheRef.current.get(cacheKey);
    if (cached) return { imageB64: cached, pageNumber };

    const canvas = document.createElement('canvas');
    try {
      const bm = bitmapCache.get(pageNumber);
      if (bm && bm.width > 0 && bm.height > 0) {
        const scale = Math.min(1, 768 / bm.width);
        canvas.width = Math.max(1, Math.floor(bm.width * scale));
        canvas.height = Math.max(1, Math.floor(bm.height * scale));
        const ctx = canvas.getContext('2d');
        if (!ctx) return null;
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(bm.source, 0, 0, canvas.width, canvas.height);
      } else {
        const page = await pdfDoc.getPage(pageNumber);
        const base = page.getViewport({ scale: 1 });
        const viewport = page.getViewport({ scale: Math.min(1.6, 768 / base.width) });
        canvas.width = Math.max(1, Math.floor(viewport.width));
        canvas.height = Math.max(1, Math.floor(viewport.height));
        const ctx = canvas.getContext('2d');
        if (!ctx) return null;
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        await page.render({ canvas, viewport, intent: 'display' }).promise;
      }
      const dataUrl = canvas.toDataURL('image/jpeg', 0.62);
      const imageB64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
      // Keep only a few recent pages in memory
      if (pageCtxCacheRef.current.size >= 5) {
        const firstKey = pageCtxCacheRef.current.keys().next().value;
        if (firstKey) pageCtxCacheRef.current.delete(firstKey);
      }
      pageCtxCacheRef.current.set(cacheKey, imageB64);
      return { imageB64, pageNumber };
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
  }, [pdfDoc, file.id, bitmapCache]);

  const handleCommitAnnotation = useCallback(async (ann: AnnotationItem) => {
    setUndoStack((prev) => [...prev.slice(-24), ann]);
    setRedoStack([]);
    await latest.current.onAddAnnotation(ann);
  }, []);

  const handleDeleteFromPage = useCallback((id: string) => {
    void latest.current.onDeleteAnnotation(id);
  }, []);

  const handleSelectNote = useCallback((ann: AnnotationItem) => {
    setDraftNote({
      existing: ann,
      pageNumber: ann.pageNumber,
      point: ann.points[0] || { x: 0.5, y: 0.5 },
      text: ann.noteText,
    });
  }, []);

  const handleCreateNoteAt = useCallback((pNum: number, pt: NormalizedPoint) => {
    setDraftNote({ pageNumber: pNum, point: pt, text: '' });
  }, []);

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

  const showHeader = !isHorizontal || headerVisible;
  const showDock = !previewOnly && (!isHorizontal || dockVisible || tool !== 'hand');
  const activeToolLabel =
    tool === 'text-highlight'
      ? 'Highlight'
      : tool === 'pen'
        ? 'Write'
        : tool === 'highlighter'
          ? 'Marker'
          : tool === 'note'
            ? 'Note'
            : tool === 'eraser'
              ? 'Erase'
              : 'Read';

  return (
    <div
      className={`fixed inset-0 z-40 flex flex-col text-white ${
        isHorizontal ? 'bg-black' : 'bg-[#0c0d14]'
      }`}
    >
      {/* Top Reader Bar (auto-hides in Horizontal fullscreen mode; tap page to reveal) */}
      <header
        className={`min-h-14 shrink-0 pt-[env(safe-area-inset-top)] pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))] sm:px-5 flex items-center justify-between gap-2 border-b border-zinc-800/80 bg-[#0D0D10]/95 backdrop-blur-md transition-all duration-200 z-30 ${
          showHeader
            ? 'opacity-100 translate-y-0'
            : 'opacity-0 -translate-y-full pointer-events-none fixed top-0 left-0 right-0'
        }`}
      >
        <div className="flex items-center gap-2.5 min-w-0">
          <button
            type="button"
            onClick={onClose}
            className="p-2 rounded-xl hover:bg-zinc-800 min-w-[40px] min-h-[40px] flex items-center justify-center shrink-0"
            aria-label="Back to files"
          >
            <ArrowLeft className="w-5 h-5" />
          </button>
          <div className="min-w-0">
            <h1 className="text-sm sm:text-base font-medium truncate">{file.name}</h1>
            <p className="text-[11px] text-zinc-400 truncate">
              {numPages} {numPages === 1 ? 'page' : 'pages'} · {annotations.length}{' '}
              {annotations.length === 1 ? 'annotation' : 'annotations'}
              {viewerLabel ? ` · ${viewerLabel}` : ''}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={toggleLayoutMode}
            className={`inline-flex items-center gap-1.5 px-2.5 py-2 rounded-xl text-xs font-medium min-h-[36px] transition-colors ${
              isHorizontal
                ? 'bg-sky-500/20 text-sky-300 border border-sky-400/30'
                : 'hover:bg-zinc-800 text-zinc-200'
            }`}
            title={isHorizontal ? 'Exit landscape fullscreen' : 'Open horizontal fullscreen'}
            aria-label={isHorizontal ? 'Exit horizontal fullscreen' : 'Open horizontal fullscreen'}
          >
            {isHorizontal ? <Minimize2 className="w-4 h-4" /> : <Maximize2 className="w-4 h-4" />}
            <span className="hidden sm:inline">{isHorizontal ? 'Exit' : 'Horizontal'}</span>
          </button>

          <button
            type="button"
            onClick={() => setNightPaper((v) => !v)}
            className={`p-2 rounded-xl min-w-[36px] min-h-[36px] flex items-center justify-center transition-colors ${
              nightPaper
                ? 'bg-sky-500/15 text-sky-400'
                : 'hover:bg-zinc-800 text-zinc-300'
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
            className="p-2 rounded-xl hover:bg-zinc-800 min-w-[36px] min-h-[36px] flex items-center justify-center"
            aria-label="Open with options"
            title="Open with..."
          >
            <MoreHorizontal className="w-5 h-5" />
          </button>
        </div>
      </header>

      {/* Scrollable PDF Pages Viewport */}
      <main
        ref={setViewportEl}
        onScroll={handleScroll}
        onClick={handleMainClick}
        className={`relative flex-1 overflow-auto overscroll-contain [touch-action:pan-x_pan-y] [-webkit-overflow-scrolling:touch] ${
          isHorizontal ? 'px-0 py-0 pb-0 bg-black no-scrollbar' : 'px-2 sm:px-6 py-3 pb-28'
        }`}
      >
        {loadError ? (
          <div className="max-w-md mx-auto mt-16 p-6 rounded-2xl border border-red-500/30 bg-red-500/10 text-center space-y-3">
            <p className="text-sm font-medium text-red-500">{loadError}</p>
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 rounded-xl bg-white text-black text-xs font-medium"
            >
              Return to File Manager
            </button>
          </div>
        ) : !pdfDoc || !scrollRoot ? (
          <div className="flex flex-col items-center justify-center py-24 space-y-3">
            <div className="w-8 h-8 rounded-full border-2 border-sky-500 border-t-transparent animate-spin" />
            <p className="text-sm text-zinc-400">Opening PDF...</p>
          </div>
        ) : (
          <div
            ref={pagesRef}
            className={`flex flex-col items-center ${
              isHorizontal && zoomMultiplier <= 1.01 ? 'w-full' : 'w-max min-w-full'
            }`}
          >
            {Array.from({ length: numPages }, (_, idx) => idx + 1).map((pageNum) => (
              <PdfPageView
                key={pageNum}
                pdfDoc={pdfDoc}
                renderQueue={renderQueue}
                bitmapCache={bitmapCache}
                pageNumber={pageNum}
                initialActive={Math.abs(pageNum - Math.min(numPages, initialPage)) <= 2}
                scrollRoot={scrollRoot}
                availWidth={availWidth}
                layoutMode={layoutMode}
                zoom={zoomMultiplier}
                renderZoom={renderZoom}
                defaultSize={defaultSize}
                nightPaper={nightPaper}
                tool={previewOnly ? 'hand' : tool}
                color={color}
                strokeWidth={strokeWidth}
                annotations={annotationsByPage.get(pageNum) ?? EMPTY_ANNOTATIONS}
                fileId={file.id}
                onVisibilityChange={handleVisibilityChange}
                onCommitAnnotation={handleCommitAnnotation}
                onDeleteAnnotation={handleDeleteFromPage}
                onSelectNote={handleSelectNote}
                onCreateNoteAt={handleCreateNoteAt}
              />
            ))}
          </div>
        )}
      </main>

      {/* Screenshot-style right-edge page pill (4/44) + draggable up/down scroll handle */}
      {pdfDoc && numPages > 1 && (
        <div
          ref={scrubberRef}
          className="fixed right-[env(safe-area-inset-right)] z-30 flex items-center gap-2 select-none"
          style={{
            top: isHorizontal ? '76px' : '72px',
            transform: isHorizontal ? 'translateY(-50%)' : 'none',
          }}
        >
          {pageInput === null ? (
            <button
              type="button"
              onClick={() => setPageInput(String(currentPage))}
              className="px-3 py-1.5 rounded-full text-[13px] font-medium tabular-nums bg-[#1d212a]/90 border border-white/10 text-zinc-100 backdrop-blur-md shadow-lg"
              aria-label="Jump to page"
            >
              {currentPage}/{numPages}
            </button>
          ) : (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                const n = parseInt(pageInput, 10);
                if (!Number.isNaN(n)) goToPage(n);
                setPageInput(null);
              }}
              className="flex items-center gap-1 px-2.5 py-1 rounded-full bg-[#1d212a]/95 border border-white/15 backdrop-blur-md shadow-lg"
            >
              <input
                autoFocus
                inputMode="numeric"
                pattern="[0-9]*"
                value={pageInput}
                onChange={(e) => setPageInput(e.target.value.replace(/\D/g, ''))}
                onFocus={(e) => e.currentTarget.select()}
                onBlur={() => setPageInput(null)}
                className="w-10 bg-transparent text-white text-xs text-center tabular-nums outline-none"
                aria-label="Page number"
              />
              <span className="text-xs text-white/70 tabular-nums">/{numPages}</span>
            </form>
          )}

          {isHorizontal && (
            <button
              type="button"
              onPointerDown={(e) => {
                e.currentTarget.setPointerCapture(e.pointerId);
                setIsScrubbing(true);
                handleScrubPointer(e.clientY);
              }}
              onPointerMove={(e) => {
                if (!isScrubbing) return;
                handleScrubPointer(e.clientY);
              }}
              onPointerUp={() => setIsScrubbing(false)}
              onPointerCancel={() => setIsScrubbing(false)}
              aria-label="Drag to scroll pages"
              className="w-10 h-11 rounded-l-full bg-[#2a2e38]/95 border-y border-l border-white/12 text-zinc-100 flex items-center justify-center shadow-xl touch-none active:bg-[#363b47]"
            >
              <ChevronsUpDown className="w-5 h-5" />
            </button>
          )}
        </div>
      )}

      {/* Always-visible floating exit chip whenever highlighting/drawing is active in horizontal mode */}
      {!previewOnly && isHorizontal && tool !== 'hand' && (
        <button
          type="button"
          onClick={() => {
            setTool('hand');
            setDockVisible(false);
          }}
          aria-label={`Turn off ${activeToolLabel} mode`}
          className="fixed top-[max(0.75rem,env(safe-area-inset-top))] left-[max(0.75rem,env(safe-area-inset-left))] z-40 inline-flex items-center gap-2 pl-3 pr-2.5 py-2 rounded-full bg-[#1C1C20]/95 border border-sky-400/50 text-white text-xs font-semibold shadow-2xl backdrop-blur-md active:scale-95 transition-transform"
        >
          <span className="w-2 h-2 rounded-full bg-sky-400 shrink-0" />
          <span>{activeToolLabel} On</span>
          <span className="inline-flex items-center gap-1 pl-2 ml-0.5 border-l border-white/20 text-sky-300">
            Off
            <X className="w-3.5 h-3.5" />
          </span>
        </button>
      )}

      {/* Disha: voice study buddy (stays visible even when page options are hidden; fades after idle) */}
      {pdfDoc && (
        <StudyBuddy fileName={file.name} getPageContext={getPageContext} hasDock={showDock} />
      )}

      {/* Bottom Annotation Dock (pinned visible while highlighting in horizontal mode so exit is always reachable) */}
      {showDock && (
        <div className="fixed bottom-[max(0.75rem,env(safe-area-inset-bottom))] left-1/2 -translate-x-1/2 z-40 max-w-[96vw] rounded-2xl bg-white/95 dark:bg-[#1C1C20]/95 backdrop-blur-md border border-slate-200 dark:border-zinc-800 shadow-2xl px-2 py-2 flex items-center gap-1.5">
          <div className="flex items-center gap-2 overflow-x-auto no-scrollbar min-w-0 px-0.5">
            {/* Tools */}
            <div className="flex items-center gap-1 shrink-0">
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
                    onClick={() => setTool((prev) => (item.id !== 'hand' && prev === item.id ? 'hand' : item.id))}
                    title={active && item.id !== 'hand' ? `Turn off ${item.label}` : item.label}
                    aria-label={active && item.id !== 'hand' ? `Turn off ${item.label}` : item.label}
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
                <div className="flex items-center gap-1.5 pl-2 pr-2 border-l border-r border-slate-200 dark:border-zinc-800 shrink-0">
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
                  <div className="flex items-center gap-1 pr-2 border-r border-slate-200 dark:border-zinc-800 shrink-0">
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

                <div className="flex items-center gap-1 shrink-0">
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

          {/* Non-scrolling exit button so turning off highlighting is ALWAYS one tap away */}
          {tool !== 'hand' && (
            <button
              type="button"
              onClick={() => {
                setTool('hand');
                setDockVisible(false);
              }}
              aria-label="Done annotating"
              className="shrink-0 inline-flex items-center gap-1 px-3 py-2 rounded-xl bg-sky-500 text-white text-xs font-semibold hover:bg-sky-600 active:scale-95 transition-all min-h-[40px]"
            >
              <X className="w-3.5 h-3.5" />
              <span>Done</span>
            </button>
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
