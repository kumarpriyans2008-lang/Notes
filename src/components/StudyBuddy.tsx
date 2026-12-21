import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Brain,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Eye,
  EyeOff,
  Headphones,
  Mic,
  MicOff,
  MoreVertical,
  PhoneOff,
  Radio,
  Send,
  Square,
  Trash2,
  Volume2,
  VolumeX,
  X,
  Zap,
} from 'lucide-react';
import {
  streamAssistantReply,
  type AssistantMode,
  type ChatTurn,
} from '../services/assistantClient';
import { GeminiVoicePlayer } from '../services/voiceClient';
import { GeminiLiveClient } from '../services/liveClient';

export const ASSISTANT_NAME = 'Disha';

type Status = 'idle' | 'listening' | 'thinking' | 'speaking';

interface Msg {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  mode?: AssistantMode;
  local?: boolean;
}

export interface PageContext {
  imageB64: string;
  pageNumber: number;
}

interface StudyBuddyProps {
  fileName: string;
  /** Renders the page the student is currently reading so the AI can see it. */
  getPageContext: () => Promise<PageContext | null>;
  /** True when the bottom annotation dock is visible, so the overlay sits above it. */
  hasDock: boolean;
}

const QUICK_ACTIONS: { label: string; prompt: string; preferredMode?: AssistantMode }[] = [
  {
    label: 'Explain',
    prompt: 'Is page ko simple Hinglish me samjhao aur key concepts highlight karo.',
    preferredMode: 'fast',
  },
  {
    label: 'Solve',
    prompt: 'Is page ka question step-by-step solve karo, JEE Mains level pe. Formula, Steps aur Answer clear dena.',
    preferredMode: 'strong',
  },
  {
    label: 'Formulas',
    prompt: 'Is page ke sabse important formulas aur quick JEE tricks batao.',
    preferredMode: 'fast',
  },
  {
    label: 'Trap check',
    prompt: 'Is topic me students kaunsi common mistakes ya JEE traps karte hain? Short me batao.',
    preferredMode: 'fast',
  },
  {
    label: 'Practice',
    prompt: 'Is concept par ek JEE Mains level ka practice question do. Solution abhi mat batana.',
    preferredMode: 'strong',
  },
];

const GREETING = 'Is page se kuch bhi pucho — bol ke ya likh ke.';
const PACE_OPTIONS = [0.75, 1, 1.25, 1.5, 2] as const;
type VoicePace = (typeof PACE_OPTIONS)[number];
const PACE_STORAGE_KEY = 'notes_eclipse_voice_pace_v3';
const ORB_POS_STORAGE_KEY = 'notes_ai_orb_pos';
const ORB_GROUP_W = 86; // orb (56) + gap (6) + close btn (24)
const ORB_GROUP_H = 56;

function clampOrbPos(x: number, y: number): { x: number; y: number } {
  const maxX = Math.max(8, (typeof window !== 'undefined' ? window.innerWidth : 390) - ORB_GROUP_W - 8);
  const maxY = Math.max(8, (typeof window !== 'undefined' ? window.innerHeight : 844) - ORB_GROUP_H - 8);
  return {
    x: Math.round(Math.min(maxX, Math.max(8, x))),
    y: Math.round(Math.min(maxY, Math.max(8, y))),
  };
}

function loadSavedOrbPos(): { x: number; y: number } | null {
  try {
    const raw = localStorage.getItem(ORB_POS_STORAGE_KEY);
    if (!raw) return null;
    const p = JSON.parse(raw);
    if (typeof p?.x === 'number' && typeof p?.y === 'number' && Number.isFinite(p.x) && Number.isFinite(p.y)) {
      return clampOrbPos(p.x, p.y);
    }
  } catch {
    // ignore storage errors
  }
  return null;
}

function loadSavedPace(): VoicePace {
  try {
    const raw = Number(localStorage.getItem(PACE_STORAGE_KEY));
    if (PACE_OPTIONS.includes(raw as VoicePace)) return raw as VoicePace;
  } catch {
    // ignore storage errors
  }
  return 1;
}

