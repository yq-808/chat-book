/**
 * The registry: every module that exists, in nav order.
 *
 * The only file that imports all of them, and nothing imports it except
 * `server/` and `cli/`. Adding a module means adding one line here — and only
 * here; the routes, the CLI command, the nav entry, the picker's pool and the
 * names `MODULES_DISABLED` accepts all follow from the definition itself.
 *
 * Nav order is the order of the bottom bar, and it is deliberate: Pick first
 * because that is what the app is for, Saved last because it is the one you go
 * looking for rather than land on.
 */

import type { ModuleDef } from "../core/modules.js";
import { pickModule } from "./pick/module.js";
import { notebookModule } from "./notebook/module.js";
import { friendsModule } from "./friends/module.js";
import { marksModule } from "./marks/module.js";

export const ALL_MODULES: ModuleDef[] = [
  pickModule,
  notebookModule,
  friendsModule,
  marksModule,
];
