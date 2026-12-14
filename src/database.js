import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

export function defaultDatabasePath() {
  return process.env.DB_PATH || join(process.cwd(), "data", "movies.sqlite");
}

export const PEOPLE = ["user1", "user2"];

// The household's own data: one row per person and movie seen. added_by: who put the movie on the
// list, then the person themselves as soon as they save something.
const WATCHES = `
  CREATE TABLE IF NOT EXISTS watches (
    movie_id INTEGER NOT NULL REFERENCES movies(id),
    person TEXT NOT NULL CHECK (person IN ('user1', 'user2')),
    watched_on TEXT,
    rating INTEGER CHECK (rating BETWEEN 1 AND 5),
    comment TEXT NOT NULL DEFAULT '',
    added_by TEXT NOT NULL CHECK (added_by IN ('user1', 'user2')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (movie_id, person)
  ) STRICT;
`;

// `usernames`: the certificate names of user1 and user2, to convert a database that still has the
// names themselves.
export function createDatabase(dbPath = defaultDatabasePath(), usernames = []) {
  if (dbPath !== ":memory:") {
    mkdirSync(dirname(resolve(dbPath)), { recursive: true });
  }
  const database = new DatabaseSync(dbPath);
  database.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;
  `);
  migrateUsernames(database, usernames);
  database.exec(`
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
      id TEXT PRIMARY KEY CHECK (id IN ('user1', 'user2')),
      name TEXT NOT NULL
    ) STRICT;
    INSERT OR IGNORE INTO people (id, name) VALUES ('user1', 'User 1'), ('user2', 'User 2');
    ${WATCHES}

    -- Movies a person does not want to be suggested again.
    CREATE TABLE IF NOT EXISTS dismissals (
      movie_id INTEGER NOT NULL REFERENCES movies(id) ON DELETE CASCADE,
      person TEXT NOT NULL CHECK (person IN ('user1', 'user2')),
      created_at TEXT NOT NULL,
      PRIMARY KEY (movie_id, person)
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
    CREATE INDEX IF NOT EXISTS watches_person_idx ON watches(person);
  `);
  return database;
}

function migrateUsernames(database, usernames) {
  const columns = database.prepare("PRAGMA table_info(watches)").all().map(({ name }) => name);
  if (!columns.includes("username")) return;
  const unknown = database.prepare("SELECT DISTINCT username FROM watches").all()
    .filter(({ username }) => !usernames.slice(0, PEOPLE.length).includes(username));
  if (unknown.length) {
    database.close();
    throw new Error("The database has movies seen by somebody who is not in PEOPLE: name both people there, then start again.");
  }
  transaction(database, () => {
    database.exec(`ALTER TABLE watches RENAME TO old_watches; ${WATCHES}`);
    const copy = database.prepare(`
      INSERT INTO watches (movie_id, person, watched_on, rating, comment, added_by, created_at, updated_at)
      SELECT movie_id, ?1, watched_on, rating, comment, ?1, created_at, updated_at FROM old_watches WHERE username = ?2
    `);
    PEOPLE.forEach((person, index) => copy.run(person, usernames[index] ?? ""));
    database.exec("DROP TABLE old_watches; DROP TABLE people;");
  });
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

export function listPeople(database) {
  return database.prepare("SELECT id, name FROM people ORDER BY id").all();
}

export function renamePerson(database, id, name) {
  database.prepare("UPDATE people SET name = ? WHERE id = ?").run(name, id);
}
