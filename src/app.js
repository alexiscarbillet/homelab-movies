import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { readFileSync, statSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { getMovie, getMovies, listMovies, LISTS, SORTS } from "./catalog.js";
import { createDatabase, defaultDatabasePath, getState, listPeople, PEOPLE, renamePerson } from "./database.js";
import { authzMetrics, identityFromRequest, recordDenied, userList } from "./identity.js";
import { createPosters } from "./posters.js";
import { recommend } from "./recommend.js";
import { createSync, saveMovies, SOURCES } from "./sync.js";
import { createTmdb, TmdbError } from "./tmdb.js";

const MAX_BODY_BYTES = 16384;
const MAX_NAME_LENGTH = 40;
const PUBLIC_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../public");
const STATIC_FILES = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/styles.css", ["styles.css", "text/css; charset=utf-8"]],
  ["/favicon.svg", ["favicon.svg", "image/svg+xml"]],
  ["/icon-192.png", ["icon-192.png", "image/png"]],
  ["/icon-512.png", ["icon-512.png", "image/png"]],
  ["/icon-maskable.png", ["icon-maskable.png", "image/png"]],
  ["/apple-touch-icon.png", ["apple-touch-icon.png", "image/png"]],
  ["/manifest.webmanifest", ["manifest.webmanifest", "application/manifest+json; charset=utf-8"]],
  ["/tmdb.svg", ["tmdb.svg", "image/svg+xml"]]
]);

const NOT_LINKED = "Your certificate is not linked to one of the two people: you can only look.";

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function logError(event, error, request) {
  console.error(JSON.stringify({
    level: "error",
    event,
    method: request.method,
    path: new URL(request.url, "http://localhost").pathname,
    message: error.message
  }));
}

function sendJson(response, status, value) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  response.end(JSON.stringify(value));
}

// Static files are small and immutable per image: keep them in memory with a gzip copy and a
// content ETag, so browsers revalidate with a 304 instead of downloading them on every load.
// Outside production they are re-read on each request, so edits show up without a restart.
const staticCache = new Map();

function loadStatic(filename) {
  let entry = staticCache.get(filename);
  if (!entry || process.env.NODE_ENV !== "production") {
    const body = readFileSync(join(PUBLIC_DIR, filename));
    entry = {
      body,
      gzip: gzipSync(body),
      etag: `"${createHash("sha256").update(body).digest("base64url").slice(0, 27)}"`
    };
    staticCache.set(filename, entry);
  }
  return entry;
}

function sendStatic(response, pathname, request) {
  const file = STATIC_FILES.get(pathname);
  if (!file) {
    return false;
  }
  const [filename, contentType] = file;
  const { body, gzip, etag } = loadStatic(filename);
  const headers = {
    "Content-Type": contentType,
    "Cache-Control": "no-cache",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    "ETag": etag,
    "Vary": "Accept-Encoding"
  };
  if (request?.headers["if-none-match"] === etag) {
    response.writeHead(304, headers);
    response.end();
    return true;
  }
  const useGzip = /\bgzip\b/.test(request?.headers["accept-encoding"] ?? "");
  if (useGzip) {
    headers["Content-Encoding"] = "gzip";
  }
  headers["Content-Length"] = (useGzip ? gzip : body).length;
  response.writeHead(200, headers);
  response.end(useGzip ? gzip : body);
  return true;
}

