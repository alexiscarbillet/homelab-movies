import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

export function defaultDatabasePath() {
  return process.env.DB_PATH || join(process.cwd(), "data", "movies.sqlite");
}

export function createDatabase(dbPath = defaultDatabasePath()) {
  if (dbPath !== ":memory:") {
    mkdirSync(dirname(resolve(dbPath)), { recursive: true });
  }
  const database = new DatabaseSync(dbPath);
  database.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;

    -- What TMDB knows about a movie. Cached data: refreshed by src/sync.js, never older than
    -- TMDB's 6-month limit.
    CREATE TABLE IF NOT EXISTS movies (
      id INTEGER PRIMARY KEY,
      title TEXT NOT NULL,
      original_title TEXT NOT NULL,
      overview TEXT NOT NULL DEFAULT '',
      release_date TEXT,
      language TEXT NOT NULL DEFAULT '',
      poster TEXT,
      popularity REAL NOT NULL DEFAULT 0,
      vote_average REAL NOT NULL DEFAULT 0,
      vote_count INTEGER NOT NULL DEFAULT 0,
      runtime INTEGER,
      updated_at TEXT NOT NULL,
      details_at TEXT
    ) STRICT;

    CREATE TABLE IF NOT EXISTS genres (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS movie_genres (
      movie_id INTEGER NOT NULL REFERENCES movies(id) ON DELETE CASCADE,
      genre_id INTEGER NOT NULL,
      PRIMARY KEY (movie_id, genre_id)
    ) STRICT, WITHOUT ROWID;

    -- Directors, main cast and keywords, for the movie page and the recommendations.
    CREATE TABLE IF NOT EXISTS movie_features (
      movie_id INTEGER NOT NULL REFERENCES movies(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('director', 'cast', 'keyword')),
      position INTEGER NOT NULL,
      name TEXT NOT NULL,
      PRIMARY KEY (movie_id, kind, position)
    ) STRICT, WITHOUT ROWID;

    -- Where a movie can be seen in Canada today; each source is replaced as a whole by the sync.
    CREATE TABLE IF NOT EXISTS availability (
      source TEXT NOT NULL,
      movie_id INTEGER NOT NULL REFERENCES movies(id) ON DELETE CASCADE,
      PRIMARY KEY (source, movie_id)
    ) STRICT, WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS people (
      username TEXT PRIMARY KEY,
      created_at TEXT NOT NULL
    ) STRICT;

    -- The household's own data: one row per person and movie seen.
    CREATE TABLE IF NOT EXISTS watches (
      movie_id INTEGER NOT NULL REFERENCES movies(id),
      username TEXT NOT NULL REFERENCES people(username),
      watched_on TEXT,
      rating INTEGER CHECK (rating BETWEEN 1 AND 5),
      comment TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (movie_id, username)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS sync_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    ) STRICT;

    CREATE INDEX IF NOT EXISTS movies_release_idx ON movies(release_date);
    CREATE INDEX IF NOT EXISTS movies_popularity_idx ON movies(popularity);
    CREATE INDEX IF NOT EXISTS movie_genres_genre_idx ON movie_genres(genre_id);
    CREATE INDEX IF NOT EXISTS movie_features_name_idx ON movie_features(kind, name);
    CREATE INDEX IF NOT EXISTS availability_movie_idx ON availability(movie_id);
    CREATE INDEX IF NOT EXISTS watches_username_idx ON watches(username);
  `);
  return database;
}

export function transaction(database, work) {
  database.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    database.exec("COMMIT");
    return result;
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

export function getState(database, key) {
  return database.prepare("SELECT value FROM sync_state WHERE key = ?").get(key)?.value ?? null;
}

export function setState(database, key, value) {
  database.prepare(`
    INSERT INTO sync_state (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(key, String(value));
}

export function addPerson(database, username, now) {
  database.prepare("INSERT OR IGNORE INTO people (username, created_at) VALUES (?, ?)").run(username, now);
}

export function listPeople(database) {
  return database.prepare("SELECT username FROM people ORDER BY created_at, username").all()
    .map(({ username }) => ({ username, name: username.charAt(0).toUpperCase() + username.slice(1) }));
}
