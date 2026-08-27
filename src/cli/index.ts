/**
 * Chat Book CLI.
 *
 * Like the server, this knows nothing about what the app holds: the command
 * table and the usage text are both built from whichever modules are enabled.
 * Two commands are built in because they belong to the program rather than to
 * any one part of the notebook — `serve` and `push`.
 *
 * Run `chat-book` with no arguments for the list.
 */

import minimist from "minimist";
import { enabledModules, type CommandDef, type ModuleDef } from "../core/modules.js";
import { ALL_MODULES } from "../modules/index.js";
import { startServer } from "../server/index.js";
import { pushToBucket } from "./push.js";

/**
 * `--` is stripped before parsing.
 *
 * minimist's default is to sweep EVERYTHING after a bare `--` into `_`, and pnpm
 * forwards the separator verbatim — so without this filter
 * `pnpm pick -- --friend sam` parses no `friend` at all and the flag is silently
 * ignored. That is the documented invocation shape for every command here, so
 * the filter is load-bearing. `cli.test.ts` pins it.
 */
const args = minimist(
  process.argv.slice(2).filter((a) => a !== "--"),
  {
    string: ["friend", "pack", "depth"],
    boolean: ["json", "dry"],
    // Cloud Run injects PORT; honour it so the container binds where it's told.
    default: { port: Number(process.env.PORT) || 4321 },
  }
);

const command = String(args._[0] ?? "pick");

/** Commands that belong to the program, not to any module. */
const BUILT_INS: CommandDef[] = [
  {
    name: "serve",
    summary: "run the web app",
    async run({ args: a }) {
      await startServer({ port: Number(a.port) });
    },
  },
  {
    name: "push",
    summary: "upload the local notebook (data/) to the configured S3 bucket",
    async run({ args: a }) {
      await pushToBucket({ dryRun: Boolean(a.dry) });
    },
  },
];

/**
 * Builds the command table, refusing a duplicate name.
 *
 * Two modules both defining `pick` would otherwise resolve by registration
 * order — and the loser's command would simply never run, with nothing to
 * indicate why.
 */
function buildCommands(modules: ModuleDef[]): Map<string, CommandDef> {
  const table = new Map<string, CommandDef>();
  for (const cmd of [...modules.flatMap((m) => m.commands ?? []), ...BUILT_INS]) {
    if (table.has(cmd.name)) throw new Error(`Duplicate CLI command: ${cmd.name}`);
    table.set(cmd.name, cmd);
  }
  return table;
}

function usage(table: Map<string, CommandDef>): string {
  const width = Math.max(...[...table.keys()].map((n) => n.length));
  const lines = [...table.values()].map(
    (cmd) => `    ${cmd.name.padEnd(width)}  ${cmd.summary}`
  );
  return [
    "",
    "  chat-book — things to talk about, for when the room goes quiet",
    "",
    "  Usage: chat-book <command> [options]",
    "",
    ...lines,
    "",
    "  Common options:",
    "    --json     print the raw view instead of the formatted one",
    "    --port N   for `serve` (default 4321, or $PORT)",
    "",
  ].join("\n");
}

async function main(): Promise<void> {
  const table = buildCommands(enabledModules(ALL_MODULES));

  if (args.help || args.h || command === "help") {
    console.log(usage(table));
    return;
  }

  const cmd = table.get(command);
  if (!cmd) {
    console.error(`Unknown command: ${command}`);
    console.error(usage(table));
    process.exit(1);
  }

  await cmd.run({ args });
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