function readJson(request) {
  return new Promise((resolveBody, rejectBody) => {
    const contentType = request.headers["content-type"] ?? "";
    if (!contentType.toLowerCase().startsWith("application/json")) {
      request.resume();
      rejectBody(new HttpError(415, "Content-Type must be application/json."));
      return;
    }

    const declaredLength = Number(request.headers["content-length"] ?? 0);
    if (declaredLength > MAX_BODY_BYTES) {
      request.resume();
      rejectBody(new HttpError(413, "Request body is too large."));
      return;
    }

    const chunks = [];
    let length = 0;
    let oversized = false;
    request.on("data", (chunk) => {
      length += chunk.length;
      if (length > MAX_BODY_BYTES) {
        if (!oversized) {
          oversized = true;
          request.resume();
          rejectBody(new HttpError(413, "Request body is too large."));
        }
        return;
      }
      if (!oversized) {
        chunks.push(chunk);
      }
    });
    request.on("end", () => {
      if (oversized) {
        return;
      }
      try {
        resolveBody(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        rejectBody(new HttpError(400, "Request body must contain valid JSON."));
      }
    });
    request.on("error", rejectBody);
  });
}

// The person is the name on their lab certificate (identity.js, homelab-docs app-identity.md).
// PEOPLE links certificates to the two people of the app ("alice,bob": alice is user1, bob user2).
// Each one marks movies as seen for themselves or for both, and rates, comments and renames only
// themselves, the admin included; anybody else only looks. Only the admin may start a catalogue
// update by hand.
function requireIdentity(request, env, action, pathname) {
  const identity = identityFromRequest(request, env);
  if (!identity) {
    recordDenied({ reason: "unauthenticated", action, path: pathname });
    throw new HttpError(401, "Open this page with your personal lab certificate.");
  }
  return identity;
}

function requireBrowserAction(request) {
  if (request.headers["x-movies-action"] !== "1") {
    throw new HttpError(403, "This action must be initiated from the Movies app.");
  }
}

function forbid(identity, action, pathname, message) {
  recordDenied({ reason: "forbidden", action, identity, path: pathname });
  throw new HttpError(403, message);
}

function choice(value, allowed, message) {
  if (!allowed.includes(value)) throw new HttpError(400, message);
  return value;
}

function listFilters(searchParams) {
  const genre = searchParams.get("genre") || null;
  if (genre !== null && !/^\d{1,9}$/.test(genre)) throw new HttpError(400, "Choose a valid category.");
  const source = searchParams.get("source") || null;
  if (source !== null) choice(source, SOURCES.map(({ id }) => id), "Choose a valid service.");
  const page = searchParams.get("page") ?? "1";
  if (!/^[1-9]\d{0,3}$/.test(page)) throw new HttpError(400, "Choose a valid page.");
  const perPerson = PEOPLE.flatMap((person) => [`by:${person}`, `not:${person}`]);
  return {
    genre: genre === null ? null : Number(genre),
    source,
    page: Number(page),
    seen: choice(searchParams.get("seen") ?? "any", ["any", "nobody", "someone", "everyone", ...perPerson],
      "Choose a valid seen filter."),
    list: choice(searchParams.get("list") ?? "all", LISTS, "Choose a valid list."),
    sort: choice(searchParams.get("sort") ?? "popular", Object.keys(SORTS), "Choose a valid order.")
  };
}

function searchText(value) {
  const query = typeof value === "string" ? value.trim() : "";
  if (query.length > 100) throw new HttpError(400, "The search text is too long.");
  return query;
}

function nameInput(value) {
  const name = typeof value === "string" ? value.normalize("NFC").replace(/\s+/g, " ").trim() : "";
  if (name.length < 1 || name.length > MAX_NAME_LENGTH || /[\p{Cc}\p{Cf}<>]/u.test(name)) {
    throw new HttpError(400, `Choose a name of 1 to ${MAX_NAME_LENGTH} characters, without < or >.`);
  }
  return name;
}

function watchInput(payload, now) {
  const { watchedOn = null, rating = null, comment = "" } = payload ?? {};
  if (watchedOn !== null) {
    const date = new Date(typeof watchedOn === "string" ? `${watchedOn}T00:00:00Z` : NaN);
    // Up to one day ahead: the browser's day may have started before UTC's.
    if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== watchedOn ||
        watchedOn < "1900-01-01" || date.getTime() > now.getTime() + 86400000) {
      throw new HttpError(400, "Choose a valid date, not in the future.");
    }
  }
  if (rating !== null && !(Number.isInteger(rating) && rating >= 1 && rating <= 5)) {
    throw new HttpError(400, "The rating goes from 1 to 5 stars.");
  }
  if (typeof comment !== "string" || comment.length > 2000) {
    throw new HttpError(400, "The comment can have up to 2000 characters.");
  }
  return { watchedOn, rating, comment: comment.trim() };
}

