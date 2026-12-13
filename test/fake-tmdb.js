// Stand-in for the TMDB API and its image server: answers from the list of movies below.

const PEOPLE = {
  scott: "Ridley Scott", villeneuve: "Denis Villeneuve", nolan: "Christopher Nolan", ephron: "Nora Ephron"
};

// id, title, date, genres, director, keywords, votes, average, providers (0 = in theatres)
const MOVIES = [
  [1, "Alien", "1979-05-25", [878, 27], "scott", ["space", "android", "monster"], 14000, 8.2, [337]],
  [2, "Blade Runner", "1982-06-25", [878, 18], "scott", ["android", "dystopia"], 13000, 7.9, [8]],
  [3, "Prometheus", "2012-05-30", [878, 12], "scott", ["space", "android"], 12000, 6.6, [337]],
  [4, "Arrival", "2016-11-10", [878, 18], "villeneuve", ["space", "language"], 17000, 7.6, [230]],
  [5, "You've Got Mail", "1998-12-18", [10749, 35], "ephron", ["bookshop", "email"], 4500, 6.7, [8, 1796]],
  [6, "Sleepless in Seattle", "1993-06-24", [10749, 35], "ephron", ["radio", "christmas"], 2600, 6.6, [119]],
  [7, "Interstellar", "2014-11-05", [878, 12], "nolan", ["space", "wormhole"], 36000, 8.4, [119, 230]],
  [8, "Brand New Comedy", "2026-12-04", [35], "ephron", ["christmas"], 60, 6.4, [0]],
  [9, "Obscure Thing", "2020-01-01", [18], "nolan", ["bookshop"], 12, 9.9, [8]]
];
export const GENRES = [
  { id: 878, name: "Science Fiction" }, { id: 27, name: "Horror" }, { id: 18, name: "Drama" },
  { id: 12, name: "Adventure" }, { id: 10749, name: "Romance" }, { id: 35, name: "Comedy" }
];
// Only TMDB's own search knows this one.
const HIDDEN = [50, "Unknown Gem", "2001-03-04", [18], "nolan", ["chess"], 20, 7, []];

function summary([id, title, date, genres, , , votes, average]) {
  return {
    id, title, original_title: title, overview: `About ${title}.`, release_date: date, original_language: "en",
    poster_path: `/poster${String(id).padStart(4, "0")}.jpg`, popularity: votes / 100, vote_average: average,
    vote_count: votes, genre_ids: genres, adult: false
  };
}

const json = (value, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });

// `broken` is a function(url) -> Response or undefined, to make some requests fail.
export function createFakeTmdb() {
  const fake = { calls: [], broken: () => undefined };
  fake.fetch = async (input, options = {}) => {
    const url = new URL(input);
    fake.calls.push({ url, options });
    const failure = fake.broken(url);
    if (failure) return failure;
    if (url.hostname === "image.tmdb.org") return new Response(new Uint8Array([1, 2, 3]));
    const params = url.searchParams;
    const path = url.pathname.replace("/3", "");
    const results = (movies) => json({ page: 1, total_pages: 1, results: movies.map(summary) });
    if (path === "/genre/movie/list") return json({ genres: GENRES });
    if (path === "/watch/providers/movie") {
      return json({ results: [
        { provider_id: 8, provider_name: "Netflix" }, { provider_id: 1796, provider_name: "Netflix Standard with Ads" },
        { provider_id: 230, provider_name: "Crave" }, { provider_id: 119, provider_name: "Amazon Prime Video" },
        { provider_id: 337, provider_name: "Disney Plus" }, { provider_id: 999, provider_name: "Other" }
      ] });
    }
    if (path === "/movie/now_playing") return results(MOVIES.filter((movie) => movie[8].includes(0)));
    if (path === "/search/movie") {
      const text = params.get("query").toLowerCase();
      return results([...MOVIES, HIDDEN].filter((movie) => movie[1].toLowerCase().includes(text)));
    }
    if (path === "/discover/movie") {
      const providers = params.get("with_watch_providers")?.split("|").map(Number);
      return results(MOVIES.filter((movie) => (!providers || movie[8].some((id) => providers.includes(id))) &&
        (!params.has("vote_count.gte") || movie[6] >= Number(params.get("vote_count.gte")))));
    }
    const movie = [...MOVIES, HIDDEN].find(([id]) => path === `/movie/${id}`);
    if (!movie) return json({ status_message: "not found" }, 404);
    const { genre_ids: ids, ...details } = summary(movie);
    return json({
      ...details, runtime: 120, genres: GENRES.filter(({ id }) => ids.includes(id)),
      credits: { crew: [{ job: "Director", name: PEOPLE[movie[4]] }, { job: "Writer", name: "Someone" }], cast: [{ name: `Star of ${movie[1]}` }] },
      keywords: { keywords: movie[5].map((name) => ({ name })) }
    });
  };
  return fake;
}
