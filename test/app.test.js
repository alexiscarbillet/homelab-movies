import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createDatabase, listPeople } from "../src/database.js";
import { recommend } from "../src/recommend.js";
import { as, personal, startApp, titles } from "./helpers.js";

const watch = (call, id, person, body = {}) => call(`/api/movies/${id}/watches/${person}`, { method: "PUT", body });

test("discover: theatres, new, classics, services, categories and search", async (t) => {
  const { alice } = await startApp(t);
  const list = async (query) => titles(await alice(`/api/movies?${query}`));
  assert.equal((await alice("/api/movies")).body.total, 9);
  assert.deepEqual(await list("list=theatres"), ["Brand New Comedy"]);
  assert.deepEqual(await list("list=new"), ["Brand New Comedy"]);
  assert.deepEqual(await list("list=classics"), ["Alien", "Blade Runner"]);
  assert.deepEqual(await list("source=netflix&sort=title"), ["Blade Runner", "Obscure Thing", "You've Got Mail"]);
  assert.deepEqual(await list("genre=10749&sort=oldest"), ["Sleepless in Seattle", "You've Got Mail"]);
  assert.deepEqual(await list("q=ridley&sort=newest"), ["Prometheus", "Blade Runner", "Alien"]);
  assert.deepEqual(await list("q=%25"), []);
  // A few excellent votes do not beat thousands of good ones.
  assert.equal((await list("sort=rating"))[0], "Interstellar");
  for (const bad of ["list=x", "genre=x", "source=x", "seen=by:eve", "sort=x", "page=0", `q=${"a".repeat(101)}`]) {
    assert.equal((await alice(`/api/movies?${bad}`)).status, 400, bad);
  }
});

test("one movie has its details, also before the background update reached it", async (t) => {
  const { alice, server } = await startApp(t);
  server.database.exec("UPDATE movies SET details_at = NULL, runtime = NULL WHERE id = 1; DELETE FROM movie_features WHERE movie_id = 1");
  const { movie } = (await alice("/api/movies/1")).body;
  assert.deepEqual(movie.directors, ["Ridley Scott"]);
  assert.deepEqual(movie.genres, ["Horror", "Science Fiction"]);
  assert.deepEqual(movie.sources, ["disney"]);
  assert.equal(movie.runtime, 120);
  assert.equal((await alice("/api/movies/12345")).status, 404);
});

test("seen by one or both, with the filters", async (t) => {
  const { alice, bob } = await startApp(t);
  assert.equal((await watch(alice, 1, "user1", { watchedOn: "2026-12-01", rating: 5, comment: " Great " })).status, 200);
  assert.equal((await watch(alice, 1, "user2", { watchedOn: "2026-12-01" })).status, 200);
  assert.equal((await watch(bob, 2, "user2", { rating: 2 })).status, 200);
  const { movie } = (await bob("/api/movies/1")).body;
  assert.deepEqual(movie.watches, [
    { person: "user1", watchedOn: "2026-12-01", rating: 5, comment: "Great", addedBy: "user1", tone: "positive" },
    { person: "user2", watchedOn: "2026-12-01", rating: null, comment: "", addedBy: "user1", tone: null }
  ]);
  const seen = async (value) => titles(await alice(`/api/movies?sort=title&seen=${value}`));
  assert.deepEqual(await seen("everyone"), ["Alien"]);
  assert.deepEqual(await seen("someone"), ["Alien", "Blade Runner"]);
  assert.deepEqual(await seen("by:user1"), ["Alien"]);
  assert.equal((await seen("not:user1")).includes("Blade Runner"), true);
  assert.equal((await seen("nobody")).length, 7);
});

