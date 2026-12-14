import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createPosters } from "../src/posters.js";

const DAY = 86400000;

test("the poster cache survives a restart, without old or broken files", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "posters-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const downloads = [];
  const tmdb = { poster: async (name) => { downloads.push(name); return Buffer.from("new"); } };
  const time = { now: Date.now() };
  const open = (options) => createPosters({ directory, tmdb, now: () => time.now, ...options });

  await open().get("goodposter.jpg");
  await writeFile(join(directory, "emptyposter.jpg"), "");
  await writeFile(join(directory, "halfposter.jpg.tmp"), "ha");
  await writeFile(join(directory, "oldposter.jpg"), "old");
  await utimes(join(directory, "oldposter.jpg"), new Date(time.now - 151 * DAY), new Date(time.now - 151 * DAY));
  await writeFile(join(directory, "notes.txt"), "not ours");

  const again = open();
  assert.deepEqual((await readdir(directory)).sort(), ["goodposter.jpg", "notes.txt"]);
  assert.equal(again.bytes, 3);
  assert.equal(String(await again.get("goodposter.jpg")), "new");
  assert.deepEqual(downloads, ["goodposter.jpg"]);
  assert.equal(String(await again.get("emptyposter.jpg")), "new");
  assert.equal(downloads.length, 2);

  // Full: the oldest file makes room.
  const small = open({ maxBytes: 6 });
  await small.get("thirdposter.jpg");
  assert.equal(small.bytes, 6);
  assert.equal((await readdir(directory)).filter((name) => name.endsWith(".jpg")).length, 2);
});
