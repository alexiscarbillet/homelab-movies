import assert from "node:assert/strict";
import test from "node:test";
import { startApp, titles } from "./helpers.js";

const watch = (call, id, username, body = {}) => call(`/api/movies/${id}/watches/${username}`, { method: "PUT", body });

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
  assert.equal((await watch(alice, 1, "alice", { watchedOn: "2026-12-01", rating: 5, comment: " Great " })).status, 200);
  assert.equal((await watch(alice, 1, "bob", { watchedOn: "2026-12-01" })).status, 200);
  assert.equal((await watch(bob, 2, "bob", { rating: 2 })).status, 200);
  const { movie } = (await bob("/api/movies/1")).body;
  assert.deepEqual(movie.watches, [
    { username: "alice", watchedOn: "2026-12-01", rating: 5, comment: "Great", tone: "positive" },
    { username: "bob", watchedOn: "2026-12-01", rating: null, comment: "", tone: null }
  ]);
  const seen = async (value) => titles(await alice(`/api/movies?sort=title&seen=${value}`));
  assert.deepEqual(await seen("everyone"), ["Alien"]);
  assert.deepEqual(await seen("someone"), ["Alien", "Blade Runner"]);
  assert.deepEqual(await seen("by:alice"), ["Alien"]);
  assert.equal((await seen("not:alice")).includes("Blade Runner"), true);
  assert.equal((await seen("nobody")).length, 7);
});

test("a rating or comment belongs to its author", async (t) => {
  const { alice, bob } = await startApp(t);
  const refused = await watch(alice, 1, "bob", { rating: 1 });
  assert.equal(refused.status, 403);
  await watch(bob, 1, "bob", { rating: 4, comment: "Nice", watchedOn: "2026-01-02" });
  // Marking it again for bob keeps his review; removing it is refused, except by bob.
  const kept = await watch(alice, 1, "bob", { watchedOn: "2026-12-12" });
  assert.deepEqual([kept.body.movie.watches[0].rating, kept.body.movie.watches[0].watchedOn], [4, "2026-01-02"]);
  assert.equal((await alice("/api/movies/1/watches/bob", { method: "DELETE" })).status, 409);
  assert.deepEqual((await bob("/api/movies/1/watches/bob", { method: "DELETE" })).body.movie.watches, []);
  // A plain mark can be undone by either.
  await watch(alice, 1, "bob");
  assert.equal((await alice("/api/movies/1/watches/bob", { method: "DELETE" })).status, 200);
});

test("bad input is refused", async (t) => {
  const { alice } = await startApp(t);
  for (const body of [{ rating: 0 }, { rating: 6 }, { rating: 2.5 }, { rating: "4" }, { watchedOn: "2026-02-30" },
    { watchedOn: "2027-01-01" }, { watchedOn: 5 }, { comment: "x".repeat(2001) }, { comment: 1 }]) {
    assert.equal((await watch(alice, 1, "alice", body)).status, 400, JSON.stringify(body).slice(0, 40));
  }
  assert.equal((await watch(alice, 999, "alice")).status, 404);
  assert.equal((await watch(alice, 1, "eve")).status, 404);
  assert.equal((await alice("/api/movies/1/watches/alice", { method: "PUT", body: {}, action: false })).status, 403);
});

test("the search on TMDB adds movies the catalogue does not have", async (t) => {
  const { alice } = await startApp(t);
  assert.deepEqual(titles(await alice("/api/movies?q=gem")), []);
  assert.deepEqual(titles(await alice("/api/search", { method: "POST", body: { query: "gem" } })), ["Unknown Gem"]);
  assert.equal((await watch(alice, 50, "alice", { rating: 4 })).status, 200);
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

  await watch(alice, 1, "alice", { rating: 5, comment: "Loved the android" });
  await watch(alice, 6, "alice", { rating: 1, comment: "Boring" });
  const mine = await suggest(alice);
  assert.deepEqual(mine.movies.slice(0, 2).map(({ title }) => title).sort(), ["Blade Runner", "Prometheus"]);
  assert.equal(mine.movies.at(-1).title, "You've Got Mail");
  assert.deepEqual(mine.movies[0].reasons[0].username, "alice");
  assert.equal(mine.movies[0].reasons[0].liked, "Alien");
  assert.equal(mine.movies[0].reasons[0].shared.includes("Ridley Scott"), true);
  assert.equal(mine.movies.some(({ id }) => id === 1), false);

  // For both: what one of them already saw is out, and the less happy one counts.
  await watch(bob, 5, "bob", { rating: 5 });
  const bobs = await suggest(bob);
  assert.equal(["Sleepless in Seattle", "Brand New Comedy"].includes(bobs.movies[0].title), true);
  const both = await suggest(bob, "for=everyone");
  assert.equal(both.basedOn, 3);
  assert.equal(both.movies.some(({ id }) => [1, 5, 6].includes(id)), false);
  assert.deepEqual(titles({ body: await suggest(alice, "genre=878&source=crave") }).sort(), ["Arrival", "Interstellar"]);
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
