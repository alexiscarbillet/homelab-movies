const $ = (id) => document.getElementById(id);
const VIEWS = ["discover", "foryou", "watched"];
const LISTS = [["all", "All"], ["theatres", "In theatres"], ["new", "New"], ["classics", "Classics"]];
const TONES = { positive: "sounds positive", negative: "sounds negative", neutral: null };

let me = null;
let people = [];
let sources = new Map();
let view = "discover";
let page = 1;
let online = false; // showing results from TMDB's own search
let loading = 0; // number of the latest request: answers to older ones are ignored
let current = null; // movie open in the dialog
let stars = null;
const state = { list: "all", audience: "me", watchedBy: "someone" };

async function request(path, { method = "GET", body } = {}) {
  const response = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: {
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...(method === "GET" ? {} : { "X-Movies-Action": "1" })
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const isJson = response.headers.get("content-type")?.includes("application/json");
  const data = isJson ? await response.json() : null;
  if (!response.ok) throw new Error(data?.error ?? `Request failed (${response.status}).`);
  return data;
}

function make(tag, className = "", text = "") {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text) element.textContent = text;
  return element;
}

function showMessage(element, text) {
  element.textContent = text;
  element.hidden = !text;
}

const nameOf = (username) => username === me.username ? "You" : people.find((person) => person.username === username)?.name ?? username;
const others = () => people.filter(({ username }) => username !== me.username);
const everyone = () => people.length === 2 ? "Both of you" : "All of you";
const year = (movie) => movie.releaseDate?.slice(0, 4) ?? "";
const starText = (rating) => "★".repeat(rating) + "☆".repeat(5 - rating);
const joinNames = (names) => new Intl.ListFormat("en", { type: "conjunction" }).format(names);
const dateText = (value) => new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeZone: "UTC" }).format(new Date(`${value}T12:00:00Z`));

function today() {
  const now = new Date();
  return new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}

function poster(movie) {
  if (movie.poster) {
    const image = make("img");
    image.src = `/posters/${movie.poster}`;
    image.alt = "";
    image.loading = "lazy";
    image.addEventListener("error", () => image.replaceWith(make("span", "no-poster", movie.title)), { once: true });
    return image;
  }
  return make("span", "no-poster", movie.title);
}

function chips(container, options, selected, choose) {
  container.replaceChildren(...options.map(([value, label]) => {
    const button = make("button", "chip", label);
    button.type = "button";
    button.setAttribute("aria-pressed", String(value === selected));
    button.addEventListener("click", () => {
      for (const other of container.children) other.setAttribute("aria-pressed", String(other === button));
      choose(value);
    });
    return button;
  }));
}

function options(select, entries) {
  const value = select.value;
  select.replaceChildren(...entries.map(([key, label]) => new Option(label, key)));
  if (entries.some(([key]) => key === value)) select.value = value;
}

function watchMark(watch) {
  const mark = make("span", "watch-mark", `${nameOf(watch.username)} ${watch.rating ? `${watch.rating}★` : "✓"}`);
  mark.title = `${nameOf(watch.username)}: seen${watch.rating ? `, ${watch.rating} of 5 stars` : ""}`;
  return mark;
}

function reasonText(movie) {
  return movie.reasons.map(({ username, liked, shared }) =>
    `${username === me.username ? "You" : nameOf(username)} liked ${liked}: ${shared.join(", ")}`);
}

function card(movie) {
  const item = make("li");
  item.dataset.id = movie.id;
  const button = make("button", "card");
  button.type = "button";
  const frame = make("span", "poster");
  frame.append(poster(movie));
  button.append(frame, make("span", "card-title", movie.title));
  const facts = [year(movie), movie.voteCount >= 10 ? `TMDB ${movie.voteAverage.toFixed(1)}` : ""].filter(Boolean);
  button.append(make("span", "muted", facts.join(" · ")));
  if (movie.sources.length) {
    button.append(make("span", "card-sources", movie.sources.map((id) => sources.get(id)).join(" · ")));
  }
  if (movie.watches.length) {
    const marks = make("span", "watch-marks");
    marks.append(...movie.watches.map(watchMark));
    button.append(marks);
  }
  for (const reason of movie.reasons ? reasonText(movie) : []) button.append(make("span", "reason", reason));
  button.addEventListener("click", () => openMovie(movie));
  item.append(button);
  return item;
}

