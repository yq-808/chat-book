// The page payloads the client renders.
//
// Every shape here is reused verbatim from the server via `import type` — erased
// at build, so there is no runtime coupling, and the client can never drift from
// the shapes the server actually sends. Nothing in this file may redeclare a
// server type: a comment asking that two copies be kept in step cannot fail a
// build. If a payload is not importable, move its declaration into the server's
// types rather than mirroring it here.

export type { Topic, TopicCard, Depth } from "../../../src/types";
export type { PickView } from "../../../src/modules/pick/types";
export type { Tone } from "../../../src/modules/pick/pick";
export type {
  ListenStatus,
  ListenSuggestResponse,
  ListenTone,
} from "../../../src/modules/listen/types";
