import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { onAuthStateChanged, type User } from 'firebase/auth';
import { PDFDocument } from 'pdf-lib';
import {
  ArrowLeft,
  ArrowUpDown,
  Bookmark,
  Check,
  ChevronRight,
  Cloud,
  CloudOff,
  Download,
  ExternalLink,
  FilePlus2,
  FolderInput,
  FolderPlus,
  HardDriveDownload,
  Link2,
  Lock,
  LogOut,
  Moon,
  MoreVertical,
  RefreshCw,
  Search,
  Share2,
  ShieldCheck,
  Sun,
  Tag,
  Trash2,
  Unlock,
  X,
} from 'lucide-react';
import { FolderIcon } from './components/FolderIcon';
import { OpenWithSheet } from './components/OpenWithSheet';
import { PdfFileIcon } from './components/PdfFileIcon';
// The PDF engine (pdf.js) is large, so the viewer is loaded on demand and prefetched while the app is idle.
const loadPdfViewer = () => import('./components/PdfViewer');
const PdfViewer = lazy(() => loadPdfViewer().then((m) => ({ default: m.PdfViewer })));
import {
  AccessVaultModal,
  ImportPermissionModal,
  type PendingImportCandidate,
} from './components/SelectiveAccessModal';
import { useOnlineStatus, usePWAInstall } from './hooks/usePWAInstall';
import {
  deleteAnnotationInCloud,
  deleteFileInCloud,
  deleteFolderInCloud,
  downloadFileBinaryFromCloud,
  pullFromCloud,
  pushAllToCloud,
  syncAnnotationToCloud,
  syncFileBinaryToCloud,
  syncFileMetaToCloud,
  syncFolderToCloud,
  syncUserProfile,
} from './services/cloudSync';
import { auth, signInWithGoogle, signOutUser } from './services/firebase';
import {
  deleteAnnotationLocal,
  deleteFileLocal,
  deleteFolderLocal,
  formatDateLabel,
  formatFileSize,
  getAllAnnotations,
  getAllFiles,
  getAllFolders,
  getPdfBlob,
  getSetting,
  putAnnotation,
  putFile,
  putFolder,
  putPdfBlob,
  sanitizeId,
  setSetting,
} from './services/offlineDb';
import {
  buildAnnotatedPdfBytes,
  createPdfBlobUrl,
  extractPdfText,
  sharePdfFile,
  triggerBlobDownload,
} from './services/pdfExport';
import { ensureStarterWorkspaceLocal } from './services/samplePdfFactory';
import {
  FOLDER_THEME_LIST,
  resolveChapterTheme,
  type FolderThemeId,
} from './constants/folderThemes';
import type {
  AnnotationItem,
  FolderItem,
  NoteFileItem,
  OpenWithAppId,
  SyncStatus,
  ThemeMode,
  ToolMode,
} from './types';

type SidebarFilter = 'browse' | 'offline' | 'restricted';
type FileSortMode = 'asc' | 'desc' | 'recent';

function tokenizeForNaturalSort(rawName: string): Array<string | number> {
  const cleaned = rawName
    .replace(/\.pdf$/i, '')
    .toLowerCase()
    .replace(/[\s_-]+/g, ' ')
    .trim();
  const parts = cleaned.split(/(\d+)/);
  const tokens: Array<string | number> = [];
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (/^\d+$/.test(trimmed)) {
      tokens.push(Number(trimmed));
    } else {
      tokens.push(trimmed);
    }
  }
  return tokens;
}

function compareNaturalNamesAscending(nameA: string, nameB: string): number {
  const tokensA = tokenizeForNaturalSort(nameA);
  const tokensB = tokenizeForNaturalSort(nameB);
  const minLen = Math.min(tokensA.length, tokensB.length);

  for (let i = 0; i < minLen; i++) {
    const a = tokensA[i];
    const b = tokensB[i];
    if (typeof a === 'number' && typeof b === 'number') {
      if (a !== b) return a - b;
    } else if (typeof a === 'number' && typeof b === 'string') {
      return -1;
    } else if (typeof a === 'string' && typeof b === 'number') {
      return 1;
    } else {
      const cmp = String(a).localeCompare(String(b));
      if (cmp !== 0) return cmp;
    }
  }

  if (tokensA.length !== tokensB.length) {
    return tokensA.length - tokensB.length;
  }
  return nameA.localeCompare(nameB, undefined, { numeric: true, sensitivity: 'base' });
}

