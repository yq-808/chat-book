// Strict Data Layer shared types (zero React imports).

import type {
  Depth,
  FeedbackKind,
  FeedbackSyncEvent,
  ListenSuggestResponse,
  MarkActionKind,
  Marks,
  PickView,
  SyncEventKind,
  Tone,
  TopicCard,
  UserPersonaPromptHint,
} from "../lib/types";

export type {
  FeedbackKind,
  FeedbackSyncEvent,
  MarkActionKind,
  SyncEventKind,
  UserPersonaPromptHint,
};

export type ConnectivityState =
  | "online"
  | "degraded"
  | "probing"
  | "auth_paused";

export interface DeckState {
  cards: PickView[];
  at: number;
  furthestAt: number;
}

export interface FeedbackRecord {
  ref: string;
  kind: FeedbackKind;
  at: string;
  signature: string;
  opener?: string;
  sourceId?: string;
  sourceTitle?: string;
  depth?: Depth;
  tags?: string[];
}

export interface LikedCooldownEntry {
  ref: string;
  likedAt: number;
  drawCountAtLike: number;
  opener?: string;
}

export interface PendingFeedbackOp extends FeedbackSyncEvent {
  enqueuedAt: number;
}

export interface UserStylePersona {
  totalLikes: number;
  totalDislikes: number;
  depthScores: Record<Depth, number>;
  /** Continuous decaying per-theme taste scores (optional for backwards compat). */
  themeScores?: Record<string, number>;
  /** Continuous decaying per-style-cue taste scores (optional for backwards compat). */
  styleScores?: Record<string, number>;
  preferredDepths: Depth[];
  preferredThemes: string[];
  avoidedThemes: string[];
  styleTags: string[];
  summary: string | null;
  promptHint: UserPersonaPromptHint | undefined;
  updatedAt: string;
}

export interface AmbientCue {
  heard: string;
  at: string;
}

export interface AiPromptContext {
  recentOpeners: string[];
  dislikedOpeners: string[];
  cooldownOpeners: string[];
  userPersona?: UserPersonaPromptHint;
}

export interface DataSnapshot {
  deck: DeckState;
  peekCard: TopicCard | null;
  tone: Tone | null;
  online: boolean;
  connectivity: ConnectivityState;
  hydrated: boolean;
  waiting: boolean;
  error: string | null;
  persona: UserStylePersona;
  pendingSyncCount: number;
  catalogSize: number;
}

export interface SubmitFeedbackOptions {
  idempotent?: boolean;
}

export interface SubmitFeedbackResult {
  nextKind: FeedbackKind | null;
  shouldAdvance: boolean;
}

export interface PersistedStateV2 {
  version: 2;
  catalog: TopicCard[];
  aiBank: TopicCard[];
  /** Arrival timestamps (`aiRef -> ISO timestamp`) for smooth ambient recency decay. */
  aiMeta: Record<string, string>;
  /** Rolling recent ambient room cues (`heard` + timestamp) for gentle lateral-divergence damping. */
  ambientCues: AmbientCue[];
  feedback: Record<string, FeedbackRecord>;
  feedbackHistory: FeedbackRecord[];
  likedCooldowns: Record<string, LikedCooldownEntry>;
  persona: UserStylePersona;
  pendingSync: PendingFeedbackOp[];
  /** Per-user shown history (`ref -> ISO timestamp last shown`). */
  shown: Record<string, string>;
  /** Per-user shown opener signatures (`normalizedOpener -> ISO timestamp`). */
  shownOpeners: Record<string, string>;
  /** Queued `"shown"` events awaiting background per-user server sync. */
  pendingShown: PendingFeedbackOp[];
  /** Opaque per-user key from server (`GET /api/catalog`) to isolate shared browsers. */
  userKey?: string;
  drawCounter: number;
  lastTone: Tone | null;
  updatedAt: string;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface IngestAmbientOptions {
  isDragging?: boolean;
  maxHistory?: number;
}

export interface FlushPendingSyncOptions {
  keepalive?: boolean;
}

export interface ChatBookStore {
  getSnapshot(): DataSnapshot;
  subscribe(listener: () => void): () => void;
  init(): Promise<void>;
  destroy(): void;
  goForward(): Promise<void>;
  goBack(): void;
  drawNext(toneOverride?: Tone | null): Promise<void>;
  setTone(nextTone: Tone | null): Promise<void>;
  submitFeedback(
    card: TopicCard,
    kind: FeedbackKind,
    opts?: SubmitFeedbackOptions
  ): SubmitFeedbackResult;
  setFeedback(card: TopicCard, kind: FeedbackKind): SubmitFeedbackResult;
  resetPersona(): void;
  ingestAmbientSuggestions(
    result: ListenSuggestResponse,
    opts?: IngestAmbientOptions
  ): { addedCount: number; advanced: boolean };
  getAiContext(): AiPromptContext;
  flushPendingSync(opts?: FlushPendingSyncOptions): Promise<void>;
  setOnline(online: boolean): void;
  reportNetworkDegraded(retryAfterMs?: number): void;
  reportAuthPaused(): void;
  probeReconnect(): Promise<void>;
  setInteractionLocked(locked: boolean): void;
  setDocumentVisible(visible: boolean): void;
  recordAmbientSpeech(): void;
  advanceWithDwell(): Promise<void>;
}

export interface SyncMarksResponse {
  ok: boolean;
  applied: number;
  marks: Marks;
  shown?: Record<string, string>;
  userKey?: string;
}