const SpeechRecognitionCtor: any =
  typeof window !== 'undefined'
    ? (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition
    : undefined;

// ---------- speech helpers ----------

function speakable(text: string): string {
  return text
    .replace(/[\p{Extended_Pictographic}\uFE0F]/gu, '')
    .replace(/\*\*|__|`|^#+\s?/gm, '')
    .replace(/\*/g, '')
    .replace(/×/g, ' times ')
    .replace(/÷/g, ' divided by ')
    .replace(/√/g, ' root of ')
    .replace(/²/g, ' squared ')
    .replace(/³/g, ' cubed ')
    .replace(/Δ/g, ' delta ')
    .replace(/θ/g, ' theta ')
    .replace(/π/g, ' pi ')
    .replace(/μ/g, ' mu ')
    .replace(/λ/g, ' lambda ')
    .replace(/ω/g, ' omega ')
    .replace(/→/g, ' gives ')
    .replace(/\^/g, ' power ')
    .replace(/\s=\s/g, ' equals ')
    .replace(/\s\+\s/g, ' plus ')
    .replace(/\s[-−]\s/g, ' minus ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Smart 2-clip narration splitter:
// - Clip 1 kicks off immediately on the first short sentence (~45-130 chars) so voice starts fast (~2.5-4s)
// - Clip 2 narrates the remainder (max ~240 chars) in the background while Clip 1 plays (zero gap, minimal quota)
function takeFirstSentence(text: string): { chunk: string; next: number } {
  const sentRe = /[.!?।]+["')\]]*\s|\n/g;
  let m: RegExpExecArray | null;
  while ((m = sentRe.exec(text))) {
    const end = m.index + m[0].length;
    if (end >= 32) return { chunk: text.slice(0, end), next: end };
  }
  if (text.length >= 110) {
    const ws = text.lastIndexOf(' ', 110);
    if (ws > 45) return { chunk: text.slice(0, ws + 1), next: ws + 1 };
  }
  return { chunk: '', next: 0 };
}

function clipForSpeech(text: string, maxChars: number): string {
  const raw = text.trim();
  if (raw.length <= maxChars) return raw;
  const cut = raw.slice(0, maxChars);
  const stop = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '), cut.lastIndexOf('\n'));
  if (stop > Math.floor(maxChars * 0.45)) return cut.slice(0, stop + 1);
  const ws = cut.lastIndexOf(' ');
  return ws > Math.floor(maxChars * 0.45) ? cut.slice(0, ws) : cut;
}

// ---------- formatting helpers ----------

function renderInlineBold(text: string) {
  return text.split(/(\*\*[^*]+\*\*)/g).map((part, i) =>
    part.startsWith('**') && part.endsWith('**') && part.length > 4 ? (
      <strong key={i} className="font-semibold text-white">
        {part.slice(2, -2)}
      </strong>
    ) : (
      <React.Fragment key={i}>{part.replace(/\*/g, '')}</React.Fragment>
    )
  );
}

function renderFormattedReply(text: string, streaming = false) {
  const lines = text.split('\n');
  return (
    <div className="space-y-1.5">
      {lines.map((rawLine, idx) => {
        const line = rawLine.trim();
        if (!line) return <div key={idx} className="h-1" />;

        if (/^answer\s*:/i.test(line)) {
          return (
            <div
              key={idx}
              className="mt-1.5 px-3 py-2 rounded-xl bg-emerald-500/12 border border-emerald-400/25 text-emerald-200 font-medium"
            >
              {renderInlineBold(line)}
            </div>
          );
        }
        if (/^formula\s*:/i.test(line)) {
          return (
            <div
              key={idx}
              className="px-3 py-1.5 rounded-xl bg-sky-500/12 border border-sky-400/20 text-sky-200"
            >
              {renderInlineBold(line)}
            </div>
          );
        }
        if (/^(trap|trick|shortcut)\s*:/i.test(line)) {
          return (
            <div
              key={idx}
              className="px-3 py-1.5 rounded-xl bg-amber-500/12 border border-amber-400/20 text-amber-200"
            >
              {renderInlineBold(line)}
            </div>
          );
        }
        if (/^step\s+\d+\s*:/i.test(line)) {
          return (
            <p key={idx} className="pl-2.5 border-l-2 border-white/15 text-zinc-100">
              {renderInlineBold(line)}
            </p>
          );
        }
        return (
          <p key={idx} className="text-zinc-100">
            {renderInlineBold(line)}
          </p>
        );
      })}
      {streaming && (
        <span className="inline-block w-1.5 h-4 align-middle ml-0.5 rounded-sm bg-sky-400 animate-pulse" />
      )}
    </div>
  );
}

const uid = () => `m_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;

/** Floating dark obsidian orb inspired by ambient voice assistants. */
const EclipseOrb: React.FC<{
  status: Status;
  open: boolean;
  faded: boolean;
  onClick: () => void;
  onPointerEnter: () => void;
}> = ({ status, open, faded, onClick, onPointerEnter }) => {
  const activeAnim = status === 'thinking' || status === 'listening' || status === 'speaking';
  return (
    <button
      type="button"
      onClick={onClick}
      onPointerEnter={onPointerEnter}
      aria-label={open ? 'Close Disha overlay' : `Ask ${ASSISTANT_NAME}`}
      title={`${ASSISTANT_NAME} (A open · M mic)`}
      className={`relative w-14 h-14 rounded-full overflow-hidden shadow-[0_10px_30px_rgba(0,0,0,0.75)] ring-1 ring-white/15 transition-all duration-700 active:scale-95 ${
        faded ? 'opacity-[0.14] scale-95' : 'opacity-100 scale-100'
      }`}
    >
      {/* Deep obsidian base */}
      <span className="absolute inset-0 bg-[#07070b]" />

      {/* Rotating aurora crescent glow */}
      <span
        className={`absolute -inset-3 rounded-full blur-md opacity-90 ${
          activeAnim ? 'eclipse-orb-glow-fast' : 'eclipse-orb-glow'
        }`}
        style={{
          background:
            status === 'listening'
              ? 'conic-gradient(from 180deg, transparent 0deg, transparent 120deg, #10b981 200deg, #22d3ee 260deg, transparent 320deg)'
              : status === 'thinking'
                ? 'conic-gradient(from 180deg, transparent 0deg, #8b5cf6 90deg, #38bdf8 200deg, #ec4899 300deg, transparent 360deg)'
                : 'conic-gradient(from 180deg, transparent 0deg, transparent 130deg, #3b82f6 195deg, #22d3ee 235deg, #818cf8 275deg, transparent 330deg)',
        }}
      />

      {/* Glossy dark inner eclipse cap so the glow peeks softly from the lower edge */}
      <span
        className="absolute inset-[2px] rounded-full"
        style={{
          background:
            'radial-gradient(circle at 50% 24%, #09090d 0%, #07070b 52%, rgba(7,7,11,0.58) 78%, rgba(56,189,248,0.18) 100%)',
        }}
      />

      {/* Subtle status icon only when listening or open */}
      <span className="relative z-10 w-full h-full flex items-center justify-center">
        {status === 'listening' ? (
          <Mic className="w-5 h-5 text-emerald-300 drop-shadow" />
        ) : status === 'speaking' ? (
          <span className="flex items-end gap-0.5 h-4">
            <span className="w-1 h-2.5 rounded-full bg-sky-300 animate-pulse" />
            <span className="w-1 h-4 rounded-full bg-cyan-200 animate-pulse [animation-delay:120ms]" />
            <span className="w-1 h-2 rounded-full bg-indigo-300 animate-pulse [animation-delay:240ms]" />
          </span>
        ) : null}
      </span>
    </button>
  );
};

// ---------- main component ----------

export const StudyBuddy: React.FC<StudyBuddyProps> = ({ fileName, getPageContext, hasDock }) => {
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [faded, setFaded] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [orbPos, setOrbPos] = useState<{ x: number; y: number } | null>(loadSavedOrbPos);
  const [draggingOrb, setDraggingOrb] = useState(false);
  const [status, setStatus] = useState<Status>('idle');
  const [messages, setMessages] = useState<Msg[]>([]);
  const [input, setInput] = useState('');
  const [interim, setInterim] = useState('');
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [mode, setMode] = useState<AssistantMode>('fast');
  const [usePage, setUsePage] = useState(true);
  const [voiceReply, setVoiceReply] = useState(true);
  const [voicePace, setVoicePace] = useState<VoicePace>(loadSavedPace);
  const [handsFree, setHandsFree] = useState(false);
  const [lang, setLang] = useState<'en-IN' | 'hi-IN'>('hi-IN');
  const [liveState, setLiveState] = useState<'off' | 'connecting' | 'live'>('off');
  const [liveMuted, setLiveMuted] = useState(false);
  const [liveLevel, setLiveLevel] = useState(0);
  const [liveUserText, setLiveUserText] = useState('');
  const [liveAiText, setLiveAiText] = useState('');

  const scrollRef = useRef<HTMLDivElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const recRef = useRef<any>(null);
  const fadeTimerRef = useRef(0);
  const emptyListensRef = useRef(0);
  const voicePlayerRef = useRef<GeminiVoicePlayer | null>(null);
  const liveClientRef = useRef<GeminiLiveClient | null>(null);
  const liveUserBufRef = useRef('');
  const liveAiBufRef = useRef('');
  const typeTimerRef = useRef(0);
  const revealedTargetRef = useRef('');
  const revealedShownRef = useRef('');
  const activeBotIdRef = useRef<string | null>(null);
  const charsPerTickRef = useRef(2);
  const audioFallbackTimerRef = useRef(0);

  const streamDoneRef = useRef(true);
  const dragStateRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    origX: number;
    origY: number;
    moved: boolean;
  } | null>(null);
  const suppressOrbClickRef = useRef(false);
  const orbWrapRef = useRef<HTMLDivElement>(null);
  const messagesRef = useRef<Msg[]>([]);
  messagesRef.current = messages;
  const statusRef = useRef<Status>('idle');
  statusRef.current = status;
  const settingsRef = useRef({ usePage, voiceReply, voicePace, handsFree, lang, open, mode });
  settingsRef.current = { usePage, voiceReply, voicePace, handsFree, lang, open, mode };
  const sendRef = useRef<(text: string, overrideMode?: AssistantMode) => void>(() => {});
  const startListeningRef = useRef<() => void>(() => {});

  const getVoicePlayer = useCallback(() => {
    if (!voicePlayerRef.current) {
      voicePlayerRef.current = new GeminiVoicePlayer();
    }
    return voicePlayerRef.current;
  }, []);

  const stopTypewriter = useCallback(() => {
    if (typeTimerRef.current) {
      window.clearInterval(typeTimerRef.current);
      typeTimerRef.current = 0;
    }
  }, []);

  /**
   * Smoothly types revealed text right alongside the live Gemini Eclipse narration
   * instead of dumping the whole reply silently before audio begins.
   */
  const pumpTypewriter = useCallback(() => {
    if (typeTimerRef.current) return;
    typeTimerRef.current = window.setInterval(() => {
      const botId = activeBotIdRef.current;
      const target = revealedTargetRef.current;
      const shown = revealedShownRef.current;
      if (!botId) {
        stopTypewriter();
        return;
      }
      if (shown.length >= target.length) {
        if (streamDoneRef.current) stopTypewriter();
        return;
      }
      // Reveal characters smoothly at the exact pace of the live Gemini voice clip
      const step = Math.max(1, charsPerTickRef.current);
      const nextText = target.slice(0, Math.min(target.length, shown.length + step));
      revealedShownRef.current = nextText;
      setMessages((prev) => prev.map((m) => (m.id === botId ? { ...m, text: nextText } : m)));
    }, 45);
  }, [stopTypewriter]);

  useEffect(() => {
    getVoicePlayer().setPace(voicePace);
    liveClientRef.current?.setPace(voicePace);
    try {
      localStorage.setItem(PACE_STORAGE_KEY, String(voicePace));
    } catch {
      // ignore storage errors
    }
  }, [getVoicePlayer, voicePace]);

  const cyclePace = useCallback(() => {
    setVoicePace((prev) => {
      const idx = PACE_OPTIONS.indexOf(prev);
      return PACE_OPTIONS[(idx + 1) % PACE_OPTIONS.length];
    });
  }, []);

  const poke = useCallback(() => {
    setFaded(false);
    window.clearTimeout(fadeTimerRef.current);
    fadeTimerRef.current = window.setTimeout(() => {
      if (statusRef.current === 'idle' && !liveClientRef.current?.isActive()) {
        setFaded(true);
      }
    }, 40_000);
  }, []);

  useEffect(() => {
    poke();
    return () => window.clearTimeout(fadeTimerRef.current);
  }, [poke, status, open, input, messages.length, liveState]);

  // Keep a custom-placed AI orb safely inside the viewport if screen rotates or resizes
  useEffect(() => {
    const onResize = () => {
      setOrbPos((prev) => (prev ? clampOrbPos(prev.x, prev.y) : null));
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // ----- Gemini Eclipse voice output -----
  const finishIfDone = useCallback(() => {
    const stillSpeaking = voicePlayerRef.current?.isSpeaking() ?? false;
    if (!streamDoneRef.current || stillSpeaking) return;
    setStatus((s) => (s === 'speaking' || s === 'thinking' ? 'idle' : s));
    const st = settingsRef.current;
    if (st.handsFree && st.open && st.voiceReply) {
      window.setTimeout(() => startListeningRef.current(), 350);
    }
  }, []);

  useEffect(() => {
    const player = getVoicePlayer();
    player.setCallbacks({
      onSpeakingChange: (speaking) => {
        if (speaking) {
          setVoiceError(null);
          setStatus('speaking');
        } else {
          finishIfDone();
        }
      },
      onError: () => {
        setVoiceError('Voice temporarily busy — text reply is ready');
        const botId = activeBotIdRef.current;
        if (botId && revealedTargetRef.current) {
          pumpTypewriter();
        }
      },
    });
    return () => {
      player.dispose();
      voicePlayerRef.current = null;
    };
  }, [finishIfDone, getVoicePlayer, pumpTypewriter]);

  const cancelSpeech = useCallback(() => {
    voicePlayerRef.current?.cancel();
  }, []);

  const enqueueNarration = useCallback(
    (rawChunk: string, fullTextOnStart?: string) => {
      const clean = speakable(rawChunk);
      if (!clean) {
        if (fullTextOnStart) {
          revealedTargetRef.current = fullTextOnStart;
          pumpTypewriter();
        }
        return;
      }
      const player = getVoicePlayer();
      player.enqueue(clean, (durationSec) => {
        window.clearTimeout(audioFallbackTimerRef.current);
        const revealTarget = fullTextOnStart ?? rawChunk;
        revealedTargetRef.current += revealTarget;
        // Match typewriter tick size (~45ms interval = ~22 ticks/sec) to real spoken clip duration
        if (durationSec > 0.5) {
          const ticks = Math.max(10, (durationSec * 1000) / 45);
          charsPerTickRef.current = Math.max(1, Math.ceil(revealTarget.length / ticks));
        } else {
          charsPerTickRef.current = Math.max(1, Math.round(2 * settingsRef.current.voicePace));
        }
        pumpTypewriter();
      });
    },
    [getVoicePlayer, pumpTypewriter]
  );

  const killRecognition = useCallback(() => {
    const r = recRef.current;
    if (!r) return;
    r.onend = null;
    r.onresult = null;
    r.onerror = null;
    try {
      r.abort();
    } catch {
      // ignore
    }
    recRef.current = null;
  }, []);

  // ----- send message -----
  const send = useCallback(
    async (rawText: string, overrideMode?: AssistantMode) => {
      const text = rawText.trim();
      if (!text) return;

      killRecognition();
      cancelSpeech();
      stopTypewriter();
      setVoiceError(null);
      getVoicePlayer().unlock();
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;

      const activeMode = overrideMode ?? settingsRef.current.mode;
      const userMsg: Msg = { id: uid(), role: 'user', text };
      const botId = uid();
      activeBotIdRef.current = botId;
      revealedTargetRef.current = '';
      revealedShownRef.current = '';

      const history: ChatTurn[] = [...messagesRef.current.filter((m) => !m.local), userMsg].map((m) => ({
        role: m.role,
        text: m.text,
      }));
      setOpen(true);
      setMenuOpen(false);
      setMessages((prev) => [...prev, userMsg, { id: botId, role: 'assistant', text: '', mode: activeMode }]);
      setInput('');
      setInterim('');
      setStatus('thinking');
      streamDoneRef.current = false;

      const st = settingsRef.current;
      const isSimpleGreeting =
        /^(hi|hii|hello|hey|namaste|ok|okay|thanks|thank you|bye|good morning|good night)[!.\s]*$/i.test(
          text
        );
      let pageCtx: PageContext | null = null;
      if (st.usePage && !isSimpleGreeting) {
        try {
          pageCtx = await Promise.race([
            getPageContext(),
            new Promise<null>((resolve) => window.setTimeout(() => resolve(null), 1500)),
          ]);
        } catch {
          pageCtx = null;
        }
      }
      if (controller.signal.aborted) return;

      window.clearTimeout(audioFallbackTimerRef.current);
      let firstQueued = false;
      let queuedEnd = 0;

      // Safety fallback: if Gemini voice takes >5.5s to start, begin writing so UI never feels stuck
      if (settingsRef.current.voiceReply) {
        audioFallbackTimerRef.current = window.setTimeout(() => {
          if (controller.signal.aborted) return;
          if (!revealedTargetRef.current && latestFullRef.current) {
            charsPerTickRef.current = Math.max(1, Math.round(2 * settingsRef.current.voicePace));
            revealedTargetRef.current = latestFullRef.current;
            pumpTypewriter();
          }
        }, 5500);
      }

      const updateBotInstant = (full: string) => {
        revealedTargetRef.current = full;
        revealedShownRef.current = full;
        setMessages((prev) => prev.map((m) => (m.id === botId ? { ...m, text: full } : m)));
      };

      const latestFullRef = { current: '' };

      try {
        const full = await streamAssistantReply({
          messages: history,
          pageImage: pageCtx?.imageB64 ?? null,
          pageNumber: pageCtx?.pageNumber ?? null,
          fileName,
          mode: activeMode,
          signal: controller.signal,
          onText: (partial) => {
            latestFullRef.current = partial;
            if (!settingsRef.current.voiceReply) {
              updateBotInstant(partial);
              return;
            }
            // Start Gemini voice clip #1 the moment the first short sentence arrives
            // so voice & writing begin together right away
            if (!firstQueued) {
              const first = takeFirstSentence(partial);
              if (first.chunk) {
                firstQueued = true;
                queuedEnd = first.next;
                enqueueNarration(first.chunk, first.chunk);
              }
            }
          },
        });
        if (controller.signal.aborted) return;
        latestFullRef.current = full;
        if (settingsRef.current.voiceReply) {
          if (!firstQueued) {
            // Very short reply: one single call synced right with writing
            const spoken = clipForSpeech(full, 240);
            enqueueNarration(spoken, full);
          } else {
            const rest = full.slice(queuedEnd);
            if (rest.trim()) {
              const spokenRest = clipForSpeech(rest, 220);
              enqueueNarration(spokenRest, rest);
            }
          }
        } else {
          updateBotInstant(full);
        }
        streamDoneRef.current = true;
        finishIfDone();
      } catch (err) {
        if (controller.signal.aborted) return;
        window.clearTimeout(audioFallbackTimerRef.current);
        streamDoneRef.current = true;
        stopTypewriter();
        const offline = typeof navigator !== 'undefined' && !navigator.onLine;
        const message = offline
          ? 'Internet nahi hai. Online aake dobara try karo.'
          : err instanceof Error && err.message
            ? err.message
            : 'Kuch gadbad ho gayi. Dobara try karo.';
        setMessages((prev) =>
          prev.map((m) => (m.id === botId ? { ...m, text: message, local: true } : m))
        );
        setStatus('idle');
      }
    },
    [
      cancelSpeech,
      enqueueNarration,
      fileName,
      finishIfDone,
      getPageContext,
      getVoicePlayer,
      killRecognition,
      stopTypewriter,
    ]
  );
  sendRef.current = send;

  // ----- voice listening -----
  const stopListening = useCallback(() => {
    try {
      recRef.current?.stop?.();
    } catch {
      // ignore
    }
  }, []);

  const startListening = useCallback(() => {
    setVoiceError(null);
    if (!SpeechRecognitionCtor) {
      setOpen(true);
      setVoiceError('Is browser me mic support nahi hai — Chrome use karo ya likh ke pucho.');
      return;
    }
    if (recRef.current) {
      try {
        recRef.current.stop?.();
      } catch {
        // ignore
      }
      recRef.current = null;
      return;
    }
    getVoicePlayer().unlock();
    setOpen(true);
    cancelSpeech();
    abortRef.current?.abort();
    window.clearTimeout(audioFallbackTimerRef.current);

    const rec = new SpeechRecognitionCtor();
    rec.lang = settingsRef.current.lang;
    rec.interimResults = true;
    rec.continuous = false;
    rec.maxAlternatives = 1;
    let finalText = '';

    rec.onstart = () => {
      setVoiceError(null);
      setStatus('listening');
    };
    rec.onresult = (e: any) => {
      let interimText = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        if (r.isFinal) finalText += `${r[0].transcript} `;
        else interimText += r[0].transcript;
      }
      setInterim(`${finalText}${interimText}`.trim());
    };
    rec.onerror = (e: any) => {
      const code = String(e?.error || '');
      if (code === 'not-allowed' || code === 'service-not-allowed') {
        setHandsFree(false);
        setVoiceError('Mic permission allow karo (browser lock icon → Microphone → Allow).');
        recRef.current = null;
        setStatus('idle');
      } else if (code === 'audio-capture') {
        setVoiceError('Mic detect nahi hua. Check karo koi aur app mic use na kar rahi ho.');
        recRef.current = null;
        setStatus('idle');
      } else if (code === 'network') {
        setVoiceError('Voice recognition ke liye internet chahiye. Likh ke bhi puch sakte ho.');
        recRef.current = null;
        setStatus('idle');
      } else if (code === 'language-not-supported') {
        setLang('en-IN');
        setVoiceError('Switched mic language to EN — tap mic again.');
        recRef.current = null;
        setStatus('idle');
      } else if (code === 'no-speech') {
        setVoiceError('Kuch sunayi nahi diya — mic tap karke thoda close bolo.');
      }
    };
    rec.onend = () => {
      recRef.current = null;
      setInterim('');
      const heard = finalText.trim();
      if (heard) {
        emptyListensRef.current = 0;
        setVoiceError(null);
        sendRef.current(heard);
      } else {
        setStatus('idle');
        emptyListensRef.current += 1;
        if (settingsRef.current.handsFree && emptyListensRef.current < 3) {
          window.setTimeout(() => startListeningRef.current(), 300);
        } else {
          emptyListensRef.current = 0;
        }
      }
    };

    recRef.current = rec;
    try {
      rec.start();
      setStatus('listening');
    } catch {
      recRef.current = null;
      setStatus('idle');
      setVoiceError('Mic start nahi ho paya — ek baar aur tap karo ya permission allow karo.');
    }
  }, [cancelSpeech, getVoicePlayer]);
  startListeningRef.current = startListening;

  const stopLive = useCallback(() => {
    liveClientRef.current?.stop();
    liveUserBufRef.current = '';
    liveAiBufRef.current = '';
    setLiveUserText('');
    setLiveAiText('');
    setLiveMuted(false);
    setLiveLevel(0);
    setLiveState('off');
    setStatus('idle');
  }, []);

  const startLive = useCallback(() => {
    killRecognition();
    cancelSpeech();
    stopTypewriter();
    abortRef.current?.abort();
    window.clearTimeout(audioFallbackTimerRef.current);
    setVoiceError(null);
    setMenuOpen(false);
    setOpen(true);

    if (!liveClientRef.current) {
      liveClientRef.current = new GeminiLiveClient();
    }
    const client = liveClientRef.current;
    client.setCallbacks({
      onStateChange: (state) => {
        if (state === 'connecting') {
          setLiveState('connecting');
          setStatus('thinking');
        } else if (state === 'live') {
          setVoiceError(null);
          setLiveState('live');
          setStatus('listening');
        } else {
          setLiveState('off');
          setLiveMuted(false);
          setLiveLevel(0);
          setStatus('idle');
        }
      },
      onSpeakingChange: (speaking) => {
        if (!client.isActive()) return;
        setStatus(speaking ? 'speaking' : 'listening');
      },
      onUserText: (chunk) => {
        liveUserBufRef.current = (liveUserBufRef.current + chunk).trimStart();
        setLiveUserText(liveUserBufRef.current);
      },
      onAiText: (chunk) => {
        liveAiBufRef.current = liveAiBufRef.current + chunk;
        setLiveAiText(liveAiBufRef.current.trimStart());
      },
      onInterrupted: () => {
        liveAiBufRef.current = '';
        setLiveAiText('');
        setStatus('listening');
      },
      onTurnComplete: () => {
        const uText = liveUserBufRef.current.trim();
        const aText = liveAiBufRef.current.trim();
        if (uText || aText) {
          setMessages((prev) => [
            ...prev,
            ...(uText ? [{ id: uid(), role: 'user' as const, text: uText }] : []),
            ...(aText ? [{ id: uid(), role: 'assistant' as const, text: aText, mode: settingsRef.current.mode }] : []),
          ]);
        }
        liveUserBufRef.current = '';
        liveAiBufRef.current = '';
        setLiveUserText('');
        setLiveAiText('');
      },
      onError: (msg) => {
        setVoiceError(msg);
      },
      onLevelChange: (lvl) => {
        setLiveLevel(lvl);
      },
    });

    const st = settingsRef.current;
    void client.start({
      fileName,
      mode: st.mode,
      pace: st.voicePace,
    });

    // Attach current PDF page snapshot right away without blocking mic open
    if (st.usePage) {
      getPageContext()
        .then((ctx) => {
          if (ctx?.imageB64 && client.isActive()) {
            client.sendPageImage(ctx.imageB64);
          }
        })
        .catch(() => {});
    }
  }, [cancelSpeech, fileName, getPageContext, killRecognition, stopTypewriter]);

  const stopEverything = useCallback(() => {
    window.clearTimeout(audioFallbackTimerRef.current);
    abortRef.current?.abort();
    cancelSpeech();
    stopTypewriter();
    if (liveClientRef.current?.isActive()) {
      stopLive();
    }
    if (activeBotIdRef.current && revealedTargetRef.current) {
      const botId = activeBotIdRef.current;
      const target = revealedTargetRef.current;
      revealedShownRef.current = target;
      setMessages((prev) => prev.map((m) => (m.id === botId ? { ...m, text: target } : m)));
    }
    streamDoneRef.current = true;
    killRecognition();
    setInterim('');
    setStatus('idle');
  }, [cancelSpeech, killRecognition, stopLive, stopTypewriter]);

  const closePanel = useCallback(() => {
    stopEverything();
    setHandsFree(false);
    setMenuOpen(false);
    setExpanded(false);
    setOpen(false);
  }, [stopEverything]);

  const copyMessage = useCallback(async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      window.setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1600);
    } catch {
      // clipboard unavailable
    }
  }, []);

  useEffect(() => {
    if (open && messagesRef.current.length === 0) {
      setMessages([{ id: uid(), role: 'assistant', text: GREETING, local: true }]);
    }
  }, [open]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, interim, open, expanded]);

  useEffect(
    () => () => {
      abortRef.current?.abort();
      stopTypewriter();
      voicePlayerRef.current?.dispose();
      liveClientRef.current?.stop();
      const r = recRef.current;
      if (r) {
        r.onend = null;
        try {
          r.abort();
        } catch {
          // ignore
        }
      }
    },
    [stopTypewriter]
  );

  // Keyboard shortcuts: A = open/close, M = mic, Esc = stop/close
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const typing =
        !!target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable);
      if (e.key === 'Escape') {
        if (settingsRef.current.open) {
          if (statusRef.current !== 'idle') stopEverything();
          else closePanel();
        }
        return;
      }
      if (typing || e.ctrlKey || e.metaKey || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k === 'a') {
        e.preventDefault();
        if (settingsRef.current.open) closePanel();
        else {
          setDismissed(false);
          setOpen(true);
        }
        poke();
      } else if (k === 'm') {
        e.preventDefault();
        if (recRef.current) stopListening();
        else startListening();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [closePanel, poke, startListening, stopEverything, stopListening]);

  const busy = status !== 'idle';
  const lastAssistant = [...messages].reverse().find((m) => m.role === 'assistant');
  const orbBottom = hasDock ? 'bottom-[86px]' : 'bottom-5';
  const cardBottom = hasDock ? 'bottom-[152px]' : 'bottom-[86px]';

  const orbInUpperHalf =
    orbPos !== null &&
    typeof window !== 'undefined' &&
    orbPos.y < window.innerHeight * 0.42;

  return (
    <>
      {open && (
        <div
          onPointerDown={poke}
          onPointerEnter={poke}
          onFocusCapture={poke}
          className={`fixed ${orbInUpperHalf ? 'top-[76px]' : cardBottom} left-3 right-3 sm:left-auto sm:right-4 sm:w-[410px] z-[45] flex flex-col rounded-[28px] bg-[#0B0B10]/94 backdrop-blur-2xl border border-white/10 shadow-[0_24px_70px_rgba(0,0,0,0.75)] overflow-hidden transition-all duration-700 ${
            faded ? 'opacity-[0.16]' : 'opacity-100'
          } ${expanded ? 'max-h-[68dvh] h-[520px]' : 'max-h-[46dvh]'}`}
        >
          {/* Minimal Clean Top Bar */}
          <div className="flex items-center justify-between gap-2 px-4 pt-3 pb-2">
            {/* Fast / Strong / Live segmented toggle */}
            <div className="inline-flex items-center p-0.5 rounded-full bg-white/[0.06] border border-white/[0.06]">
              <button
                type="button"
                onClick={() => setMode('fast')}
                className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-medium transition-colors ${
                  mode === 'fast' && liveState === 'off'
                    ? 'bg-sky-500/25 text-sky-300'
                    : 'text-zinc-400 hover:text-zinc-200'
                }`}
              >
                <Zap className="w-3 h-3" />
                Fast
              </button>
              <button
                type="button"
                onClick={() => setMode('strong')}
                className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-medium transition-colors ${
                  mode === 'strong' && liveState === 'off'
                    ? 'bg-violet-500/25 text-violet-300'
                    : 'text-zinc-400 hover:text-zinc-200'
                }`}
              >
                <Brain className="w-3 h-3" />
                Strong
              </button>
              <button
                type="button"
                onClick={() => {
                  if (liveState !== 'off') stopLive();
                  else startLive();
                }}
                className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-semibold transition-colors ${
                  liveState !== 'off'
                    ? 'bg-emerald-500/25 text-emerald-300'
                    : 'text-zinc-400 hover:text-emerald-300'
                }`}
              >
                <Radio className={`w-3 h-3 ${liveState === 'live' ? 'animate-pulse' : ''}`} />
                Live
              </button>
            </div>

            <div className="relative flex items-center gap-1">
              <button
                type="button"
                onClick={() => setUsePage((v) => !v)}
                title={usePage ? 'Reading current PDF page' : 'Page vision off'}
                aria-label="Toggle page context"
                className={`p-1.5 rounded-full transition-colors ${
                  usePage ? 'text-sky-400 bg-sky-500/12' : 'text-zinc-500 hover:text-zinc-300'
                }`}
              >
                {usePage ? <Eye className="w-4 h-4" /> : <EyeOff className="w-4 h-4" />}
              </button>

              <button
                type="button"
                onClick={() => {
                  setVoiceReply((v) => {
                    if (v) {
                      cancelSpeech();
                      setHandsFree(false);
                    }
                    return !v;
                  });
                }}
                title={voiceReply ? 'Gemini Eclipse voice on' : 'Voice reply off'}
                aria-label="Toggle voice reply"
                className={`p-1.5 rounded-full transition-colors ${
                  voiceReply ? 'text-sky-400 bg-sky-500/12' : 'text-zinc-500 hover:text-zinc-300'
                }`}
              >
                {voiceReply ? <Volume2 className="w-4 h-4" /> : <VolumeX className="w-4 h-4" />}
              </button>

              <button
                type="button"
                onClick={cyclePace}
                title="Change AI voice speed (0.75× – 2×)"
                aria-label="Change voice speed"
                className="px-2 py-1 rounded-full text-[11px] font-semibold tabular-nums text-sky-300 bg-sky-500/12 border border-sky-400/20 hover:bg-sky-500/20 transition-colors"
              >
                {voicePace}×
              </button>

              <button
                type="button"
                onClick={() => setExpanded((v) => !v)}
                title={expanded ? 'Compact overlay' : 'Expand full chat'}
                aria-label={expanded ? 'Collapse chat' : 'Expand chat'}
                className="p-1.5 rounded-full text-zinc-400 hover:text-white hover:bg-white/[0.06] transition-colors"
              >
                {expanded ? <ChevronDown className="w-4 h-4" /> : <ChevronUp className="w-4 h-4" />}
              </button>

              <button
                type="button"
                onClick={() => setMenuOpen((v) => !v)}
                aria-label="More options"
                className="p-1.5 rounded-full text-zinc-400 hover:text-white hover:bg-white/[0.06] transition-colors"
              >
                <MoreVertical className="w-4 h-4" />
              </button>

              <button
                type="button"
                onClick={closePanel}
                aria-label="Close AI"
                title="Close"
                className="w-7 h-7 rounded-full flex items-center justify-center bg-white/[0.08] border border-white/15 text-zinc-200 hover:bg-rose-500/90 hover:border-rose-400/60 hover:text-white transition-colors"
              >
                <X className="w-4 h-4" />
              </button>

              {/* Clean Overflow Menu */}
              {menuOpen && (
                <div className="absolute right-0 top-9 z-20 w-52 rounded-2xl bg-[#16161d] border border-white/10 shadow-2xl p-1.5 space-y-1">
                  <div className="px-2.5 pt-1.5 pb-1">
                    <div className="flex items-center justify-between text-[11px] text-zinc-400 mb-1.5">
                      <span>AI voice speed</span>
                      <span className="font-semibold text-sky-400 tabular-nums">{voicePace}×</span>
                    </div>
                    <div className="grid grid-cols-5 gap-1">
                      {PACE_OPTIONS.map((p) => (
                        <button
                          key={p}
                          type="button"
                          onClick={() => setVoicePace(p)}
                          className={`py-1 rounded-lg text-[10.5px] font-medium tabular-nums transition-colors ${
                            voicePace === p
                              ? 'bg-sky-500/25 text-sky-200 border border-sky-400/30'
                              : 'bg-white/[0.04] text-zinc-400 hover:text-zinc-200 hover:bg-white/[0.08]'
                          }`}
                        >
                          {p}×
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="h-px bg-white/[0.07] mx-1.5" />
                  <button
                    type="button"
                    onClick={() => {
                      const next = !handsFree;
                      setHandsFree(next);
                      setMenuOpen(false);
                      if (next) {
                        setVoiceReply(true);
                        if (!busy) startListening();
                      } else {
                        stopEverything();
                      }
                    }}
                    className="w-full flex items-center gap-2.5 px-3 py-2 rounded-xl text-xs text-zinc-200 hover:bg-white/[0.06]"
                  >
                    <Headphones className={`w-3.5 h-3.5 ${handsFree ? 'text-emerald-400' : 'text-zinc-400'}`} />
                    {handsFree ? 'Hands-free: On' : 'Hands-free: Off'}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setLang((l) => (l === 'en-IN' ? 'hi-IN' : 'en-IN'));
                      setMenuOpen(false);
                    }}
                    className="w-full flex items-center justify-between px-3 py-2 rounded-xl text-xs text-zinc-200 hover:bg-white/[0.06]"
                  >
                    <span>Mic language</span>
                    <span className="font-semibold text-sky-400">{lang === 'en-IN' ? 'EN' : 'HI'}</span>
                  </button>
                  {orbPos && (
                    <button
                      type="button"
                      onClick={() => {
                        setOrbPos(null);
                        try {
                          localStorage.removeItem(ORB_POS_STORAGE_KEY);
                        } catch {
                          // ignore
                        }
                        setMenuOpen(false);
                      }}
                      className="w-full flex items-center justify-between px-3 py-2 rounded-xl text-xs text-zinc-200 hover:bg-white/[0.06]"
                    >
                      <span>Reset AI position</span>
                      <span className="text-[10px] text-zinc-400">Corner</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      stopEverything();
                      setMessages([{ id: uid(), role: 'assistant', text: GREETING, local: true }]);
                      setMenuOpen(false);
                    }}
                    className="w-full flex items-center gap-2.5 px-3 py-2 rounded-xl text-xs text-rose-400 hover:bg-rose-500/10"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    Clear chat
                  </button>
                </div>
              )}
            </div>
          </div>

          {/* Caption View (Compact, like screenshot) OR Full Chat View */}
          {!expanded ? (
            <div ref={scrollRef} className="px-5 py-2.5 overflow-y-auto overscroll-contain max-h-[28dvh]">
              {liveState !== 'off' ? (
                <div className="space-y-2.5 py-1">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2 text-xs font-medium">
                      <span
                        className={`w-2 h-2 rounded-full ${
                          liveState === 'connecting'
                            ? 'bg-amber-400 animate-pulse'
                            : status === 'speaking'
                              ? 'bg-sky-400 animate-ping'
                              : liveMuted
                                ? 'bg-zinc-500'
                                : 'bg-emerald-400 animate-pulse'
                        }`}
                      />
                      <span className="text-zinc-300">
                        {liveState === 'connecting'
                          ? 'Connecting Gemini Live…'
                          : liveMuted
                            ? 'Mic muted'
                            : status === 'speaking'
                              ? 'Disha speaking · interrupt anytime'
                              : 'Live · just talk naturally'}
                      </span>
                    </div>
                    {!liveMuted && liveState === 'live' && (
                      <div className="flex items-end gap-0.5 h-3.5">
                        {[0.35, 0.7, 1, 0.6].map((mul, idx) => (
                          <span
                            key={idx}
                            className="w-1 rounded-full bg-emerald-400 transition-all duration-75"
                            style={{
                              height: `${Math.max(4, Math.min(14, Math.round(4 + liveLevel * 14 * mul)))}px`,
                            }}
                          />
                        ))}
                      </div>
                    )}
                  </div>
                  {liveUserText && (
                    <p className="text-[13.5px] text-emerald-300/90 italic">{liveUserText}</p>
                  )}
                  {liveAiText ? (
                    <div className="text-[15.5px] leading-[1.6] text-zinc-100">
                      {renderFormattedReply(liveAiText, status === 'speaking')}
                    </div>
                  ) : !liveUserText && lastAssistant?.text && !lastAssistant.local ? (
                    <div className="text-[14.5px] leading-[1.55] text-zinc-300/90">
                      {renderFormattedReply(lastAssistant.text, false)}
                    </div>
                  ) : null}
                </div>
              ) : interim ? (
                <p className="text-[16px] leading-relaxed text-emerald-300 italic">{interim}</p>
              ) : status === 'listening' ? (
                <div className="flex items-center gap-2.5 py-2 text-[15px] text-emerald-300">
                  <span className="w-2.5 h-2.5 rounded-full bg-emerald-400 animate-ping" />
                  <span>Listening… bolo apna question</span>
                </div>
              ) : lastAssistant ? (
                <div className="space-y-2">
                  {lastAssistant.text ? (
                    <div className="text-[15.5px] leading-[1.6] text-zinc-100">
                      {renderFormattedReply(
                        lastAssistant.text,
                        status === 'thinking' && !streamDoneRef.current
                      )}
                    </div>
                  ) : (
                    <div className="flex items-center gap-2 py-2 text-sm text-zinc-400">
                      <span className="flex gap-1">
                        <span className="w-1.5 h-1.5 rounded-full bg-sky-400 animate-bounce" />
                        <span className="w-1.5 h-1.5 rounded-full bg-violet-400 animate-bounce [animation-delay:120ms]" />
                        <span className="w-1.5 h-1.5 rounded-full bg-cyan-400 animate-bounce [animation-delay:240ms]" />
                      </span>
                      <span>{mode === 'strong' ? 'Solving carefully…' : 'Thinking…'}</span>
                    </div>
                  )}
                  {!lastAssistant.local && lastAssistant.text && !busy && (
                    <div className="flex items-center gap-3 pt-0.5">
                      <button
                        type="button"
                        onClick={() => {
                          getVoicePlayer().unlock();
                          setVoiceError(null);
                          const spoken = clipForSpeech(lastAssistant.text, 240);
                          cancelSpeech();
                          const player = getVoicePlayer();
                          const clean = speakable(spoken);
                          if (clean) player.enqueue(clean);
                        }}
                        className="inline-flex items-center gap-1 text-[11px] text-sky-400 hover:text-sky-300 transition-colors"
                      >
                        <Volume2 className="w-3 h-3" />
                        Listen
                      </button>
                      <button
                        type="button"
                        onClick={() => copyMessage(lastAssistant.id, lastAssistant.text)}
                        className="inline-flex items-center gap-1 text-[11px] text-zinc-500 hover:text-zinc-300 transition-colors"
                      >
                        {copiedId === lastAssistant.id ? (
                          <>
                            <Check className="w-3 h-3 text-emerald-400" />
                            Copied
                          </>
                        ) : (
                          <>
                            <Copy className="w-3 h-3" />
                            Copy
                          </>
                        )}
                      </button>
                    </div>
                  )}
                </div>
              ) : (
                <p className="text-[15.5px] leading-relaxed text-zinc-400">{GREETING}</p>
              )}
            </div>
          ) : (
            <div
              ref={scrollRef}
              className="flex-1 overflow-y-auto px-4 py-2 space-y-3 overscroll-contain"
            >
              {messages.map((m, i) => {
                const isStreamingLast =
                  i === messages.length - 1 && m.role === 'assistant' && !streamDoneRef.current;
                return (
                  <div
                    key={m.id}
                    className={`flex flex-col ${m.role === 'user' ? 'items-end' : 'items-start'}`}
                  >
                    <div
                      className={`max-w-[92%] rounded-2xl px-3.5 py-2.5 text-[14px] leading-relaxed break-words ${
                        m.role === 'user'
                          ? 'bg-sky-500/20 border border-sky-400/25 text-sky-50 rounded-br-sm'
                          : 'bg-white/[0.04] border border-white/[0.06] text-zinc-100 rounded-bl-sm'
                      }`}
                    >
                      {m.role === 'user' ? (
                        m.text
                      ) : m.text ? (
                        renderFormattedReply(m.text, isStreamingLast)
                      ) : (
                        <div className="flex items-center gap-2 py-0.5 text-xs text-zinc-400">
                          <span className="flex gap-1">
                            <span className="w-1.5 h-1.5 rounded-full bg-sky-400 animate-bounce" />
                            <span className="w-1.5 h-1.5 rounded-full bg-violet-400 animate-bounce [animation-delay:120ms]" />
                            <span className="w-1.5 h-1.5 rounded-full bg-cyan-400 animate-bounce [animation-delay:240ms]" />
                          </span>
                          <span>{m.mode === 'strong' ? 'Solving step-by-step…' : 'Replying…'}</span>
                        </div>
                      )}
                    </div>
                    {m.role === 'assistant' && !m.local && m.text && !isStreamingLast && (
                      <button
                        type="button"
                        onClick={() => copyMessage(m.id, m.text)}
                        className="mt-1 ml-1 inline-flex items-center gap-1 text-[10.5px] text-zinc-500 hover:text-zinc-300"
                      >
                        {copiedId === m.id ? (
                          <>
                            <Check className="w-3 h-3 text-emerald-400" />
                            Copied
                          </>
                        ) : (
                          <>
                            <Copy className="w-3 h-3" />
                            Copy
                          </>
                        )}
                      </button>
                    )}
                  </div>
                );
              })}
              {interim && (
                <div className="flex justify-end">
                  <div className="max-w-[88%] rounded-2xl rounded-br-sm px-3.5 py-2 text-sm bg-sky-500/25 text-sky-100 italic">
                    {interim}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Crisp Quick Action Row */}
          {voiceError && (
            <p className="px-4 pb-1 text-[11px] text-amber-400">{voiceError}</p>
          )}
          <div className="flex gap-1.5 overflow-x-auto px-4 py-1.5 [scrollbar-width:none]">
            {QUICK_ACTIONS.map((q) => (
              <button
                key={q.label}
                type="button"
                disabled={busy}
                onClick={() => send(q.prompt, q.preferredMode ?? mode)}
                className="shrink-0 px-3 py-1 rounded-full text-[11.5px] font-medium bg-white/[0.06] border border-white/[0.06] text-zinc-300 hover:bg-sky-500/20 hover:border-sky-400/30 hover:text-sky-200 disabled:opacity-35 transition-colors whitespace-nowrap"
              >
                {q.label}
              </button>
            ))}
          </div>

          {/* Clean Input Row */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const txt = input.trim();
              if (!txt) return;
              if (liveState === 'live' && liveClientRef.current?.isActive()) {
                liveClientRef.current.sendText(txt);
                setMessages((prev) => [...prev, { id: uid(), role: 'user', text: txt }]);
                setInput('');
              } else {
                send(txt);
              }
            }}
            className="flex items-center gap-2 px-3 pb-3 pt-1"
          >
            <input
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder={
                liveState === 'live'
                  ? 'Talk aloud or type here…'
                  : mode === 'strong'
                    ? 'Ask a JEE problem…'
                    : 'Ask anything…'
              }
              className="flex-1 min-w-0 rounded-full border border-white/10 bg-white/[0.05] px-4 py-2 text-[13.5px] text-white placeholder:text-zinc-500 focus:outline-none focus:border-sky-400/50 focus:bg-white/[0.08]"
            />
            {liveState !== 'off' ? (
              input.trim() ? (
                <button
                  type="submit"
                  aria-label="Send"
                  className="w-9 h-9 rounded-full bg-sky-500 text-white flex items-center justify-center shrink-0 hover:bg-sky-400 transition-colors"
                >
                  <Send className="w-4 h-4" />
                </button>
              ) : (
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => {
                      setLiveMuted((m) => {
                        liveClientRef.current?.setMuted(!m);
                        return !m;
                      });
                    }}
                    aria-label={liveMuted ? 'Unmute mic' : 'Mute mic'}
                    className={`w-9 h-9 rounded-full flex items-center justify-center transition-colors ${
                      liveMuted
                        ? 'bg-zinc-800 border border-white/15 text-zinc-400'
                        : 'bg-emerald-500/20 border border-emerald-400/35 text-emerald-300'
                    }`}
                  >
                    {liveMuted ? <MicOff className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
                  </button>
                  <button
                    type="button"
                    onClick={stopLive}
                    aria-label="End live call"
                    className="w-9 h-9 rounded-full bg-rose-500/90 text-white flex items-center justify-center hover:bg-rose-400 transition-colors"
                  >
                    <PhoneOff className="w-4 h-4" />
                  </button>
                </div>
              )
            ) : status === 'listening' ? (
              <button
                type="button"
                onClick={stopListening}
                aria-label="Stop listening"
                className="w-9 h-9 rounded-full bg-emerald-500 text-white flex items-center justify-center shrink-0 animate-pulse shadow-[0_0_16px_rgba(16,185,129,0.5)]"
              >
                <Mic className="w-4 h-4" />
              </button>
            ) : busy ? (
              <button
                type="button"
                onClick={stopEverything}
                aria-label="Stop"
                className="w-9 h-9 rounded-full bg-rose-500/90 text-white flex items-center justify-center shrink-0"
              >
                <Square className="w-3.5 h-3.5 fill-current" />
              </button>
            ) : input.trim() ? (
              <button
                type="submit"
                aria-label="Send"
                className="w-9 h-9 rounded-full bg-sky-500 text-white flex items-center justify-center shrink-0 hover:bg-sky-400 transition-colors"
              >
                <Send className="w-4 h-4" />
              </button>
            ) : (
              <button
                type="button"
                onClick={startLive}
                aria-label="Start Gemini Live voice"
                title="Start real-time voice conversation"
                className="w-9 h-9 rounded-full bg-emerald-500/18 border border-emerald-400/30 text-emerald-300 flex items-center justify-center shrink-0 hover:bg-emerald-500/28 transition-colors"
              >
                <Mic className="w-4 h-4" />
              </button>
            )}
          </form>
        </div>
      )}

      {/* Ambient Eclipse Floating Orb — draggable anywhere on screen, remembers position */}
      {dismissed && !open ? (
        <button
          type="button"
          onClick={() => {
            setDismissed(false);
            poke();
          }}
          aria-label="Show AI"
          title="Show Disha"
          className={`fixed right-0 ${orbBottom} z-[46] h-11 w-5 rounded-l-full bg-[#111119]/90 border-y border-l border-white/20 flex items-center justify-center shadow-lg transition-opacity duration-700 hover:opacity-100 ${
            faded ? 'opacity-[0.14]' : 'opacity-45'
          }`}
        >
          <span className="w-1 h-4 rounded-full bg-sky-400/80" />
        </button>
      ) : (
        <div
          ref={orbWrapRef}
          onPointerEnter={poke}
          onPointerDown={(e) => {
            poke();
            if ((e.target as HTMLElement).closest('[data-orb-close]')) return;
            const rect = orbWrapRef.current?.getBoundingClientRect();
            if (!rect) return;
            dragStateRef.current = {
              pointerId: e.pointerId,
              startX: e.clientX,
              startY: e.clientY,
              origX: rect.left,
              origY: rect.top,
              moved: false,
            };
            suppressOrbClickRef.current = false;
            try {
              e.currentTarget.setPointerCapture(e.pointerId);
            } catch {
              // ignore
            }
          }}
          onPointerMove={(e) => {
            const ds = dragStateRef.current;
            if (!ds || ds.pointerId !== e.pointerId) return;
            const dx = e.clientX - ds.startX;
            const dy = e.clientY - ds.startY;
            if (!ds.moved && Math.hypot(dx, dy) < 8) return;
            ds.moved = true;
            setDraggingOrb(true);
            setOrbPos(clampOrbPos(ds.origX + dx, ds.origY + dy));
          }}
          onPointerUp={(e) => {
            const ds = dragStateRef.current;
            if (!ds || ds.pointerId !== e.pointerId) return;
            dragStateRef.current = null;
            if (ds.moved) {
              suppressOrbClickRef.current = true;
              setDraggingOrb(false);
              const dx = e.clientX - ds.startX;
              const dy = e.clientY - ds.startY;
              const finalPos = clampOrbPos(ds.origX + dx, ds.origY + dy);
              setOrbPos(finalPos);
              try {
                localStorage.setItem(ORB_POS_STORAGE_KEY, JSON.stringify(finalPos));
              } catch {
                // ignore storage errors
              }
              window.setTimeout(() => {
                suppressOrbClickRef.current = false;
              }, 80);
            }
          }}
          onPointerCancel={() => {
            dragStateRef.current = null;
            setDraggingOrb(false);
          }}
          style={orbPos ? { left: orbPos.x, top: orbPos.y } : undefined}
          className={`fixed z-[46] flex items-center gap-1.5 touch-none select-none ${
            orbPos ? '' : `right-3.5 ${orbBottom}`
          } ${draggingOrb ? 'cursor-grabbing scale-105' : 'cursor-grab transition-transform duration-150'}`}
        >
          <EclipseOrb
            status={status}
            open={open}
            faded={faded && !draggingOrb}
            onPointerEnter={poke}
            onClick={() => {
              if (suppressOrbClickRef.current) return;
              getVoicePlayer().unlock();
              if (liveState !== 'off') {
                stopLive();
              } else if (status === 'listening') {
                stopListening();
              } else if (status === 'speaking' || status === 'thinking') {
                stopEverything();
              } else {
                // Immediately launch real-time Gemini Live (Eclipse voice) conversation on tap
                startLive();
              }
              poke();
            }}
          />
          <button
            type="button"
            data-orb-close="true"
            onClick={() => {
              if (open || liveState !== 'off' || status !== 'idle') {
                closePanel();
              } else {
                setDismissed(true);
              }
            }}
            aria-label={open ? 'Close AI' : 'Hide AI'}
            title={open ? 'Close AI' : 'Hide AI'}
            className={`w-6 h-6 rounded-full bg-[#15151f]/95 border border-white/25 text-zinc-200 hover:bg-rose-500 hover:border-rose-400 hover:text-white flex items-center justify-center shadow-[0_4px_14px_rgba(0,0,0,0.65)] transition-all duration-700 active:scale-90 ${
              faded && !draggingOrb ? 'opacity-[0.14]' : 'opacity-90'
            }`}
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}
    </>
  );
};
