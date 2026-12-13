// What the pages show: lists of movies, and one movie with who has seen it.

import { WEIGHTED_RATING } from "./recommend.js";
import { PEOPLE } from "./database.js";
import { tone } from "./sentiment.js";
import { classicLimit, daysBefore, NEW_DAYS } from "./sync.js";

export const PAGE_SIZE = 40;
export const LISTS = ["all", "theatres", "new", "classics"];
export const SORTS = {
  popular: "popularity DESC",
  rating: `${WEIGHTED_RATING} DESC`,
  newest: "release_date DESC",
  oldest: "release_date IS NULL, release_date ASC",
  title: "title COLLATE NOCASE ASC",
  watched: `(SELECT MAX(COALESCE(watched_on, substr(created_at, 1, 10))) FROM watches
    WHERE movie_id = movies.id) DESC`
};

const COLUMNS = `id, title, original_title AS originalTitle, overview, release_date AS releaseDate, language,
  poster, vote_average AS voteAverage, vote_count AS voteCount, runtime`;

function decorate(database, movies) {
  const genres = database.prepare(`
    SELECT genres.name FROM movie_genres JOIN genres ON genres.id = genre_id WHERE movie_id = ? ORDER BY genres.name
  `);
  const sources = database.prepare("SELECT source FROM availability WHERE movie_id = ?");
  const watches = database.prepare(`
    SELECT person, watched_on AS watchedOn, rating, comment, added_by AS addedBy FROM watches
    WHERE movie_id = ? ORDER BY person
  `);
  return movies.map((movie) => ({
    ...movie,
    voteAverage: Math.round(movie.voteAverage * 10) / 10,
    genres: genres.all(movie.id).map(({ name }) => name),
    sources: sources.all(movie.id).map(({ source }) => source),
    watches: watches.all(movie.id).map((watch) => ({ ...watch, tone: watch.comment ? tone(watch.comment) : null }))
  }));
}

// seen: "any", "nobody", "someone", "everyone", "by:<person>" or "not:<person>".
export function listMovies(database, { list, genre, source, seen, query, sort, page, now }) {
  const where = [];
  const values = [];
  const add = (sql, ...parameters) => {
    where.push(sql);
    values.push(...parameters);
  };
  if (list === "theatres") add("id IN (SELECT movie_id FROM availability WHERE source = 'theatres')");
  if (list === "new") add("release_date BETWEEN ? AND ?", daysBefore(now, NEW_DAYS), daysBefore(now, 0));
  if (list === "classics") {
    add(`release_date <= ? AND vote_count >= 500 AND ${WEIGHTED_RATING} >= 7`, classicLimit(now));
  }
  if (genre !== null) add("id IN (SELECT movie_id FROM movie_genres WHERE genre_id = ?)", genre);
  if (source !== null) add("id IN (SELECT movie_id FROM availability WHERE source = ?)", source);
  if (seen === "nobody") add("id NOT IN (SELECT movie_id FROM watches)");
  if (seen === "someone") add("id IN (SELECT movie_id FROM watches)");
  if (seen === "everyone") add("(SELECT COUNT(*) FROM watches WHERE movie_id = movies.id) = ?", PEOPLE.length);
  if (seen.startsWith("by:")) add("id IN (SELECT movie_id FROM watches WHERE person = ?)", seen.slice(3));
  if (seen.startsWith("not:")) add("id NOT IN (SELECT movie_id FROM watches WHERE person = ?)", seen.slice(4));
  if (query) {
    const like = `%${query.replace(/[\\%_]/g, "\\$&")}%`;
    add(`(title LIKE ? ESCAPE '\\' OR original_title LIKE ? ESCAPE '\\' OR id IN (
      SELECT movie_id FROM movie_features WHERE kind IN ('director', 'cast') AND name LIKE ? ESCAPE '\\'))`,
    like, like, like);
  }
  const filter = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const total = database.prepare(`SELECT COUNT(*) AS count FROM movies ${filter}`).get(...values).count;
  const movies = database.prepare(`
    SELECT ${COLUMNS} FROM movies ${filter} ORDER BY ${SORTS[sort]}, id LIMIT ? OFFSET ?
  `).all(...values, PAGE_SIZE, (page - 1) * PAGE_SIZE);
  return { movies: decorate(database, movies), total, page, pages: Math.ceil(total / PAGE_SIZE) };
}

export function getMovies(database, ids) {
  const one = database.prepare(`SELECT ${COLUMNS} FROM movies WHERE id = ?`);
  return decorate(database, ids.map((id) => one.get(id)).filter(Boolean));
}

export function getMovie(database, id) {
  const [movie] = getMovies(database, [id]);
  if (!movie) return null;
  const features = database.prepare(`
    SELECT kind, name FROM movie_features WHERE movie_id = ? ORDER BY kind, position
  `).all(id);
  const names = (kind) => features.filter((feature) => feature.kind === kind).map(({ name }) => name);
  return { ...movie, directors: names("director"), cast: names("cast"), keywords: names("keyword") };
}
