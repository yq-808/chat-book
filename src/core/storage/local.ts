/**
 * Filesystem-backed object store.
 *
 * Keys map to files under a root directory, with `/` in a key becoming a real
 * subdirectory. This is the default when no bucket is configured, so running
 * locally needs no credentials and no AWS account: the notebook is `data/`.
 */

import { mkdir, readFile, readdir, unlink, writeFile } from "node:fs/promises";
import { dirname, join, posix, relative, sep } from "node:path";
import type { ObjectStore } from "./types.js";

export class LocalObjectStore implements ObjectStore {
  constructor(private readonly root: string) {}

  private pathFor(key: string): string {
    // Keys are always posix-style; translate to the host separator.
    return join(this.root, ...key.split("/"));
  }

  async put(key: string, body: string): Promise<void> {
    const file = this.pathFor(key);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, body, "utf8");
  }

  /** `wx` is O_CREAT|O_EXCL: the kernel decides the winner, so two processes
   *  racing on one machine cannot both come back having created the file. */
  async putIfAbsent(key: string, body: string): Promise<boolean> {
    const file = this.pathFor(key);
    await mkdir(dirname(file), { recursive: true });
    try {
      await writeFile(file, body, { encoding: "utf8", flag: "wx" });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
  }

  async remove(key: string): Promise<void> {
    try {
      await unlink(this.pathFor(key));
    } catch (error) {
      // Already gone is the outcome the caller wanted.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
  }

  async get(key: string): Promise<string | null> {
    try {
      return await readFile(this.pathFor(key), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  async list(prefix: string): Promise<string[]> {
    // Walk from the directory the prefix points into, so we never scan the whole
    // tree. A prefix like "packs/" maps to that subdirectory.
    const base = this.pathFor(prefix);
    const dir = prefix.endsWith("/") ? base : dirname(base);

    let entries: string[];
    try {
      entries = await this.walk(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }

    return entries
      // Back to posix keys relative to root, so callers see the same key space
      // they wrote with regardless of host separator.
      .map((abs) => relative(this.root, abs).split(sep).join(posix.sep))
      .filter((key) => key.startsWith(prefix))
      .sort();
  }

  private async walk(dir: string): Promise<string[]> {
    const dirents = await readdir(dir, { withFileTypes: true });
    const out: string[] = [];
    for (const dirent of dirents) {
      const full = join(dir, dirent.name);
      if (dirent.isDirectory()) out.push(...(await this.walk(full)));
      else out.push(full);
    }
    return out;
  }
}