test("each person changes only their own list and what they added for both", async (t) => {
  const { alice, bob, base } = await startApp(t);
  const remove = async (call, person) => (await call(`/api/movies/1/watches/${person}`, { method: "DELETE" })).status;
  // alice cannot rate for bob, nor say he saw it alone.
  assert.equal((await watch(alice, 1, "user2", { rating: 1 })).status, 403);
  assert.equal((await watch(alice, 1, "user2")).status, 403);

  // Seen together: alice adds both and rates hers; she can undo the mark she added for bob.
  await watch(alice, 1, "user1", { rating: 5 });
  assert.equal((await watch(alice, 1, "user2", { rating: 1 })).status, 403);
  assert.equal((await watch(alice, 1, "user2")).status, 200);
  assert.equal(await remove(alice, "user2"), 200);

  // Once bob saved something himself, it is his.
  await watch(alice, 1, "user2");
  await watch(bob, 1, "user2", { rating: 4, comment: "Nice", watchedOn: "2026-01-02" });
  const kept = (await watch(alice, 1, "user2", { watchedOn: "2026-12-12" })).body.movie.watches[1];
  assert.deepEqual([kept.rating, kept.watchedOn], [4, "2026-01-02"]);
  assert.equal(await remove(alice, "user2"), 403);
  assert.equal(await remove(bob, "user1"), 403);
  assert.equal(await remove(bob, "user2"), 200);

  // Somebody else only looks.
  const carol = as(base, personal("admin", "carol"));
  assert.equal((await carol("/api/me")).body.user.person, null);
  assert.equal((await carol("/api/movies/1")).body.movie.watches.length, 1);
  assert.equal((await carol("/api/recommendations")).body.basedOn, 1);
  assert.equal((await watch(carol, 1, "user1", { rating: 1 })).status, 403);
  assert.equal(await remove(carol, "user1"), 403);
});

test("each person changes their own name", async (t) => {
  const { alice, bob } = await startApp(t, { synced: false });
  const rename = (call, person, name) => call(`/api/people/${person}`, { method: "PUT", body: { name } });
  assert.deepEqual((await alice("/api/me")).body.people, [{ id: "user1", name: "User 1" }, { id: "user2", name: "User 2" }]);
  assert.equal((await rename(alice, "user2", "Eve")).status, 403);
  assert.deepEqual((await rename(bob, "user2", "  Sam   Lee ")).body.people[1], { id: "user2", name: "Sam Lee" });
  for (const name of ["", " ", "x".repeat(41), "<b>", 7]) assert.equal((await rename(bob, "user2", name)).status, 400);
});

test("a database with certificate names becomes user1 and user2, keeping what was seen", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "movies-old-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const dbPath = join(directory, "movies.sqlite");
  const old = createDatabase(dbPath);
  old.exec(`
    DROP TABLE watches; DROP TABLE people;
    CREATE TABLE people (username TEXT PRIMARY KEY, created_at TEXT NOT NULL) STRICT;
    CREATE TABLE watches (movie_id INTEGER NOT NULL REFERENCES movies(id), username TEXT NOT NULL REFERENCES people(username),
      watched_on TEXT, rating INTEGER CHECK (rating BETWEEN 1 AND 5), comment TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (movie_id, username)) STRICT;
    CREATE INDEX watches_username_idx ON watches(username);
    INSERT INTO movies (id, title, original_title, updated_at) VALUES (1, 'Alien', 'Alien', '2026-12-13');
    INSERT INTO people VALUES ('alice', '2026-12-13'), ('bob', '2026-12-13');
    INSERT INTO watches VALUES (1, 'bob', '2026-12-01', 4, 'Nice', '2026-12-13', '2026-12-13');
  `);
  old.close();
  assert.throws(() => createDatabase(dbPath, ["alice"]), /PEOPLE/);
  for (let start = 0; start < 2; start += 1) {
    const database = createDatabase(dbPath, ["alice", "bob"]);
    assert.deepEqual({ ...database.prepare("SELECT person, watched_on, rating, comment, added_by FROM watches").get() },
      { person: "user2", watched_on: "2026-12-01", rating: 4, comment: "Nice", added_by: "user2" });
    assert.deepEqual(listPeople(database).map(({ name }) => name), ["User 1", "User 2"]);
    database.close();
  }
});

