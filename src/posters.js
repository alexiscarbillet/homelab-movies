// Posters from TMDB, kept on disk so that browsers only talk to this app. The folder is a cache
// (an emptyDir in the cluster, not in the backups); the oldest files go when it is full.

import { mkdirSync, readdirSync, statSync } from "node:fs";
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { POSTER_FILE, TmdbError } from "./tmdb.js";

const MAX_DOWNLOADS = 8;

export function createPosters({ directory, tmdb, maxBytes = 400 * 1024 * 1024 }) {
  mkdirSync(directory, { recursive: true });
  const files = new Map(); // name -> size, oldest first
  let bytes = 0;
  const found = readdirSync(directory).filter((name) => POSTER_FILE.test(name)).map((name) => {
    const { size, mtimeMs } = statSync(join(directory, name));
    return { name, size, mtimeMs };
  });
  for (const { name, size } of found.sort((a, b) => a.mtimeMs - b.mtimeMs)) {
    files.set(name, size);
    bytes += size;
  }
  const pending = new Map();
  const waiting = [];
  let active = 0;

  async function limited(work) {
    while (active >= MAX_DOWNLOADS) await new Promise((resolve) => waiting.push(resolve));
    active += 1;
    try {
      return await work();
    } finally {
      active -= 1;
      waiting.shift()?.();
    }
  }

  async function store(name, body) {
    await writeFile(join(directory, `${name}.tmp`), body);
    await rename(join(directory, `${name}.tmp`), join(directory, name));
    files.set(name, body.length);
    bytes += body.length;
    for (const [old, size] of files) {
      if (bytes <= maxBytes) break;
      files.delete(old);
      bytes -= size;
      await unlink(join(directory, old)).catch(() => {});
    }
  }

  async function download(name) {
    const body = await limited(() => tmdb.poster(name));
    await store(name, body).catch((error) => {
      // A full or read-only cache must not hide the poster.
      console.error(JSON.stringify({ level: "error", event: "poster_cache_failed", message: error.message }));
    });
    return body;
  }

  return {
    get bytes() {
      return bytes;
    },
    has: (name) => files.has(name),
    async get(name) {
      if (!POSTER_FILE.test(name)) throw new TmdbError("not_found", "Not a poster name.");
      if (files.has(name)) {
        try {
          return await readFile(join(directory, name));
        } catch {
          bytes -= files.get(name) ?? 0;
          files.delete(name);
        }
      }
      if (!pending.has(name)) {
        pending.set(name, download(name).finally(() => pending.delete(name)));
      }
      return pending.get(name);
    }
  };
}
