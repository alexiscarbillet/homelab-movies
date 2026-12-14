import assert from "node:assert/strict";
import test from "node:test";
import { createFakeTmdb } from "./fake-tmdb.js";
import { NOW, startApp } from "./helpers.js";

const DAY = 86400000;
const later = (days) => new Date(Date.parse(NOW) + days * DAY);

async function sync(app) {
  app.server.sync.start();
  await app.server.sync.idle();
}

const value = (metrics, name) => Number(metrics.match(new RegExp(`^homelab_movies_${name} (.+)$`, "m"))[1]);

test("the first update fills the catalogue; the token goes in a header, not in the URL", async (t) => {
  const { server, fake } = await startApp(t);
  const metrics = server.metrics();
  assert.equal(value(metrics, "catalog_movies"), 9);
  assert.equal(value(metrics, 'available_movies{source="netflix"}'), 3);
  assert.equal(value(metrics, "details_pending"), 0);
  assert.equal(value(metrics, "sync_last_success_timestamp_seconds"), Date.parse(NOW) / 1000);
  assert.equal(value(metrics, "tmdb_configured"), 1);
  const netflix = fake.calls.find(({ url }) => url.searchParams.get("with_watch_providers")?.startsWith("8"));
  assert.equal(netflix.url.searchParams.get("with_watch_providers"), "8|1796");
  assert.equal(netflix.url.searchParams.get("watch_region"), "CA");
  for (const { url, options } of fake.calls) {
    assert.equal(url.href.includes("test-token"), false);
    assert.equal(options.headers.Authorization, "Bearer test-token");
  }
});

test("a source that fails keeps its list, and the update counts as failed", async (t) => {
  const app = await startApp(t);
  app.clock.now = later(2);
  app.fake.broken = (url) => url.searchParams.get("with_watch_providers") === "230" ? new Response("", { status: 500 }) : undefined;
  await sync(app);
  const metrics = app.server.metrics();
  assert.equal(value(metrics, 'available_movies{source="crave"}'), 2);
  assert.equal(value(metrics, "sync_failed"), 1);
  assert.equal(value(metrics, "sync_last_success_timestamp_seconds"), Date.parse(NOW) / 1000);
  app.fake.broken = () => undefined;
  await sync(app);
  assert.equal(value(app.server.metrics(), "sync_failed"), 0);
  assert.equal(value(app.server.metrics(), "sync_last_success_timestamp_seconds"), later(2) / 1000);
});

test("an empty list does not erase the previous one", async (t) => {
  const app = await startApp(t);
  app.fake.broken = (url) => url.pathname.endsWith("now_playing")
    ? new Response(JSON.stringify({ results: [], total_pages: 0 })) : undefined;
  await sync(app);
  assert.equal(value(app.server.metrics(), 'available_movies{source="theatres"}'), 1);
});

test("a refused token stops the update and shows in the metrics", async (t) => {
  const fake = createFakeTmdb();
  fake.broken = () => new Response("", { status: 401 });
  const { server, alice } = await startApp(t, { fake });
  assert.equal(fake.calls.length, 1);
  assert.equal(value(server.metrics(), "tmdb_token_rejected"), 1);
  assert.equal((await alice("/api/me")).body.catalog.error, "token");
  assert.equal((await alice("/api/search", { method: "POST", body: { query: "x" } })).status, 503);
});

test("without a token the app works and says so", async (t) => {
  const { server, alice, fake } = await startApp(t, { token: "" });
  assert.equal((await alice("/api/me")).body.catalog.configured, false);
  assert.equal((await alice("/api/movies")).status, 200);
  assert.equal((await alice("/api/sync", { method: "POST" })).status, 503);
  assert.equal(value(server.metrics(), "tmdb_configured"), 0);
  assert.equal(fake.calls.length, 0);
});

test("TMDB's 429 is respected", async (t) => {
  const fake = createFakeTmdb();
  let refused = 0;
  fake.broken = () => (refused += 1) <= 2 ? new Response("", { status: 429 }) : undefined;
  const { server } = await startApp(t, { fake });
  assert.equal(value(server.metrics(), "sync_failed"), 0);
});

test("old movies are forgotten unless seen, and details are loaded again after 5 months", async (t) => {
  const app = await startApp(t);
  await app.alice("/api/movies/1/watches/user1", { method: "PUT", body: { rating: 5 } });
  app.server.database.exec("INSERT INTO movies (id, title, original_title, updated_at) VALUES (900, 'Gone', 'Gone', '2026-01-01T00:00:00.000Z')");
  app.server.database.exec("INSERT INTO movies (id, title, original_title, updated_at) VALUES (901, 'Gone but seen', 'x', '2026-01-01T00:00:00.000Z')");
  await app.alice("/api/movies/901/watches/user1", { method: "PUT", body: {} });
  // A refused suggestion does not keep the movie, and does not stop the update.
  assert.equal((await app.alice("/api/movies/900/dismissal", { method: "PUT" })).status, 200);
  await sync(app);
  const ids = app.server.database.prepare("SELECT id FROM movies WHERE id >= 900").all().map(({ id }) => id);
  assert.deepEqual(ids, [901]);
  const detailCalls = () => app.fake.calls.filter(({ url }) => url.pathname === "/3/movie/1").length;
  assert.equal(detailCalls(), 1);
  app.clock.now = later(151);
  await sync(app);
  assert.equal(detailCalls(), 2);
});
