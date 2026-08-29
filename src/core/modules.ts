/**
 * What a module is.
 *
 * A module owns one part of the app: the content, the picker, the marks. It
 * declares what it contributes — pages, JSON routes, CLI commands — and nothing
 * else in the repo knows it exists. `server/` and `cli/` build their tables by
 * walking the enabled ones, so adding a feature is one directory rather than an
 * edit in four unrelated files, and removing one is an env var.
 *
 * The dependency runs one way only: a module imports this file; this file
 * imports no module.
 *
 * Deliberately NO `cron` hook, unlike the sibling project this is modelled on.
 * Nothing here has scheduled work to do — the packs are uploaded ahead of time
 * and the marks are written by a tap — and a lifecycle hook with no
 * implementor is a thing future readers have to check the emptiness of.
 *
 * There is no `nav` hook either, and that is newer. The app is one screen; a
 * contract that lets a module contribute a destination is a contract that
 * invites a second one.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import type { ParsedArgs } from "minimist";
import type { TopicCard } from "../types.js";

export interface ServerOptions {
  port: number;
}

export interface RouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  /** The parsed request URL — `url.searchParams` is the query string. */
  url: URL;
  options: ServerOptions;
  /** The enabled modules, for a route that legitimately needs to see its
   *  siblings. Passed rather than imported, so no module depends on the registry
   *  that lists it. */
  modules: ModuleDef[];
}

export interface RouteDef {
  method: "GET" | "POST";
  /** Exact pathnames this route answers. Several when a path has an alias. */
  paths: string[];
  handle(ctx: RouteContext): Promise<void>;
}

/** A built page: one or more URLs serving one file out of `web/dist`. */
export interface PageDef {
  paths: string[];
  file: string;
}

export interface CommandContext {
  args: ParsedArgs;
}

export interface CommandDef {
  name: string;
  /** One line, printed in the usage. */
  summary: string;
  run(ctx: CommandContext): Promise<void>;
}

/** What a topic request is narrowed to. Empty is the whole shelf, which is what
 *  the phone always asks for. */
export interface TopicScope {
  /** Draw only from this pack. `--pack` on the CLI; the page never sends it. */
  pack?: string;
}

/**
 * One module's contribution to the pool the picker draws from.
 *
 * Returned as data rather than read out of a module by the picker, which is what
 * makes the toggle safe: a disabled module contributes nothing at all, and the
 * picker never learns there was something it did not see.
 */
export interface TopicPool {
  cards: TopicCard[];
}

export interface ModuleDef {
  id: string;
  /** Human name, for the usage header. */
  title: string;
  pages?: PageDef[];
  routes?: RouteDef[];
  commands?: CommandDef[];
  /** The topics this module can offer, for the picker to draw from. */
  topics?(scope: TopicScope): Promise<TopicPool>;
}

/**
 * Which modules are switched on.
 *
 *   MODULES_ENABLED=pick,notebook   allowlist — everything else off
 *   MODULES_DISABLED=marks          denylist  — everything else on
 *   neither                         all on
 *
 * An unknown name THROWS rather than being ignored: `MODULES_DISABLED=makrs`
 * silently leaving the module running is the whole failure mode worth guarding
 * against. Setting both is refused too — there is an obvious reading (allow,
 * then deny) and an equally obvious opposite one, and quietly picking either
 * means someone eventually ships the wrong set.
 */
export function enabledModules(
  all: ModuleDef[],
  env: NodeJS.ProcessEnv = process.env
): ModuleDef[] {
  const known = new Set<string>();
  for (const module of all) {
    // Two modules answering to one id makes the toggle ambiguous — naming it
    // would switch off both, and only one of them on purpose.
    if (known.has(module.id)) throw new Error(`Duplicate module id: ${module.id}`);
    known.add(module.id);
  }

  const allow = parseList("MODULES_ENABLED", env.MODULES_ENABLED, known);
  const deny = parseList("MODULES_DISABLED", env.MODULES_DISABLED, known);

  if (allow && deny) {
    throw new Error(
      "Set MODULES_ENABLED or MODULES_DISABLED, not both — the two orders of " +
        "applying them give different module sets."
    );
  }

  if (allow) return all.filter((m) => allow.has(m.id));
  if (deny) return all.filter((m) => !deny.has(m.id));
  return all;
}

/** Parses a comma-separated id list, rejecting anything `known` does not name. */
function parseList(
  name: string,
  raw: string | undefined,
  known: Set<string>
): Set<string> | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;

  const names = trimmed.split(",").map((s) => s.trim()).filter(Boolean);
  const unknown = names.filter((n) => !known.has(n));
  if (unknown.length > 0) {
    throw new Error(
      `${name} names unknown module(s): ${unknown.join(", ")}. ` +
        `Known modules: ${[...known].join(", ")}`
    );
  }
  return new Set(names);
}
