// Client for the TMDB API (https://developer.themoviedb.org). Requests go out one at a time with a
// pause in between: TMDB allows about 40 per second and asks to respect 429.

import { setTimeout as delay } from "node:timers/promises";

const API = "https://api.themoviedb.org/3";
const IMAGES = "https://image.tmdb.org/t/p/w342";
const MAX_POSTER_BYTES = 3 * 1024 * 1024;

export const POSTER_FILE = /^[A-Za-z0-9]{8,64}\.(?:jpg|png)$/;

// kind: "token" (missing or refused), "not_found", "unavailable" (network, 429, 5xx, bad answer).
export class TmdbError extends Error {
  constructor(kind, message) {
    super(message);
    this.kind = kind;
  }
}

export function createTmdb({ token = "", fetchImpl = fetch, pauseMs = 100, retryMs = 2000 } = {}) {
  const requests = { ok: 0, error: 0 };
  let queue = Promise.resolve();
  let tokenRejected = false;
  const closing = new AbortController();
  const sleep = (ms) => delay(ms, undefined, { signal: closing.signal });
  const signal = () => AbortSignal.any([closing.signal, AbortSignal.timeout(15000)]);

  async function request(path, params) {
    const url = new URL(`${API}${path}`);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value));
    for (let attempt = 1; ; attempt += 1) {
      let response;
      try {
        // The token goes in a header, never in the URL: URLs end up in traces.
        response = await fetchImpl(url, {
          headers: { Accept: "application/json", Authorization: `Bearer ${token}` },
          redirect: "error",
          signal: signal()
        });
      } catch (error) {
        if (attempt < 3 && !closing.signal.aborted) {
          await sleep(retryMs * attempt);
          continue;
        }
        throw new TmdbError("unavailable", `TMDB did not answer: ${error.message}`);
      }
      if (response.ok) {
        tokenRejected = false;
        try {
          return await response.json();
        } catch {
          throw new TmdbError("unavailable", "TMDB sent an answer that is not JSON.");
        }
      }
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403) {
        tokenRejected = true;
        throw new TmdbError("token", "TMDB refused the access token.");
      }
      if (response.status === 404) throw new TmdbError("not_found", "TMDB does not know this movie.");
      if ((response.status === 429 || response.status >= 500) && attempt < 3) {
        const wait = Number(response.headers.get("retry-after"));
        await sleep(wait > 0 ? Math.min(wait, 30) * 1000 : retryMs * attempt);
        continue;
      }
      throw new TmdbError("unavailable", `TMDB returned HTTP ${response.status}.`);
    }
  }

  return {
    configured: Boolean(token),
    requests,
    get tokenRejected() {
      return tokenRejected;
    },
    get(path, params = {}) {
      if (!token) return Promise.reject(new TmdbError("token", "No TMDB access token is configured."));
      const result = queue.then(() => request(path, params));
      queue = result.then(
        () => { requests.ok += 1; return sleep(pauseMs); },
        () => { requests.error += 1; return sleep(pauseMs); }
      ).catch(() => {});
      return result;
    },
    // Ends the requests under way, so that the app can stop.
    close() {
      closing.abort();
    },
    // Posters need no token.
    async poster(file) {
      if (!POSTER_FILE.test(file)) throw new TmdbError("not_found", "Not a poster name.");
      let response;
      try {
        response = await fetchImpl(`${IMAGES}/${file}`, { redirect: "error", signal: signal() });
      } catch (error) {
        throw new TmdbError("unavailable", `The poster could not be loaded: ${error.message}`);
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new TmdbError(response.status === 404 ? "not_found" : "unavailable", `Poster: HTTP ${response.status}.`);
      }
      const body = Buffer.from(await response.arrayBuffer());
      if (body.length === 0 || body.length > MAX_POSTER_BYTES) {
        throw new TmdbError("unavailable", "The poster has an unexpected size.");
      }
      return body;
    }
  };
}