function query() {
  const params = new URLSearchParams();
  if ($("genre").value) params.set("genre", $("genre").value);
  if ($("source").value) params.set("source", $("source").value);
  if (view === "foryou") {
    params.set("for", state.audience);
    return `/api/recommendations?${params}`;
  }
  if ($("search").value.trim()) params.set("q", $("search").value.trim());
  if (view === "watched") {
    params.set("seen", state.watchedBy);
    params.set("sort", "watched");
  } else {
    params.set("list", state.list);
    params.set("seen", $("seen").value);
    params.set("sort", $("sort").value);
  }
  params.set("page", page);
  return `/api/movies?${params}`;
}

function emptyText() {
  if (view === "watched") return "Nothing here yet. Open a movie and say who has seen it.";
  if (view === "foryou") return "No suggestion with these filters.";
  return "No movie with these filters.";
}

async function load({ append = false } = {}) {
  const id = ++loading;
  online = false;
  if (!append) page = 1;
  $("more").disabled = true;
  showMessage($("page-error"), "");
  try {
    const data = await request(query());
    if (id !== loading) return;
    const cards = data.movies.map(card);
    if (append) $("grid").append(...cards);
    else $("grid").replaceChildren(...cards);
    $("more").hidden = view === "foryou" || data.page >= data.pages;
    if (data.movies.length === 0 && !append) $("result-count").textContent = emptyText();
    else if (view === "foryou") {
      $("result-count").textContent = data.basedOn
        ? `Based on ${data.basedOn} ${data.basedOn === 1 ? "viewing" : "viewings"}. Rate more movies to sharpen the list.`
        : "Best rated movies for now: rate a few you have seen to get your own suggestions.";
    } else $("result-count").textContent = `${data.total.toLocaleString()} ${data.total === 1 ? "movie" : "movies"}`;
    const text = $("search").value.trim();
    $("search-online").hidden = view !== "discover" || !text;
    $("search-online").textContent = `Not there? Search all of TMDB for “${text}”`;
  } catch (error) {
    if (id === loading) showMessage($("page-error"), error.message);
  } finally {
    if (id === loading) $("more").disabled = false;
  }
}

async function searchOnline() {
  const text = $("search").value.trim();
  if (!text) return;
  const id = ++loading;
  $("search-online").disabled = true;
  showMessage($("page-error"), "");
  try {
    const { movies } = await request("/api/search", { method: "POST", body: { query: text } });
    if (id !== loading) return;
    online = true;
    $("grid").replaceChildren(...movies.map(card));
    $("result-count").textContent = movies.length ? `From TMDB, without your filters: “${text}”` : `TMDB has no movie called “${text}”.`;
    $("more").hidden = true;
    $("search-online").hidden = true;
  } catch (error) {
    if (id === loading) showMessage($("page-error"), error.message);
  } finally {
    $("search-online").disabled = false;
  }
}