test("bad input is refused", async (t) => {
  const { alice } = await startApp(t);
  for (const body of [{ rating: 0 }, { rating: 6 }, { rating: 2.5 }, { rating: "4" }, { watchedOn: "2026-02-30" },
    { watchedOn: "2027-01-01" }, { watchedOn: 5 }, { comment: "x".repeat(2001) }, { comment: 1 }]) {
    assert.equal((await watch(alice, 1, "user1", body)).status, 400, JSON.stringify(body).slice(0, 40));
  }
  assert.equal((await watch(alice, 999, "user1")).status, 404);
  assert.equal((await watch(alice, 1, "eve")).status, 404);
  assert.equal((await alice("/api/movies/1/watches/user1", { method: "PUT", body: {}, action: false })).status, 403);
});

test("the search on TMDB adds movies the catalogue does not have", async (t) => {
  const { alice } = await startApp(t);
  assert.deepEqual(titles(await alice("/api/movies?q=gem")), []);
  assert.deepEqual(titles(await alice("/api/search", { method: "POST", body: { query: "gem" } })), ["Unknown Gem"]);
  assert.equal((await watch(alice, 50, "user1", { rating: 4 })).status, 200);
  assert.equal((await alice("/api/search", { method: "POST", body: { query: " " } })).status, 400);
});

test("recommendations follow the ratings and say why", async (t) => {
  const { alice, bob } = await startApp(t);
  const suggest = async (call, query = "") => (await call(`/api/recommendations?${query}`)).body;
  // Nothing rated: best weighted rating first; movies with few votes are left out.
  const cold = await suggest(alice);
  assert.equal(cold.basedOn, 0);
  assert.equal(cold.movies[0].title, "Interstellar");
  assert.equal(cold.movies.some(({ title }) => title === "Obscure Thing"), false);

  await watch(alice, 1, "user1", { rating: 5, comment: "Loved the android" });
  await watch(alice, 6, "user1", { rating: 1, comment: "Boring" });
  const mine = await suggest(alice);
  // Both by the director of Alien, but not one right after the other.
  const first = mine.movies.slice(0, 3).map(({ title }) => title);
  assert.equal(first[0], "Blade Runner");
  assert.equal(first.includes("Prometheus"), true);
  assert.equal(mine.movies.at(-1).title, "You've Got Mail");
  assert.deepEqual(mine.movies[0].reasons[0].person, "user1");
  assert.equal(mine.movies[0].reasons[0].liked, "Alien");
  assert.equal(mine.movies[0].reasons[0].shared.includes("Ridley Scott"), true);
  assert.equal(mine.movies.some(({ id }) => id === 1), false);

  // For both: what one of them already saw is out, and the less happy one counts.
  await watch(bob, 5, "user2", { rating: 5 });
  const bobs = await suggest(bob);
  assert.equal(["Sleepless in Seattle", "Brand New Comedy"].includes(bobs.movies[0].title), true);
  const both = await suggest(bob, "for=everyone");
  assert.equal(both.basedOn, 3);
  assert.equal(both.movies.some(({ id }) => [1, 5, 6].includes(id)), false);
  assert.deepEqual(titles({ body: await suggest(alice, "genre=878&source=crave") }).sort(), ["Arrival", "Interstellar"]);
});

test("not interested: hidden from my suggestions and ours, not from theirs, and it can be undone", async (t) => {
  const { alice, bob, base } = await startApp(t);
  const has = async (call, audience) => (await call(`/api/recommendations?for=${audience}`)).body.movies.some(({ id }) => id === 7);
  const dismiss = (call, id, method = "PUT") => call(`/api/movies/${id}/dismissal`, { method });
  assert.deepEqual((await dismiss(alice, 7)).body, { dismissed: 1 });
  assert.deepEqual((await dismiss(alice, 7)).body, { dismissed: 1 });
  assert.deepEqual([await has(alice, "user1"), await has(alice, "everyone"), await has(alice, "user2")], [false, false, true]);
  assert.deepEqual(titles(await alice("/api/dismissals")), ["Interstellar"]);
  assert.deepEqual(titles(await bob("/api/dismissals")), []);
  assert.equal((await bob("/api/recommendations")).body.dismissed, 0);
  // Still in the catalogue, and another person cannot undo it.
  assert.equal((await alice("/api/movies?q=interstellar")).body.total, 1);
  await dismiss(bob, 7, "DELETE");
  assert.equal(await has(alice, "user1"), false);
  assert.deepEqual((await dismiss(alice, 7, "DELETE")).body, { dismissed: 0 });
  assert.equal(await has(alice, "user1"), true);
  assert.equal((await dismiss(alice, 12345)).status, 404);
  assert.equal((await alice("/api/movies/7/dismissal", { method: "PUT", action: false })).status, 403);
  assert.equal((await dismiss(as(base, personal("member", "carol")), 7)).status, 403);
});

