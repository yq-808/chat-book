#!/usr/bin/env node
/**
 * The package entry point.
 *
 * Deliberately three lines: the CLI itself lives in `cli/`, but the *path* it is
 * reached by has to stay put. `Dockerfile` runs `node dist/index.js serve`, every
 * `package.json` script names `src/index.ts`, and `cli/cli.test.ts` spawns this
 * file the way a user does.
 *
 * Importing runs it: `cli/index.ts` reads `process.argv` at module load.
 */
import "./cli/index.js";
