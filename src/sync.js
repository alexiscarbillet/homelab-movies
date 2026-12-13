// Keeps the catalogue up to date from TMDB, for Canada:
//   1. once a day, the lists: movies in theatres, on each streaming service, new, classic and
//      well-known ones (about 900 requests, two to three minutes)
//   2. then, slowly, the details of each movie (director, cast, keywords, length) that the
//      recommendations and the movie page use: once per movie, again after 5 months
// A source that fails keeps its previous list. Cached TMDB data may not be older than 6 months.

import { getState, setState, transaction } from "./database.js";

export const REGION = "CA";
const DAY = 86400000;
const SYNC_EVERY = DAY;
const RETRY_AFTER = 3600000;
const DETAILS_MAX_AGE = 150 * DAY;
const FORGET_AFTER = 45 * DAY;
export const CLASSIC_YEARS = 25;
export const NEW_DAYS = 120;

// `names` as TMDB lists them for Canada (they change: "with Ads" plans); `ids` if none matches.
export const SOURCES = [
  { id: "theatres", label: "In theatres" },
  { id: "netflix", label: "Netflix", names: ["netflix", "netflix standard with ads"], ids: [8] },
  { id: "crave", label: "Crave", names: ["crave"], ids: [230] },
  { id: "prime", label: "Prime Video", names: ["amazon prime video", "amazon prime video with ads"], ids: [119] },
  { id: "disney", label: "Disney+", names: ["disney plus", "disney+"], ids: [337] }
];

const day = (date) => date.toISOString().slice(0, 10);

export function daysBefore(now, days) {
  return day(new Date(now.getTime() - days * DAY));
}

export function classicLimit(now) {
  return `${now.getUTCFullYear() - CLASSIC_YEARS}-12-31`;
}

function validMovie(item) {
  return Number.isSafeInteger(item?.id) && item.id > 0 && typeof item.title === "string" &&
    item.title.trim() !== "" && item.adult !== true;
}

