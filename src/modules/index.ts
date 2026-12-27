/**
 * The registry: every module that exists.
 *
 * The only file that imports all of them, and nothing imports it except
 * `server/` and `cli/`. Adding a module means adding one line here — and only
 * here; the routes, the CLI command, the picker's pool and the names
 * `MODULES_DISABLED` accepts all follow from the definition itself.
 *
 * Three of them, and only one has a page: the picker is the app, the notebook is
 * the content it draws from, and the marks are what a tap on the card writes.
 */

import type { ModuleDef } from "../core/modules.js";
import { pickModule } from "./pick/module.js";
import { notebookModule } from "./notebook/module.js";
import { marksModule } from "./marks/module.js";
import { listenModule } from "./listen/module.js";

export const ALL_MODULES: ModuleDef[] = [pickModule, notebookModule, marksModule, listenModule];