export default function App() {
  const isOnline = useOnlineStatus();
  const { isInstallable, install: installPWA } = usePWAInstall();

  const [theme, setTheme] = useState<ThemeMode>('dark');
  const [user, setUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [syncStatus, setSyncStatus] = useState<SyncStatus>('idle');

  const [folders, setFolders] = useState<FolderItem[]>([]);
  const [files, setFiles] = useState<NoteFileItem[]>([]);
  const [annotations, setAnnotations] = useState<AnnotationItem[]>([]);
  const [loadingLocal, setLoadingLocal] = useState(true);

  // Navigation & filtering
  const [currentFolderId, setCurrentFolderId] = useState<string>('folder_maths');
  const [sidebarFilter, setSidebarFilter] = useState<SidebarFilter>('browse');
  const [fileSortMode, setFileSortMode] = useState<FileSortMode>('asc');
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');

  // Multi-select mode
  const [selectedFileIds, setSelectedFileIds] = useState<Set<string>>(new Set());

  // Menus & Modals
  const [addMenuOpen, setAddMenuOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [bottomMoreOpen, setBottomMoreOpen] = useState(false);
  const [appLinkOpen, setAppLinkOpen] = useState(false);
  const [newFolderOpen, setNewFolderOpen] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [newFolderTheme, setNewFolderTheme] = useState<FolderThemeId>('indigo');
  const [folderThemes, setFolderThemes] = useState<Record<string, FolderThemeId>>({});
  const [vaultModalOpen, setVaultModalOpen] = useState(false);
  const [importCandidates, setImportCandidates] = useState<PendingImportCandidate[]>([]);
  const [openWithFile, setOpenWithFile] = useState<NoteFileItem | null>(null);
  const [tagModalFileIds, setTagModalFileIds] = useState<string[] | null>(null);
  const [tagInput, setTagInput] = useState('');
  const [moveModalFileIds, setMoveModalFileIds] = useState<string[] | null>(null);
  const [lockedFilePrompt, setLockedFilePrompt] = useState<NoteFileItem | null>(null);
  const [toastMsg, setToastMsg] = useState<string | null>(null);

  // Warm up the PDF viewer chunk once the file list is on screen so the first open is instant
  useEffect(() => {
    const w = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
    };
    if (w.requestIdleCallback) w.requestIdleCallback(() => void loadPdfViewer(), { timeout: 4000 });
    else setTimeout(() => void loadPdfViewer(), 1500);
  }, []);

  // Active PDF Reader / Quick Preview
  const [activeViewer, setActiveViewer] = useState<{
    file: NoteFileItem;
    buffer: ArrayBuffer;
    previewOnly: boolean;
    viewerLabel?: string;
    initialTool: ToolMode;
  } | null>(null);
  const [handoffModal, setHandoffModal] = useState<{
    appName: string;
    appUrl: string;
    file: NoteFileItem;
    extractedText: string;
    buffer: ArrayBuffer;
    blobUrl: string;
  } | null>(null);
  const [downloadSheet, setDownloadSheet] = useState<{
    filename: string;
    blobUrl: string;
    sizeBytes: number;
    bytes: Uint8Array | ArrayBuffer;
    subtitle: string;
  } | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const longPressTimerRef = useRef<number | null>(null);
  const longPressTriggeredRef = useRef(false);

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
  }, []);

  useEffect(() => {
    if (!toastMsg) return;
    const t = setTimeout(() => setToastMsg(null), 2800);
    return () => clearTimeout(t);
  }, [toastMsg]);

  // Apply theme to <html>
  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'dark') {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) {
      metaTheme.setAttribute('content', theme === 'dark' ? '#000000' : '#ffffff');
    }
    void setSetting('theme', theme);
  }, [theme]);

  // Initial local IndexedDB hydration (works 100% offline)
  useEffect(() => {
    let active = true;
    async function init() {
      const savedTheme = await getSetting<ThemeMode>('theme');
      if (savedTheme && active) setTheme(savedTheme);

      const savedFolderThemes = await getSetting<Record<string, FolderThemeId>>('folderThemes');
      if (savedFolderThemes && active) setFolderThemes(savedFolderThemes);

      const savedSortMode = await getSetting<FileSortMode>('fileSortMode');
      if (savedSortMode && active) setFileSortMode(savedSortMode);

      await ensureStarterWorkspaceLocal();
      const [localFolders, localFiles, localAnns] = await Promise.all([
        getAllFolders(),
        getAllFiles(),
        getAllAnnotations(),
      ]);

      if (!active) return;
      setFolders(localFolders);
      setFiles(localFiles);
      setAnnotations(localAnns);

      // Default into MATHS folder if present, else root
      const hasMaths = localFolders.some((f) => f.id === 'folder_maths');
      if (!hasMaths) setCurrentFolderId('root');
      setLoadingLocal(false);
    }
    init().catch(() => setLoadingLocal(false));
    return () => {
      active = false;
    };
  }, []);

  // Auth listener
  useEffect(() => {
    const unsub = onAuthStateChanged(auth, (u) => {
      setUser(u);
      setAuthReady(true);
    });
    return unsub;
  }, []);

  // Cloud Sync helper
  const runCloudSync = useCallback(
    async (silent = false) => {
      if (!user || !user.emailVerified) return;
      if (!navigator.onLine) {
        setSyncStatus('offline');
        if (!silent) showToast('Offline — changes saved locally.');
        return;
      }

      setSyncStatus('syncing');
      try {
        await syncUserProfile(user.uid, user.displayName || user.email || 'Notes User', theme);
        const [localFolders, localFiles, localAnns] = await Promise.all([
          getAllFolders(),
          getAllFiles(),
          getAllAnnotations(),
        ]);
        await pushAllToCloud(user.uid, localFolders, localFiles, localAnns);
        const merged = await pullFromCloud(
          user.uid,
          await getAllFolders(),
          await getAllFiles(),
          await getAllAnnotations()
        );
        setFolders(merged.folders);
        setFiles(merged.files);
        setAnnotations(merged.annotations);
        setSyncStatus('synced');
        if (!silent) showToast('Synced folders, files & annotations to cloud.');
      } catch {
        setSyncStatus('error');
        if (!silent) showToast('Sync paused — saved safely offline.');
      }
    },
    [user, theme, showToast]
  );

  // Trigger sync when coming online or signing in
  useEffect(() => {
    if (!isOnline) {
      setSyncStatus('offline');
      return;
    }
    if (authReady && user && !loadingLocal) {
      void runCloudSync(true);
    }
  }, [isOnline, authReady, user, loadingLocal, runCloudSync]);

  // Derived folders & breadcrumbs
  const folderMap = useMemo(
    () => new Map(folders.map((f) => [f.id, f])),
    [folders]
  );

  const breadcrumbs = useMemo(() => {
    const trail: FolderItem[] = [];
    let cursor = folderMap.get(currentFolderId);
    const seen = new Set<string>();
    while (cursor && !seen.has(cursor.id)) {
      seen.add(cursor.id);
      trail.unshift(cursor);
      cursor = cursor.parentId !== 'root' ? folderMap.get(cursor.parentId) : undefined;
    }
    return trail;
  }, [currentFolderId, folderMap]);

  const currentFolder = folderMap.get(currentFolderId);

  const getFolderItemCount = useCallback(
    (folderId: string) => {
      const directSubfolders = folders.filter((f) => f.parentId === folderId).length;
      const directFiles = files.filter((f) => f.folderId === folderId).length;
      // Also count nested items when folder acts as parent category like MATHS
      if (directSubfolders > 0 && directFiles === 0) {
        return directSubfolders;
      }
      return directSubfolders + directFiles;
    },
    [folders, files]
  );

  const visibleFolders = useMemo(() => {
    if (sidebarFilter !== 'browse') return [];
    const q = searchQuery.trim().toLowerCase();
    return folders
      .filter((f) => f.parentId === currentFolderId)
      .filter((f) => (!q ? true : f.name.toLowerCase().includes(q)))
      .sort((a, b) => compareNaturalNamesAscending(a.name, b.name));
  }, [folders, currentFolderId, searchQuery, sidebarFilter]);

  const visibleFiles = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    let list = files;
    if (sidebarFilter === 'offline') {
      list = files.filter((f) => f.offlineCached);
    } else if (sidebarFilter === 'restricted') {
      list = files.filter((f) => !f.accessGranted);
    } else if (!q) {
      list = files.filter((f) => f.folderId === currentFolderId);
    }

    if (q) {
      list = files.filter(
        (f) =>
          f.name.toLowerCase().includes(q) ||
          f.tags.some((t) => t.toLowerCase().includes(q))
      );
    }

    return [...list].sort((a, b) => {
      if (fileSortMode === 'recent') {
        return b.createdAtMs - a.createdAtMs;
      }
      if (fileSortMode === 'desc') {
        return compareNaturalNamesAscending(b.name, a.name) || b.createdAtMs - a.createdAtMs;
      }
      return compareNaturalNamesAscending(a.name, b.name) || a.createdAtMs - b.createdAtMs;
    });
  }, [files, currentFolderId, searchQuery, sidebarFilter, fileSortMode]);

  const totalItemsInCurrentView = visibleFolders.length + visibleFiles.length;
  const selectionMode = selectedFileIds.size > 0;

  const toggleFileSelection = (fileId: string) => {
    setSelectedFileIds((prev) => {
      const next = new Set(prev);
      if (next.has(fileId)) next.delete(fileId);
      else next.add(fileId);
      return next;
    });
  };

  const handleSelectAll = () => {
    if (selectedFileIds.size === visibleFiles.length) {
      setSelectedFileIds(new Set());
    } else {
      setSelectedFileIds(new Set(visibleFiles.map((f) => f.id)));
    }
  };

  // Selective File Picker Import
  const triggerFilePicker = async () => {
    setAddMenuOpen(false);
    const win = window as unknown as {
      showOpenFilePicker?: (opts: unknown) => Promise<Array<{ getFile: () => Promise<File> }>>;
    };

    if (typeof win.showOpenFilePicker === 'function') {
      try {
        const handles = await win.showOpenFilePicker({
          multiple: true,
          types: [
            {
              description: 'PDF Documents',
              accept: { 'application/pdf': ['.pdf'] },
            },
          ],
        });
        const pickedFiles = await Promise.all(handles.map((h) => h.getFile()));
        if (pickedFiles.length > 0) {
          setImportCandidates(
            pickedFiles.map((file, idx) => ({
              tempId: `cand_${Date.now()}_${idx}`,
              file,
              selected: true,
            }))
          );
        }
        return;
      } catch {
        // User cancelled or iframe blocked File System Access API; fall back to <input type="file">
      }
    }

    fileInputRef.current?.click();
  };

  const handleFileInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const picked = Array.from(e.target.files || []).filter(
      (f) => f.type === 'application/pdf' || f.name.toLowerCase().endsWith('.pdf')
    );
    e.target.value = '';
    if (picked.length === 0) return;

    setImportCandidates(
      picked.map((file, idx) => ({
        tempId: `cand_${Date.now()}_${idx}`,
        file,
        selected: true,
      }))
    );
  };

  const handleConfirmImport = async (approvedFiles: File[]) => {
    setImportCandidates([]);
    const targetFolder =
      sidebarFilter === 'browse' ? currentFolderId : 'root';
    const created: NoteFileItem[] = [];

    for (const rawFile of approvedFiles) {
      const ab = await rawFile.arrayBuffer();
      let pageCount = 1;
      try {
        const pdfDoc = await PDFDocument.load(ab, { ignoreEncryption: true });
        pageCount = Math.max(1, pdfDoc.getPageCount());
      } catch {
        pageCount = 1;
      }

      const id = sanitizeId('file');
      const now = Date.now();
      const item: NoteFileItem = {
        id,
        folderId: targetFolder,
        name: rawFile.name.slice(0, 200),
        sizeBytes: ab.byteLength,
        pageCount,
        accessGranted: true,
        offlineCached: true,
        tags: [],
        dateLabel: formatDateLabel(now),
        createdAtMs: now,
        updatedAtMs: now,
        synced: false,
        cloudChunksSynced: false,
      };
      await putPdfBlob(id, ab);
      await putFile(item);
      created.push(item);

      if (user && user.emailVerified && navigator.onLine) {
        void syncFileMetaToCloud(user.uid, item).then(() =>
          syncFileBinaryToCloud(user.uid, item)
        );
      }
    }

    setFiles((prev) => [...created, ...prev]);
    showToast(`Granted access to ${created.length} PDF ${created.length === 1 ? 'file' : 'files'}.`);
  };

  const handleSetFolderTheme = async (folderId: string, themeId: FolderThemeId) => {
    const next = { ...folderThemes, [folderId]: themeId };
    setFolderThemes(next);
    await setSetting('folderThemes', next);
    const label = FOLDER_THEME_LIST.find((t) => t.id === themeId)?.label || themeId;
    showToast(`Chapter theme set to ${label}`);
  };

  // Create Folder
  const handleCreateFolder = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newFolderName.trim().slice(0, 120);
    if (!trimmed) return;
    const now = Date.now();
    const id = sanitizeId('folder');
    const folder: FolderItem = {
      id,
      name: trimmed,
      parentId: sidebarFilter === 'browse' ? currentFolderId : 'root',
      createdAtMs: now,
      updatedAtMs: now,
      synced: false,
    };
    await putFolder(folder);
    const nextThemes = { ...folderThemes, [id]: newFolderTheme };
    setFolderThemes(nextThemes);
    await setSetting('folderThemes', nextThemes);

    setFolders((prev) => [...prev, folder]);
    setNewFolderName('');
    setNewFolderOpen(false);
    if (user && user.emailVerified && navigator.onLine) {
      void syncFolderToCloud(user.uid, folder);
    }
  };

  // Toggle Selective Permission
  const handleToggleFilePermission = async (file: NoteFileItem) => {
    const updated: NoteFileItem = {
      ...file,
      accessGranted: !file.accessGranted,
      updatedAtMs: Date.now(),
      synced: false,
    };
    await putFile(updated);
    setFiles((prev) => prev.map((f) => (f.id === file.id ? updated : f)));
    if (user && user.emailVerified && navigator.onLine) {
      void syncFileMetaToCloud(user.uid, updated);
    }
    showToast(
      updated.accessGranted
        ? `Access granted for ${file.name}`
        : `Access revoked for ${file.name}`
    );
  };

  // Load PDF buffer (from IndexedDB offline cache or pull chunks from Firestore)
  const resolveFileBuffer = async (file: NoteFileItem): Promise<ArrayBuffer | null> => {
    const localBlob = await getPdfBlob(file.id);
    if (localBlob) return localBlob;

    if (user && user.emailVerified && navigator.onLine) {
      showToast('Downloading cached PDF from cloud...');
      const cloudBlob = await downloadFileBinaryFromCloud(user.uid, file.id);
      if (cloudBlob) {
        const updated: NoteFileItem = { ...file, offlineCached: true };
        await putFile(updated);
        setFiles((prev) => prev.map((f) => (f.id === file.id ? updated : f)));
        return cloudBlob;
      }
    }
    return null;
  };

  // Open file (respecting selective access gate; always starts in Read mode)
  const openFileInViewer = async (file: NoteFileItem, previewOnly = false) => {
    if (!file.accessGranted) {
      setLockedFilePrompt(file);
      return;
    }
    const buf = await resolveFileBuffer(file);
    if (!buf) {
      showToast('Offline binary not cached yet. Connect to sync or re-import.');
      return;
    }
    setActiveViewer({ file, buffer: buf, previewOnly, initialTool: 'hand' });
  };

  const open