function fileSizeOrZero(path) {
  try {
    return statSync(path).size;
  } catch (error) {
    if (error.code === "ENOENT") {
      return 0;
    }
    throw error;
  }
}

function prometheusMetrics({ database, dbPath, tmdb, sync, posters, recommendSeconds }) {
  const queryStart = performance.now();
  database.prepare("SELECT 1").get();
  const queryDuration = (performance.now() - queryStart) / 1000;
  const count = (sql, ...values) => database.prepare(sql).get(...values).count;
  const size = (path) => dbPath === ":memory:" ? 0 : fileSizeOrZero(resolve(path));
  const lastSuccess = Date.parse(getState(database, "last_success") ?? "") || 0;
  const lines = [];
  const metric = (name, type, help, samples) => {
    lines.push(`# HELP homelab_movies_${name} ${help}`, `# TYPE homelab_movies_${name} ${type}`);
    for (const [labels, value] of Array.isArray(samples) ? samples : [["", samples]]) {
      lines.push(`homelab_movies_${name}${labels} ${value}`);
    }
  };
  metric("db_up", "gauge", "Whether the SQLite database can answer a query.", 1);
  metric("db_size_bytes", "gauge", "Size of the SQLite database file.", size(dbPath));
  metric("db_wal_size_bytes", "gauge", "Size of the SQLite write-ahead log.", size(`${dbPath}-wal`));
  metric("db_query_duration_seconds", "gauge", "Duration of a simple SQLite health query.", queryDuration);
  metric("catalog_movies", "gauge", "Movies in the catalogue.", count("SELECT COUNT(*) AS count FROM movies"));
  metric("available_movies", "gauge", "Movies that can be seen in Canada, by source.", SOURCES.map(({ id }) =>
    [`{source="${id}"}`, count("SELECT COUNT(*) AS count FROM availability WHERE source = ?", id)]));
  metric("details_pending", "gauge", "Movies whose cast and keywords are not loaded yet.", sync.detailsPending());
  metric("watched_movies", "gauge", "Movies at least one person has seen.",
    count("SELECT COUNT(DISTINCT movie_id) AS count FROM watches"));
  metric("ratings", "gauge", "Ratings given, by number of stars.", [1, 2, 3, 4, 5].map((stars) =>
    [`{stars="${stars}"}`, count("SELECT COUNT(*) AS count FROM watches WHERE rating = ?", stars)]));
  metric("sync_last_success_timestamp_seconds", "gauge", "Last complete catalogue update; 0 if never.", lastSuccess / 1000);
  metric("sync_running", "gauge", "Whether a catalogue update is running.", sync.status.running ? 1 : 0);
  metric("sync_failed", "gauge", "Whether the last catalogue update failed.", sync.status.error ? 1 : 0);
  metric("tmdb_configured", "gauge", "Whether a TMDB access token is set.", tmdb.configured ? 1 : 0);
  metric("tmdb_token_rejected", "gauge", "Whether TMDB refused the access token.", tmdb.tokenRejected ? 1 : 0);
  metric("tmdb_requests_total", "counter", "Requests to TMDB, by result.",
    Object.entries(tmdb.requests).map(([result, value]) => [`{result="${result}"}`, value]));
  metric("recommendation_duration_seconds", "gauge", "Duration of the last recommendation computed.", recommendSeconds);
  metric("poster_cache_bytes", "gauge", "Size of the poster cache.", posters.bytes);
  return `${lines.join("\n")}\n${authzMetrics()}`;
}

