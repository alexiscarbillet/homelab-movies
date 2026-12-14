// Posters from TMDB, kept on disk so that browsers only talk to this app. The folder is a cache
// (its own volume in the cluster, not in the backups): the oldest files go when it is full, and none
// is kept for more than 5 months, since TMDB allows 6.

import { mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { POSTER_FILE, TmdbError } from "./tmdb.js";

const MAX_DOWNLOADS = 8;
const DAY = 86400000;
const MAX_AGE = 150 * DAY;

export function createPosters({ directory, tmdb, maxBytes = 400 * 1024 * 1024, now = Date.now }) {
  mkdirSync(directory, { recursive: true });
  const files = new Map(); // name -> { size, at }, oldest first
  let bytes = 0;
  const found = readdirSync(directory).filter((name) => POSTER_FILE.test(name.replace(/\.tmp$/, ""))).map((name) => {
    const { size, mtimeMs } = statSync(join(directory, name));
    return { name, size, at: mtimeMs };
  });
  for (const { name, size, at } of found.sort((a, b) => a.at - b.at)) {
    // Left by a power cut: an unfinished download, or a file whose content was never saved.
    if (size === 0 || name.endsWith(".tmp")) {
      rmSync(join(directory, name), { force: true });
      continue;
    }
    files.set(name, { size, at });
    bytes += size;
  }
  const removeOld = () => {
    for (const [name, { at }] of files) {
      if (now() - at <= MAX_AGE) break;
      forget(name);
    }
  };
  removeOld();
  setInterval(removeOld, DAY).unref();
  const pending = new Map();
  const waiting = [];
  let active = 0;

  function forget(name) {
    bytes -= files.get(name)?.size ?? 0;
    files.delete(name);
    rmSync(join(directory, name), { force: true });
  }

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
    files.set(name, { size: body.length, at: now() });
    bytes += body.length;
    for (const old of files.keys()) {
      if (bytes <= maxBytes) break;
      forget(old);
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
          forget(name);
        }
      }
      if (!pending.has(name)) {
        pending.set(name, download(name).finally(() => pending.delete(name)));
      }
      return pending.get(name);
    }
  };
}
