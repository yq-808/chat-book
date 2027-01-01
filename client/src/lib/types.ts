// The page payloads the client renders.
//
// Every shape here is reused verbatim from the server via `import type` — erased
// at build, so there is no runtime coupling, and the client can never drift from
// the shapes the server actually sends.

export type { Topic, TopicCard, TopicRef, Depth, Pack, PackSummary } from "../../../src/types";
export type {
  FeedbackEntry,
  FeedbackKind,
  FeedbackInput,
  FeedbackSyncEvent,
  MarkActionKind,
  Marks,
  SyncEventKind,
} from "../../../src/core/marks";
export type { CatalogResponse, PickView } from "../../../src/modules/pick/types";
export type { Tone } from "../../../src/modules/pick/pick";
export type {
  ListenStatus,
  ListenSuggestRequest,
  ListenSuggestResponse,
  ListenTone,
  UserPersonaPromptHint,
} from "../../../src/modules/listen/types";
