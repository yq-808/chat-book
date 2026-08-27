/**
 * What a module is.
 *
 * A module owns one part of the notebook: the shared packs, the people, the
 * picker, the marks. It declares what it contributes — pages, JSON routes, CLI
 * commands, a nav entry — and nothing else in the repo knows it exists.
 * `server/` and `cli/` build their tables by walking the enabled ones, so adding
 * a feature is one directory rather than an edit in four unrelated files, and
 * removing one is an env var.
 *
 * The dependency runs one way only: a module imports this file; this file
 * imports no module.
 *
 * Deliberately NO `cron` hook, unlike the sibling project this is modelled on.
 * Nothing here has scheduled work to do — the packs are uploaded ahead of time
 * and the marks are written by a tap — and a lifecycle hook with no
 * implementor is a thing future readers have to check the emptiness of.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import type { ParsedArgs } from "minimist";
import type { NavEntry, TopicCard } from "../types.js";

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

/** Re-exported: a nav entry is part of the module contract, but it is also a
 *  shape the browser renders, so it is declared where the client can import it. */
export type { NavEntry };

export interface CommandContext {
  args: ParsedArgs;
}

export interface CommandDef {
  name: string;
  /** One line, printed in the usage. */
  summary: string;
  run(ctx: CommandContext): Promise<void>;
}

/** What a topic request is asked for, and what it is narrowed to. */
export interface TopicScope {
  /** Draw only what suits this person. Absent = draw from the shared shelf. */
  friend?: string;
  /** Draw only from this pack. */
  pack?: string;
  /**
   * Everything the module holds, whoever it suits.
   *
   * For BROWSING rather than drawing — the saved page has to resolve a starred
   * ref back to its topic, and a star on a personal topic would otherwise be
   * unresolvable, since personal topics are deliberately invisible to an
   * unscoped draw. A module that has nothing person-specific can ignore it.
   */
  all?: boolean;
}

/**
 * One module's contribution to the pool the picker draws from.
 *
 * `scopePacks` is the one piece of cross-module knowledge that has to travel,
 * and it travels as DATA rather than as an import. When a friend is scoped, only
 * the friends module can say which shared packs suit that person — and only the
 * notebook module can say what is in them. Neither may import the other, so the
 * friends module answers with its own cards plus the pack ids it endorses, the
 * notebook module answers with every pack card it has, and the picker intersects
 * the two. Switch the friends module off and no scope is ever supplied, so the
 * picker draws from everything — which is the correct behaviour for a
 * deployment with no friend list, arrived at by construction rather than by a
 * special case.
 */
export interface TopicPool {
  cards: TopicCard[];
  /**
   * Pack ids that suit the requested scope. Undefined means "I have no opinion";
   * an empty array means "this scope endorses no packs", which is a real answer
   * and a different one.
   */
  scopePacks?: string[];
  /** What to call the scope on screen ("Sam"), from whichever module owns it. */
  scopeLabel?: string;
  /**
   * Subjects the scope wants kept off.
   *
   * Carried on the pool rather than fetched by the picker because the picker
   * must not know what a friend is. It belongs on the picker's screen more than
   * anywhere else in the app: that is the page open in your hand mid-conversation,
   * and a list of what not to raise is worth nothing on a page you would have to
   * navigate to.
   */
  avoid?: string[];
}

export interface ModuleDef {
  id: string;
  /** Human name, for the usage header and /api/modules. */
  title: string;
  pages?: PageDef[];
  routes?: RouteDef[];
  commands?: CommandDef[];
  nav?: NavEntry[];
  /**
   * The topics this module can offer, for the picker to draw from.
   *
   * Returning them rather than being read by `pick` is what makes the toggle
   * safe: a disabled module contributes nothing at all, and the picker never
   * learns there was something it did not see.
   */
  topics?(scope: TopicScope): Promise<TopicPool>;
}

/**
 * Which modules are switched on.
 *
 *   MODULES_ENABLED=pick,notebook   allowlist — everything else off
 *   MODULES_DISABLED=friends        denylist  — everything else on
 *   neither                         all on
 *
 * An unknown name THROWS rather than being ignored: `MODULES_DISABLED=freinds`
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
