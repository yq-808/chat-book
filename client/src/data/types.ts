// Strict Data Layer shared types (zero React imports).

import type {
  Depth,
  FeedbackKind,
  FeedbackSyncEvent,
  ListenSuggestResponse,
  MarkActionKind,
  Marks,
  PickView,
  Tone,
  TopicCard,
  UserPersonaPromptHint,
} from "../lib/types";

export type { FeedbackKind, FeedbackSyncEvent, MarkActionKind, UserPersonaPromptHint };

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
  preferredDepths: Depth[];
  preferredThemes: string[];
  avoidedThemes: string[];
  styleTags: string[];
  summary: string | null;
  promptHint: UserPersonaPromptHint | undefined;
  updatedAt: string;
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
  feedback: Record<string, FeedbackRecord>;
  feedbackHistory: FeedbackRecord[];
  likedCooldowns: Record<string, LikedCooldownEntry>;
  persona: UserStylePersona;
  pendingSync: PendingFeedbackOp[];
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
  inManualReadGrace?: boolean;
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
}

export interface SyncMarksResponse {
  ok: boolean;
  applied: number;
  marks: Marks;
}