function showView() {
  const wanted = location.hash.slice(1);
  view = VIEWS.includes(wanted) ? wanted : "discover";
  for (const link of document.querySelectorAll("[data-view]")) {
    if (link.dataset.view === view) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  $("list-chips").hidden = view !== "discover";
  $("audience-chips").hidden = view !== "foryou" || people.length < 2;
  $("watched-chips").hidden = view !== "watched" || people.length < 2;
  $("seen-label").hidden = view !== "discover";
  $("sort-label").hidden = view !== "discover";
  load();
}

// The movie dialog

function drawStars() {
  $("stars").replaceChildren(...[1, 2, 3, 4, 5].map((value) => {
    const button = make("button", "star", stars !== null && value <= stars ? "★" : "☆");
    button.type = "button";
    button.setAttribute("aria-label", `${value} ${value === 1 ? "star" : "stars"}`);
    button.setAttribute("aria-pressed", String(value === stars));
    button.addEventListener("click", () => {
      stars = stars === value ? null : value;
      drawStars();
      $("stars").children[value - 1].focus();
    });
    return button;
  }));
}

function drawSeen() {
  const seen = new Set(current.watches.map(({ username }) => username));
  const ordered = [...people.filter(({ username }) => username === me.username), ...others()];
  const buttons = ordered.map(({ username }) => {
    const watch = current.watches.find((entry) => entry.username === username);
    const button = make("button", "chip", `${seen.has(username) ? "✓ " : ""}${nameOf(username)}`);
    button.type = "button";
    button.setAttribute("aria-pressed", String(seen.has(username)));
    const reviewed = watch && (watch.rating !== null || watch.comment);
    if (username !== me.username && reviewed) {
      button.disabled = true;
      button.title = "They rated it: only they can take it off their list.";
    }
    button.addEventListener("click", () => {
      if (username === me.username && reviewed &&
          !confirm("Take this movie off your list? Your rating and comment are deleted.")) return;
      changeWatch([username], !seen.has(username));
    });
    return button;
  });
  const missing = people.filter(({ username }) => !seen.has(username)).map(({ username }) => username);
  if (people.length > 1 && missing.length === people.length) {
    const both = make("button", "chip", everyone());
    both.type = "button";
    both.setAttribute("aria-pressed", "false");
    both.addEventListener("click", () => changeWatch(missing, true));
    buttons.push(both);
  }
  $("seen-chips").replaceChildren(...buttons);

  $("other-reviews").replaceChildren(...current.watches.filter(({ username }) => username !== me.username).map((watch) => {
    const box = make("div", "review");
    const facts = [watch.watchedOn ? `seen ${dateText(watch.watchedOn)}` : "seen", watch.tone && TONES[watch.tone]].filter(Boolean);
    const line = make("p", "", `${nameOf(watch.username)} `);
    if (watch.rating) {
      const rating = make("span", "stars-text", starText(watch.rating));
      rating.setAttribute("role", "img");
      rating.setAttribute("aria-label", `${watch.rating} of 5 stars`);
      line.append(rating, " ");
    }
    line.append(make("span", "muted", facts.join(" · ")));
    box.append(line);
    if (watch.comment) box.append(make("p", "comment", watch.comment));
    return box;
  }));
}

function fillReview() {
  const mine = current.watches.find(({ username }) => username === me.username);
  stars = mine?.rating ?? null;
  $("watched-on").value = mine?.watchedOn ?? "";
  $("watched-on").max = today();
  $("comment").value = mine?.comment ?? "";
  const tone = mine?.tone && TONES[mine.tone];
  $("review-status").textContent = tone ? `Your comment ${tone}.` : "";
  drawStars();
}

function drawMovie() {
  $("movie-title").textContent = current.title;
  $("movie-poster").replaceChildren(poster(current));
  $("movie-facts").textContent = [
    current.originalTitle !== current.title ? current.originalTitle : "",
    year(current),
    current.runtime ? `${Math.floor(current.runtime / 60)} h ${String(current.runtime % 60).padStart(2, "0")}` : "",
    current.genres.join(", "),
    current.voteCount ? `TMDB ${current.voteAverage.toFixed(1)} (${current.voteCount.toLocaleString()} votes)` : ""
  ].filter(Boolean).join(" · ");
  $("movie-sources").replaceChildren(...current.sources.map((id) => make("span", "source", sources.get(id))));
  $("movie-sources").hidden = current.sources.length === 0;
  $("movie-overview").textContent = current.overview || "No summary yet.";
  const rows = [["Director", current.directors], ["Cast", current.cast]].filter(([, names]) => names?.length);
  $("movie-people").replaceChildren(...rows.flatMap(([label, names]) => [make("dt", "", label), make("dd", "", joinNames(names))]));
  $("movie-link").href = `https://www.themoviedb.org/movie/${current.id}`;
  drawSeen();
}

async function openMovie(movie) {
  current = movie;
  showMessage($("movie-error"), "");
  drawMovie();
  fillReview();
  $("movie").showModal();
  $("movie").scrollTop = 0;
  try {
    const data = await request(`/api/movies/${movie.id}`);
    if (current?.id !== movie.id) return;
    current = data.movie;
    drawMovie();
  } catch (error) {
    if (current?.id === movie.id) showMessage($("movie-error"), error.message);
  }
}

function updateCard(movie) {
  const item = $("grid").querySelector(`[data-id="${movie.id}"]`);
  if (item) item.replaceWith(card({ ...movie, reasons: null }));
}

async function send(work, done) {
  const { id } = current;
  showMessage($("movie-error"), "");
  try {
    const movie = await work(id);
    changed = true;
    updateCard(movie);
    if (current?.id !== id) return;
    current = movie;
    drawSeen();
    done?.();
  } catch (error) {
    if (current?.id === id) showMessage($("movie-error"), error.message);
  }
}

let changed = false;

const watchUrl = (id, username) => `/api/movies/${id}/watches/${username}`;
const review = () => ({ watchedOn: $("watched-on").value || null, rating: stars, comment: $("comment").value });

function changeWatch(usernames, seen) {
  const own = review();
  return send(async (id) => {
    let movie = null;
    for (const username of usernames) {
      const body = username === me.username ? own : { watchedOn: own.watchedOn };
      ({ movie } = await request(watchUrl(id, username), seen ? { method: "PUT", body } : { method: "DELETE" }));
    }
    return movie;
  }, () => {
    if (usernames.includes(me.username)) fillReview();
  });
}

$("review").addEventListener("submit", (event) => {
  event.preventDefault();
  const body = review();
  send(async (id) => (await request(watchUrl(id, me.username), { method: "PUT", body })).movie, () => {
    fillReview();
    $("review-status").textContent = `Saved. ${$("review-status").textContent}`;
  });
});

$("today").addEventListener("click", () => { $("watched-on").value = today(); });
$("movie-close").addEventListener("click", () => $("movie").close());
$("movie").addEventListener("click", (event) => {
  if (event.target === $("movie")) $("movie").close();
});
$("movie").addEventListener("close", () => {
  current = null;
  // The lists depend on who has seen what, unless these are results from TMDB.
  if (changed && !online && view !== "discover") load();
  changed = false;
});

let typing = null;
$("search").addEventListener("input", () => {
  clearTimeout(typing);
  typing = setTimeout(() => {
    if (view === "foryou") location.hash = "discover";
    else load();
  }, 250);
});
$("search-form").addEventListener("submit", (event) => {
  event.preventDefault();
  clearTimeout(typing);
  if (view === "foryou") location.hash = "discover";
  else load();
});
$("search-online").addEventListener("click", searchOnline);
$("more").addEventListener("click", () => {
  page += 1;
  load({ append: true });
});
for (const id of ["genre", "source", "seen", "sort"]) $(id).addEventListener("change", () => load());
window.addEventListener("hashchange", showView);

function drawStatus({ catalog }) {
  const last = catalog.lastSync
    ? `updated ${new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(catalog.lastSync))}`
    : "not complete yet";
  const work = catalog.syncing ? ", updating now" : "";
  $("catalog-status").textContent = `${catalog.movies.toLocaleString()} movies in the catalogue, ${last}${work}.`;
  $("sync").hidden = me.role !== "admin" || !catalog.configured || catalog.syncing;
  showMessage($("notice"), !catalog.configured ? "The catalogue is not connected to TMDB yet: the access token is missing."
    : catalog.error === "token" ? "TMDB refused the access token: the catalogue is no longer updated."
      : catalog.movies === 0 ? "The catalogue is loading for the first time. This takes a few minutes." : "");
}

function drawMenus({ genres }) {
  options($("genre"), [["", "All"], ...genres.map(({ id, name }) => [String(id), name])]);
  options($("source"), [["", "Anywhere"], ...sources]);
}

async function refreshStatus() {
  try {
    const data = await request("/api/me");
    drawStatus(data);
    drawMenus(data);
    if (data.catalog.syncing) setTimeout(refreshStatus, 10000);
    if ($("grid").children.length === 0 && data.catalog.movies > 0) load();
  } catch {
    // Shown by the next action.
  }
}

$("sync").addEventListener("click", async () => {
  $("sync").hidden = true;
  try {
    await request("/api/sync", { method: "POST" });
    refreshStatus();
  } catch (error) {
    showMessage($("page-error"), error.message);
  }
});

async function start() {
  try {
    const data = await request("/api/me");
    me = data.user;
    people = data.people;
    sources = new Map(data.sources.map(({ id, label }) => [id, label]));
    drawMenus(data);
    drawStatus(data);
    if (data.catalog.syncing) setTimeout(refreshStatus, 10000);
  } catch (error) {
    showMessage($("page-error"), error.message);
    $("filters").hidden = true;
    return;
  }
  const both = people.length === 2 ? "both of you" : "all of you";
  options($("seen"), [
    ["any", "Seen or not"],
    [`not:${me.username}`, "Not seen by you"],
    [`by:${me.username}`, "Seen by you"],
    ...others().flatMap(({ username, name }) => [[`not:${username}`, `Not seen by ${name}`], [`by:${username}`, `Seen by ${name}`]]),
    ...(people.length > 1 ? [["nobody", "Not seen by anyone"], ["everyone", `Seen by ${both}`]] : [])
  ]);
  chips($("list-chips"), LISTS, state.list, (value) => { state.list = value; load(); });
  chips($("audience-chips"), [["me", "For you"], ["everyone", `For ${both}`]], state.audience,
    (value) => { state.audience = value; load(); });
  chips($("watched-chips"), [["someone", "Anyone"], [`by:${me.username}`, "You"],
    ...others().map(({ username, name }) => [`by:${username}`, name]), ["everyone", everyone()]], state.watchedBy,
  (value) => { state.watchedBy = value; load(); });
  showView();
}

start();
