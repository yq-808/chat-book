// The page payloads the client renders.
//
// Every shape here is reused verbatim from the server via `import type` — erased
// at build, so there is no runtime coupling, and the client can never drift from
// the shapes the server actually sends. Nothing in this file may redeclare a
// server type: a comment asking that two copies be kept in step cannot fail a
// build. If a payload is not importable, move its declaration into the server's
// types rather than mirroring it here.
//
// Grouped the way the server is: the shared vocabulary, then one group per
// module. That the client names each module directly is the point — a dead
// import here is a page that no longer exists.

export type {
  Topic,
  TopicCard,
  Depth,
  PackSummary,
  FriendSummary,
  NavEntry,
  ModulesPayload,
} from "../../../src/types";

export type { ShelfView, PackView } from "../../../src/modules/notebook/types";
export type { PeopleView, FriendView } from "../../../src/modules/friends/types";
export type { PickView } from "../../../src/modules/pick/types";
export type { Tone } from "../../../src/modules/pick/pick";
export type { SavedView } from "../../../src/modules/marks/types";