test("recommendations: recent ratings count more than old ones", async (t) => {
  const { alice } = await startApp(t);
  const order = async () => titles(await alice("/api/recommendations")).filter((title) => ["Blade Runner", "Sleepless in Seattle"].includes(title));
  // Same stars: the more recent one decides.
  await watch(alice, 1, "user1", { rating: 5, watchedOn: "2012-01-01" });
  await watch(alice, 5, "user1", { rating: 5, watchedOn: "2026-12-01" });
  assert.equal((await order())[0], "Sleepless in Seattle");
  await watch(alice, 1, "user1", { rating: 5, watchedOn: "2026-12-01" });
  await watch(alice, 5, "user1", { rating: 5, watchedOn: "2012-01-01" });
  assert.equal((await order())[0], "Blade Runner");
});

test("recommendations: one director does not fill the list", () => {
  const database = createDatabase(":memory:");
  const movie = database.prepare(`
    INSERT INTO movies (id, title, original_title, poster, vote_average, vote_count, updated_at) VALUES (?, ?, ?, '/p.jpg', ?, 5000, '2026-12-13')`);
  const director = database.prepare("INSERT INTO movie_features VALUES (?, 'director', 0, ?)");
  for (let id = 1; id <= 10; id += 1) {
    movie.run(id, `Movie ${id}`, `Movie ${id}`, 9 - id / 10);
    director.run(id, id <= 6 ? "Prolific" : `Director ${id}`);
  }
  const ids = recommend(database, { people: ["user1"], limit: 6 }).map(({ id }) => id);
  database.close();
  assert.equal(ids[0], 1);
  assert.equal(ids.length, 6);
  assert.equal(ids.filter((id) => id <= 6).length < 5, true, String(ids));
});

test("posters come through the app, only for known movies, once", async (t) => {
  const { base, fake } = await startApp(t);
  const images = () => fake.calls.filter(({ url }) => url.hostname === "image.tmdb.org").length;
  for (let round = 0; round < 2; round += 1) {
    const response = await fetch(`${base}/posters/poster0001.jpg`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "image/jpeg");
    assert.equal((await response.arrayBuffer()).byteLength, 3);
  }
  assert.equal(images(), 1);
  for (const name of ["poster9999.jpg", "..%2Fmovies.sqlite", "x"]) {
    assert.equal((await fetch(`${base}/posters/${name}`)).status, 404);
  }
  assert.equal(images(), 1);
});

test("static files have a CSP and answer 304", async (t) => {
  const { base } = await startApp(t, { synced: false });
  for (const path of ["/", "/app.js", "/styles.css", "/tmdb.svg"]) {
    const first = await fetch(`${base}${path}`);
    assert.equal(first.status, 200);
    assert.match(first.headers.get("content-security-policy"), /default-src 'self'/);
    const again = await fetch(`${base}${path}`, { headers: { "If-None-Match": first.headers.get("etag") } });
    assert.equal(again.status, 304);
  }
  assert.equal((await fetch(`${base}/package.json`)).status, 404);
});

test("the page can be installed: its icon, manifest and images resolve", async (t) => {
  const { base } = await startApp(t, { synced: false });
  const page = await (await fetch(`${base}/`)).text();
  const linked = [...page.matchAll(/<link rel="(?:icon|apple-touch-icon|manifest)" href="([^"]+)"/g)].map((match) => match[1]);
  assert.equal(linked.length, 3);
  const manifest = await (await fetch(`${base}/manifest.webmanifest`)).json();
  for (const path of [...linked, ...manifest.icons.map((icon) => icon.src)]) {
    const response = await fetch(`${base}${path}`);
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get("content-type"), /^(image\/|application\/manifest\+json)/, path);
    await response.arrayBuffer();
  }
});