function sendMetrics(response, body) {
  response.writeHead(200, {
    "Content-Type": "text/plain; version=0.0.4; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  response.end(body);
}

export function createApp({
  dbPath = defaultDatabasePath(),
  env = process.env,
  fetchImpl = fetch,
  clock = () => new Date(),
  tmdb = createTmdb({ token: env.TMDB_TOKEN?.trim(), fetchImpl }),
  posterDirectory = env.POSTER_CACHE_DIR || join(dirname(resolve(dbPath)), "posters"),
  syncOptions = {}
} = {}) {
  const usernames = [...userList(env.PEOPLE)];
  const database = createDatabase(dbPath, usernames);
  const posters = createPosters({ directory: posterDirectory, tmdb });
  const sync = createSync({ database, tmdb, clock, ...syncOptions });
  // With METRICS_PORT set, /metrics is served only there (createMetricsServer): the app port is
  // reachable through the ingress.
  const separateMetrics = Boolean(env.METRICS_PORT);
  let recommendSeconds = 0;

  const personOf = (identity) => PEOPLE[usernames.indexOf(identity.user)] ?? null;

  function sendMovie(response, id) {
    const movie = getMovie(database, id);
    if (!movie) throw new HttpError(404, "Movie not found.");
    sendJson(response, 200, { movie });
  }

  async function sendPoster(response, name) {
    // Only posters of the catalogue: this is not an open proxy to TMDB's images.
    if (!posters.has(name) && !database.prepare("SELECT 1 FROM movies WHERE poster = ? LIMIT 1").get(name)) {
      throw new HttpError(404, "Not found.");
    }
    const body = await posters.get(name);
    response.writeHead(200, {
      "Content-Type": name.endsWith(".png") ? "image/png" : "image/jpeg",
      "Content-Length": body.length,
      "Cache-Control": "private, max-age=2592000, immutable",
      "X-Content-Type-Options": "nosniff"
    });
    response.end(body);
  }

  async function changeWatch(request, response, identity, { id, person }) {
    requireBrowserAction(request);
    const me = personOf(identity);
    const refuse = (action, message) => forbid(identity, action, new URL(request.url, "http://localhost").pathname, message);
    if (!me) refuse("watch.write", NOT_LINKED);
    if (!database.prepare("SELECT 1 FROM movies WHERE id = ?").get(id)) {
      throw new HttpError(404, "Movie not found.");
    }
    const own = person === me;
    const find = database.prepare("SELECT added_by AS addedBy FROM watches WHERE movie_id = ? AND person = ?");
    if (request.method === "DELETE") {
      const watch = find.get(id, person);
      if (!own && watch && watch.addedBy !== me) {
        refuse("watch.write", "This movie is on the other person's own list: only they can take it off.");
      }
      database.prepare("DELETE FROM watches WHERE movie_id = ? AND person = ?").run(id, person);
      return sendMovie(response, id);
    }
    const now = clock();
    const { watchedOn, rating, comment } = watchInput(await readJson(request), now);
    const at = now.toISOString();
    if (own) {
      database.prepare(`
        INSERT INTO watches (movie_id, person, watched_on, rating, comment, added_by, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(movie_id, person) DO UPDATE SET watched_on = excluded.watched_on, rating = excluded.rating,
          comment = excluded.comment, added_by = excluded.added_by, updated_at = excluded.updated_at
      `).run(id, person, watchedOn, rating, comment, me, at, at);
    } else {
      if (rating !== null || comment) {
        refuse("watch.rate-other", "You can only rate and comment for yourself.");
      }
      if (!find.get(id, me)) {
        refuse("watch.write", "You can mark a movie as seen for yourself or for both of you, not for the other person alone.");
      }
      // If it is already on their list, nothing of theirs changes.
      database.prepare(`
        INSERT OR IGNORE INTO watches (movie_id, person, watched_on, added_by, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(id, person, watchedOn, me, at, at);
    }
    return sendMovie(response, id);
  }

  // "Not interested": each person for themselves. It only hides the movie from suggestions.
  function changeDismissal(request, response, identity, id) {
    requireBrowserAction(request);
    const me = personOf(identity);
    if (!me) forbid(identity, "dismissal.write", new URL(request.url, "http://localhost").pathname, NOT_LINKED);
    if (!database.prepare("SELECT 1 FROM movies WHERE id = ?").get(id)) throw new HttpError(404, "Movie not found.");
    if (request.method === "PUT") {
      database.prepare("INSERT OR IGNORE INTO dismissals (movie_id, person, created_at) VALUES (?, ?, ?)")
        .run(id, me, clock().toISOString());
    } else {
      database.prepare("DELETE FROM dismissals WHERE movie_id = ? AND person = ?").run(id, me);
    }
    return sendJson(response, 200, { dismissed: dismissedBy(me).length });
  }

  const dismissedBy = (person) => database.prepare(`
    SELECT movie_id AS id FROM dismissals WHERE person = ? ORDER BY created_at DESC, movie_id
  `).all(person).map(({ id }) => id);

  async function handleApi(request, response, url, identity) {
    const { pathname, searchParams } = url;
    const route = `${request.method} ${pathname}`;

    if (route === "GET /api/me") {
      return sendJson(response, 200, {
        user: { username: identity.user, role: identity.role, person: personOf(identity) },
        people: listPeople(database),
        genres: database.prepare("SELECT id, name FROM genres ORDER BY name").all(),
        sources: SOURCES.map(({ id, label }) => ({ id, label })),
        catalog: {
          configured: tmdb.configured,
          movies: database.prepare("SELECT COUNT(*) AS count FROM movies").get().count,
          lastSync: getState(database, "last_success"),
          syncing: sync.status.running,
          error: sync.status.error,
          detailsPending: sync.detailsPending()
        }
      });
    }
    if (route === "GET /api/movies") {
      const filters = { ...listFilters(searchParams), query: searchText(searchParams.get("q")) };
      return sendJson(response, 200, listMovies(database, { ...filters, now: clock() }));
    }
    if (route === "GET /api/recommendations") {
      const { genre, source } = listFilters(searchParams);
      const audience = choice(searchParams.get("for") ?? personOf(identity) ?? "everyone", ["everyone", ...PEOPLE],
        "Choose who it is for.");
      const people = audience === "everyone" ? PEOPLE : [audience];
      const start = performance.now();
      const results = recommend(database, { people, genre, source, now: clock() });
      recommendSeconds = (performance.now() - start) / 1000;
      const movies = getMovies(database, results.map(({ id }) => id));
      const basedOn = database.prepare(`
        SELECT COUNT(*) AS count FROM watches WHERE person IN (${people.map(() => "?").join(", ")})
      `).get(...people).count;
      return sendJson(response, 200, {
        basedOn,
        dismissed: personOf(identity) ? dismissedBy(personOf(identity)).length : 0,
        movies: movies.map((movie, index) => ({ ...movie, reasons: results[index].reasons }))
      });
    }
    if (route === "GET /api/dismissals") {
      const me = personOf(identity);
      return sendJson(response, 200, { movies: me ? getMovies(database, dismissedBy(me)) : [] });
    }
    if (route === "POST /api/search") {
      // Any movie TMDB knows, for those the catalogue does not have yet.
      requireBrowserAction(request);
      const query = searchText((await readJson(request))?.query);
      if (!query) throw new HttpError(400, "Type a title to search for.");
      const data = await tmdb.get("/search/movie", { query, language: "en-CA", region: "CA", include_adult: false });
      const ids = saveMovies(database, data.results ?? [], clock());
      return sendJson(response, 200, { movies: getMovies(database, ids) });
    }
    if (route === "POST /api/sync") {
      requireBrowserAction(request);
      if (identity.role !== "admin") {
        forbid(identity, "catalog.sync", pathname, "Only the admin can update the catalogue by hand.");
      }
      if (!tmdb.configured) throw new TmdbError("token", "No TMDB access token is configured.");
      return sendJson(response, 202, { started: sync.start() });
    }

    const person = pathname.match(/^\/api\/people\/(user[12])$/);
    if (person && request.method === "PUT") {
      requireBrowserAction(request);
      if (person[1] !== personOf(identity)) {
        forbid(identity, "person.rename", pathname, "You can only change your own name.");
      }
      renamePerson(database, person[1], nameInput((await readJson(request))?.name));
      return sendJson(response, 200, { people: listPeople(database) });
    }

    const movie = pathname.match(/^\/api\/movies\/(\d{1,10})$/);
    if (movie && request.method === "GET") {
      const id = Number(movie[1]);
      const row = database.prepare("SELECT details_at FROM movies WHERE id = ?").get(id);
      if (row?.details_at === null && tmdb.configured) {
        // Not loaded by the background update yet: wait a moment for it, show the rest otherwise.
        await Promise.race([
          sync.fetchDetails(id).catch(() => {}),
          new Promise((resolveWait) => setTimeout(resolveWait, 4000).unref())
        ]);
      }
      return sendMovie(response, id);
    }
    const dismissal = pathname.match(/^\/api\/movies\/(\d{1,10})\/dismissal$/);
    if (dismissal && ["PUT", "DELETE"].includes(request.method)) {
      return changeDismissal(request, response, identity, Number(dismissal[1]));
    }
    const watch = pathname.match(/^\/api\/movies\/(\d{1,10})\/watches\/(user[12])$/);
    if (watch && ["PUT", "DELETE"].includes(request.method)) {
      return changeWatch(request, response, identity, { id: Number(watch[1]), person: watch[2] });
    }
    return sendJson(response, 404, { error: "Not found." });
  }

  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, "http://localhost");
      const { pathname } = url;

      if (request.method === "GET" && pathname === "/healthz") {
        database.prepare("SELECT 1").get();
        return sendJson(response, 200, { status: "ok" });
      }
      if (request.method === "GET" && pathname === "/metrics") {
        if (separateMetrics) {
          return sendJson(response, 404, { error: "Not found." });
        }
        return sendMetrics(response, server.metrics());
      }
      if (pathname === "/api" || pathname.startsWith("/api/")) {
        const action = pathname === "/api/me" ? "me.read" : pathname === "/api/sync" ? "catalog.sync" : "movies.api";
        const identity = requireIdentity(request, env, action, pathname);
        return await handleApi(request, response, url, identity);
      }
      if (request.method === "GET" && pathname.startsWith("/posters/")) {
        return await sendPoster(response, pathname.slice("/posters/".length));
      }
      if (request.method === "GET" && sendStatic(response, pathname, request)) {
        return;
      }
      return sendJson(response, 404, { error: "Not found." });
    } catch (error) {
      if (error instanceof TmdbError) {
        return sendJson(response, error.kind === "not_found" ? 404 : 503, { error: error.message });
      }
      const status = Number.isInteger(error.status) ? error.status : 500;
      if (status >= 500) {
        logError("request_failed", error, request);
      }
      sendJson(response, status, {
        error: status === 500 ? "Internal server error." : error.message
      });
    }
  });

  server.on("listening", () => sync.schedule());
  // A background update may still be waiting for TMDB: it is told to stop first, so it does not
  // use the closed database.
  server.on("close", () => {
    sync.stop();
    tmdb.close();
    database.close();
  });
  server.metrics = () => prometheusMetrics({ database, dbPath, tmdb, sync, posters, recommendSeconds });
  server.sync = sync;
  server.database = database;
  return server;
}

// /metrics alone, on METRICS_PORT: only vmagent and the host may reach it (homelab-app chart).
export function createMetricsServer(app) {
  return createServer((request, response) => {
    try {
      const { pathname } = new URL(request.url, "http://localhost");
      if (request.method === "GET" && pathname === "/metrics") {
        return sendMetrics(response, app.metrics());
      }
      return sendJson(response, 404, { error: "Not found." });
    } catch (error) {
      logError("metrics_failed", error, request);
      if (!response.headersSent) {
        sendJson(response, 500, { error: "Internal server error." });
      }
    }
  });
}