export function saveMovies(database, items, now) {
  const at = now.toISOString();
  const movie = database.prepare(`
    INSERT INTO movies (id, title, original_title, overview, release_date, language, poster,
      popularity, vote_average, vote_count, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET title = excluded.title, original_title = excluded.original_title,
      overview = excluded.overview, release_date = excluded.release_date, language = excluded.language,
      poster = excluded.poster, popularity = excluded.popularity, vote_average = excluded.vote_average,
      vote_count = excluded.vote_count, updated_at = excluded.updated_at
  `);
  const clearGenres = database.prepare("DELETE FROM movie_genres WHERE movie_id = ?");
  const genre = database.prepare("INSERT OR IGNORE INTO movie_genres (movie_id, genre_id) VALUES (?, ?)");
  const ids = [];
  for (const item of items) {
    if (!validMovie(item)) continue;
    const poster = typeof item.poster_path === "string" ? item.poster_path.replace(/^\//, "") : null;
    movie.run(item.id, item.title.trim(), String(item.original_title || item.title), String(item.overview ?? ""),
      /^\d{4}-\d{2}-\d{2}$/.test(item.release_date ?? "") ? item.release_date : null,
      String(item.original_language ?? ""), poster, Number(item.popularity) || 0,
      Number(item.vote_average) || 0, Math.trunc(Number(item.vote_count) || 0), at);
    clearGenres.run(item.id);
    const genreIds = item.genre_ids ?? item.genres?.map(({ id }) => id) ?? [];
    for (const id of genreIds) if (Number.isSafeInteger(id)) genre.run(item.id, id);
    ids.push(item.id);
  }
  return ids;
}

export function saveDetails(database, data, now) {
  transaction(database, () => {
    if (saveMovies(database, [data], now).length === 0) return;
    const runtime = Number.isSafeInteger(data.runtime) && data.runtime > 0 ? data.runtime : null;
    database.prepare("UPDATE movies SET runtime = ?, details_at = ? WHERE id = ?").run(runtime, now.toISOString(), data.id);
    database.prepare("DELETE FROM movie_features WHERE movie_id = ?").run(data.id);
    const insert = database.prepare("INSERT INTO movie_features (movie_id, kind, position, name) VALUES (?, ?, ?, ?)");
    const features = {
      director: (data.credits?.crew ?? []).filter(({ job }) => job === "Director").slice(0, 3),
      cast: (data.credits?.cast ?? []).slice(0, 6),
      keyword: (data.keywords?.keywords ?? []).slice(0, 20)
    };
    for (const [kind, list] of Object.entries(features)) {
      const names = new Set(list.map(({ name }) => name).filter((name) => typeof name === "string" && name));
      [...names].forEach((name, position) => insert.run(data.id, kind, position, name));
    }
  });
}

export function createSync({ database, tmdb, clock = () => new Date(), maxPages = 250, detailsPauseMs = 150, log = console.log }) {
  const status = { running: false, error: null, details: false };
  let stopped = false;
  let timer = null;
  let current = null;
  let lastAttempt = 0;

  const event = (level, name, fields = {}) => log(JSON.stringify({ level, event: name, ...fields }));

  async function list(path, params, pages) {
    const items = [];
    for (let page = 1; page <= pages && !stopped; page += 1) {
      const data = await tmdb.get(path, { language: "en-CA", ...params, page });
      if (!Array.isArray(data?.results)) throw new Error(`TMDB sent no results for ${path}.`);
      items.push(...data.results);
      if (page >= Math.min(data.total_pages ?? 0, 500)) break;
    }
    return items;
  }

  const discover = (params, pages) =>
    list("/discover/movie", { include_adult: false, include_video: false, ...params }, pages);

  async function sourceMovies(source, providers) {
    if (source.id === "theatres") return list("/movie/now_playing", { region: REGION }, 10);
    const found = providers.filter(({ provider_name: name }) => source.names.includes(String(name).toLowerCase()))
      .map(({ provider_id: id }) => id);
    return discover({
      watch_region: REGION,
      with_watch_providers: (found.length ? found : source.ids).join("|"),
      with_watch_monetization_types: "flatrate|ads",
      sort_by: "popularity.desc",
      "vote_count.gte": 10
    }, maxPages);
  }

  async function syncLists() {
    const now = clock();
    const failures = [];
    // One failed part does not stop the others, except a refused token.
    const attempt = async (name, work) => {
      if (stopped) return;
      try {
        await work();
      } catch (error) {
        if (error.kind === "token") throw error;
        failures.push(name);
        event("error", "sync_part_failed", { part: name, message: error.message });
      }
    };

    await attempt("genres", async () => {
      const { genres } = await tmdb.get("/genre/movie/list", { language: "en-CA" });
      if (stopped) return;
      const insert = database.prepare("INSERT INTO genres (id, name) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name");
      transaction(database, () => genres.forEach(({ id, name }) => insert.run(id, name)));
    });
    let providers = [];
    await attempt("providers", async () => {
      providers = (await tmdb.get("/watch/providers/movie", { watch_region: REGION, language: "en-CA" })).results;
    });
    for (const source of SOURCES) {
      await attempt(source.id, async () => {
        const items = await sourceMovies(source, providers);
        if (stopped) return;
        // An empty list is a TMDB problem, not a service without movies: keep the previous one.
        if (items.length === 0) throw new Error("TMDB returned an empty list.");
        transaction(database, () => {
          const ids = saveMovies(database, items, now);
          database.prepare("DELETE FROM availability WHERE source = ?").run(source.id);
          const insert = database.prepare("INSERT OR IGNORE INTO availability (source, movie_id) VALUES (?, ?)");
          for (const id of ids) insert.run(source.id, id);
        });
      });
    }
    const extra = [
      ["new", { "primary_release_date.gte": daysBefore(now, NEW_DAYS), "primary_release_date.lte": day(now), sort_by: "popularity.desc", "vote_count.gte": 5 }, 15],
      ["classics", { "primary_release_date.lte": classicLimit(now), sort_by: "vote_average.desc", "vote_count.gte": 500 }, 50],
      ["well-known", { sort_by: "vote_count.desc" }, Math.min(200, maxPages)]
    ];
    for (const [name, params, pages] of extra) {
      await attempt(name, async () => {
        const items = await discover(params, pages);
        if (stopped) return;
        transaction(database, () => saveMovies(database, items, now));
      });
    }
    if (stopped) return;
    if (failures.length) throw new Error(`Not updated: ${failures.join(", ")}.`);

    // Movies that left every list are forgotten, unless someone has seen them.
    database.prepare(`
      DELETE FROM movies WHERE updated_at < ? AND id NOT IN (SELECT movie_id FROM watches)
    `).run(new Date(now.getTime() - FORGET_AFTER).toISOString());
    setState(database, "last_success", now.toISOString());
  }

  const staleDetails = () => new Date(clock().getTime() - DETAILS_MAX_AGE).toISOString();

  function detailsPending() {
    return database.prepare("SELECT COUNT(*) AS count FROM movies WHERE details_at IS NULL OR details_at < ?")
      .get(staleDetails()).count;
  }

  async function fetchDetails(id) {
    try {
      const data = await tmdb.get(`/movie/${id}`, { language: "en-CA", append_to_response: "credits,keywords" });
      if (data?.id !== id) throw new Error("TMDB sent another movie.");
      if (!stopped) saveDetails(database, data, clock());
    } catch (error) {
      if (error.kind !== "not_found" || stopped) throw error;
      // Removed from TMDB: keep what we have, do not ask again for a while.
      database.prepare("UPDATE movies SET details_at = ? WHERE id = ?").run(clock().toISOString(), id);
    }
  }

  async function syncDetails() {
    status.details = true;
    try {
      // Seen movies first, they drive the recommendations; then the best-known ones.
      const next = database.prepare(`
        SELECT id FROM movies WHERE details_at IS NULL OR details_at < ?
        ORDER BY id IN (SELECT movie_id FROM watches) DESC, vote_count DESC LIMIT 200
      `);
      for (let batch = next.all(staleDetails()); batch.length && !stopped; batch = next.all(staleDetails())) {
        for (const { id } of batch) {
          if (stopped) return;
          await fetchDetails(id);
          await new Promise((resolve) => setTimeout(resolve, detailsPauseMs));
        }
      }
    } finally {
      status.details = false;
    }
  }

  async function run() {
    status.running = true;
    lastAttempt = clock().getTime();
    const started = Date.now();
    event("info", "sync_started");
    try {
      await syncLists();
      if (stopped) return;
      status.error = null;
      event("info", "sync_finished", { seconds: Math.round((Date.now() - started) / 1000) });
    } catch (error) {
      if (stopped) return;
      status.error = error.kind === "token" ? "token" : "failed";
      event("error", "sync_failed", { reason: status.error, message: error.message });
    } finally {
      status.running = false;
    }
  }

  async function runAll() {
    await run();
    if (stopped || status.error === "token") return;
    try {
      await syncDetails();
    } catch (error) {
      if (!stopped) event("error", "details_failed", { message: error.message });
    }
  }

  // Starts a sync unless one is running; returns whether it started.
  function start() {
    if (current || stopped || !tmdb.configured) return false;
    current = runAll().finally(() => { current = null; });
    return true;
  }

  function tick() {
    if (current || stopped || !tmdb.configured) return;
    const now = clock().getTime();
    const last = Date.parse(getState(database, "last_success") ?? "") || 0;
    const due = now - last >= SYNC_EVERY && now - lastAttempt >= RETRY_AFTER;
    if (due) start();
    else if (detailsPending() > 0 && status.error !== "token") {
      current = syncDetails()
        .catch((error) => { if (!stopped) event("error", "details_failed", { message: error.message }); })
        .finally(() => { current = null; });
    }
  }

  return {
    status,
    detailsPending,
    fetchDetails,
    start,
    // For tests and shutdown.
    idle: () => current ?? Promise.resolve(),
    schedule(everyMs = 900000) {
      if (!tmdb.configured) event("warn", "tmdb_not_configured", { message: "TMDB_TOKEN is empty: the catalogue is not updated." });
      tick();
      timer = setInterval(tick, everyMs);
      timer.unref();
    },
    stop() {
      stopped = true;
      clearInterval(timer);
    }
  };
}
