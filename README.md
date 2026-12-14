# homelab-movies

Movies to watch and movies seen, for a household: browse what is in theatres and on streaming in
Canada, say who has seen what, rate it, and get suggestions. Plain Node 24, SQLite, no framework.

## What it does

- **Discover**: all movies, in theatres, new (last 4 months) and classics (25 years or older, well
  rated), filtered by category, by where to watch (theatres, Netflix, Crave, Prime Video, Disney+),
  and by seen or not seen, for one person or both. A title the catalogue does not have can be
  searched on TMDB.
- **Watched**: each person marks a movie as seen, for themselves or for both, then gives their own
  rating from 1 to 5 stars and a comment.
- **Suggestions**: for one person or for both, with the reason.

There are two people, "User 1" and "User 2" until they change their name with the button in the
header. The names are stored in SQLite, not in the code. `PEOPLE` links them to certificates. Each
person changes only what is theirs, and the server checks it: nobody rates, comments or renames for
the other one, says the other one saw a movie alone, or takes a movie off the other one's list,
except to undo a mark they added themselves. Anybody else with a certificate can only look.

## Suggestions

Point scoring, no trained model (`src/recommend.js`). Every movie seen gives points, for or
against, to its director, cast, keywords, genres and decade; other movies collect the points of
what they share with it. Rare things count more than common ones. A word list in English and French
(`src/sentiment.js`) reads the tone of the comment: it moves the rating by up to half a star, and a
name or theme mentioned in the comment counts double. For two people, the less happy one counts as
much as the average.

Recent movies count more: one seen two years ago counts half as much as one seen today, and never
less than a third. A director or main actor already in the list moves the next movie with the same
person down, so that one name does not fill it. **Not interested** hides a movie from the person's
own suggestions and from the ones for both; it changes nothing for the other person, and the list of
hidden movies at the top of the suggestions brings it back.

## Movie data

Titles, ratings and posters come from [TMDB](https://www.themoviedb.org), streaming availability
from [JustWatch](https://www.justwatch.com) through TMDB. This product uses the TMDB API but is not
endorsed or certified by TMDB. Their terms to keep in mind when changing the code: non-commercial
use, the notice and logo stay on the page, nothing cached for more than 6 months, no use of the data
for machine learning.

The app updates the lists once a day (`src/sync.js`), then loads the cast and keywords of new movies
little by little. The very first time, the lists take a few minutes and the details about an hour.

## Run it

```sh
npm ci
TMDB_TOKEN=... DEV_IDENTITY=admin:alice PEOPLE=alice,bob npm start   # http://localhost:8080
npm test                                                             # no network, no token
```

| Variable | Meaning |
| --- | --- |
| `TMDB_TOKEN` | TMDB "API Read Access Token". Without it the app runs but the catalogue is not updated. |
| `PEOPLE` | Certificate names of user 1 and user 2, in that order: `alice,bob` |
| `DB_PATH` | SQLite file (`data/movies.sqlite`) |
| `POSTER_CACHE_DIR` | Poster cache, up to 400 MB and 5 months per poster; can be deleted at any time |
| `METRICS_PORT` | Serve `/metrics` on its own port |
| `IDENTITY_REQUIRED`, `DEV_IDENTITY` | Sign-in by certificate, see `src/identity.js` |

`src/identity.js` and `tracing.mjs` are the same files in every homelab app: change them everywhere.
