const $ = (id) => document.getElementById(id);
const VIEWS = ["discover", "foryou", "watched"];
const LISTS = [["all", "All"], ["theatres", "In theatres"], ["new", "New"], ["classics", "Classics"]];
const TONES = { positive: "sounds positive", negative: "sounds negative", neutral: null };

let me = null; // me.person: "user1" or "user2"; null can only look
let people = [];
let sources = new Map();
let view = "discover";
let page = 1;
let online = false; // showing results from TMDB's own search
let loading = 0; // number of the latest request: answers to older ones are ignored
let showingHidden = false; // in the suggestions: the movies I am not interested in
let current = null; // movie open in the dialog
let stars = null;
const state = { list: "all", audience: "everyone", watchedBy: "someone" };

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

const nameOf = (person) => people.find(({ id }) => id === person).name;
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
  const mark = make("span", "watch-mark", `${nameOf(watch.person)} ${watch.rating ? `${watch.rating}★` : "✓"}`);
  mark.title = `${nameOf(watch.person)}: seen${watch.rating ? `, ${watch.rating} of 5 stars` : ""}`;
  return mark;
}

function reasonText(movie) {
  return movie.reasons.map(({ person, liked, shared }) =>
    `${nameOf(person)} liked ${liked}: ${shared.join(", ")}`);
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

// "Not interested", under a suggestion. The place stays, with a way back.
function dismissible(movie) {
  const item = card(movie);
  const button = make("button", "dismiss", "Not interested");
  button.type = "button";
  button.setAttribute("aria-label", `Not interested in ${movie.title}`);
  button.addEventListener("click", async () => {
    if (!await dismiss(movie.id, true)) return;
    const gone = make("li", "dismissed");
    const undo = make("button", "button", "Undo");
    undo.type = "button";
    undo.addEventListener("click", async () => {
      if (await dismiss(movie.id, false)) gone.replaceWith(dismissible(movie));
    });
    gone.append(make("p", "", `${movie.title} will not be suggested to you again.`), undo);
    item.replaceWith(gone);
    undo.focus();
  });
  item.append(button);
  return item;
}

async function dismiss(id, hide) {
  showMessage($("page-error"), "");
  try {
    const { dismissed } = await request(`/api/movies/${id}/dismissal`, { method: hide ? "PUT" : "DELETE" });
    drawHidden(dismissed);
    return true;
  } catch (error) {
    showMessage($("page-error"), error.message);
    return false;
  }
}

function drawHidden(count) {
  $("hidden-movies").hidden = view !== "foryou" || (count === 0 && !showingHidden);
  $("show-hidden").textContent = showingHidden ? "Back to the suggestions"
    : `${count} ${count === 1 ? "movie" : "movies"} you are not interested in`;
}

async function showHidden() {
  const id = ++loading;
  try {
    const { movies } = await request("/api/dismissals");
    if (id !== loading) return;
    showingHidden = true;
    drawHidden(movies.length);
    $("result-count").textContent = "Not suggested to you.";
    $("grid").replaceChildren(...movies.map((movie) => {
      const item = card(movie);
      const button = make("button", "dismiss", "Suggest it again");
      button.type = "button";
      button.setAttribute("aria-label", `Suggest ${movie.title} again`);
      button.addEventListener("click", async () => {
        if (await dismiss(movie.id, false)) item.remove();
      });
      item.append(button);
      return item;
    }));
  } catch (error) {
    if (id === loading) showMessage($("page-error"), error.message);
  }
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
  showingHidden = false;
  if (!append) page = 1;
  $("more").disabled = true;
  showMessage($("page-error"), "");
  try {
    const data = await request(query());
    if (id !== loading) return;
    // Only in my own suggestions or ours: what the other person is offered is theirs to refuse.
    const mine = view === "foryou" && me.person && [me.person, "everyone"].includes(state.audience);
    const cards = data.movies.map(mine ? dismissible : card);
    drawHidden(data.dismissed ?? 0);
    if (append) $("grid").append(...cards);
    else $("grid").replaceChildren(...cards);
    $("more").hidden = view === "foryou" || data.page >= data.pages;
    if (data.movies.length === 0 && !append) $("result-count").textContent = emptyText();
    else if (view === "foryou") {
      $("result-count").textContent = data.basedOn
        ? `Based on ${data.basedOn} ${data.basedOn === 1 ? "viewing" : "viewings"}. Rate more movies to sharpen the list.`
        : "Best rated movies for now: the suggestions start with the first movie rated.";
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
  $("page-title").textContent = { discover: "Discover movies", foryou: "Movie suggestions", watched: "Movies we have seen" }[view];
  $("list-chips").hidden = view !== "discover";
  $("audience-chips").hidden = view !== "foryou";
  $("watched-chips").hidden = view !== "watched";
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
  const watchOf = (person) => current.watches.find((watch) => watch.person === person);
  const buttons = people.map(({ id, name }) => {
    const watch = watchOf(id);
    const button = make("button", "chip", `${watch ? "✓ " : ""}${name}`);
    button.type = "button";
    button.setAttribute("aria-pressed", String(Boolean(watch)));
    // For the other person: only a movie seen together, and only undoing my own mark.
    const refused = !me.person ? "Your certificate is not linked to one of the two people: you can only look."
      : id === me.person ? ""
        : watch ? (watch.addedBy === me.person ? "" : `Only ${name} can take it off their list.`)
          : watchOf(me.person) ? "" : `Only ${name} can say they saw it alone. Choose “Both” if you saw it together.`;
    button.disabled = Boolean(refused);
    button.title = refused;
    button.addEventListener("click", () => {
      if (id === me.person && watch && (watch.rating !== null || watch.comment) &&
          !confirm("Take this movie off your list? Your rating and comment are deleted.")) return;
      changeWatch([id], !watch);
    });
    return button;
  });
  if (me.person && current.watches.length === 0) {
    const both = make("button", "chip", "Both");
    both.type = "button";
    both.setAttribute("aria-pressed", "false");
    // Mine first: the other person can only be added to a movie I have seen too.
    both.addEventListener("click", () =>
      changeWatch(people.map(({ id }) => id).sort((a, b) => (b === me.person) - (a === me.person)), true));
    buttons.push(both);
  }
  $("seen-chips").replaceChildren(...buttons);

  $("other-reviews").replaceChildren(...current.watches.filter(({ person }) => person !== me.person).map((watch) => {
    const box = make("div", "review");
    const facts = [watch.watchedOn ? `seen ${dateText(watch.watchedOn)}` : "seen", watch.tone && TONES[watch.tone]].filter(Boolean);
    const line = make("p", "", `${nameOf(watch.person)} `);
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
  $("review").hidden = !me.person;
  if (!me.person) return;
  $("review-heading").textContent = `Rating by ${nameOf(me.person)}`;
  const mine = current.watches.find(({ person }) => person === me.person);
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
$("show-hidden").addEventListener("click", () => (showingHidden ? load() : showHidden()));

const watchUrl = (id, person) => `/api/movies/${id}/watches/${person}`;
const review = () => ({ watchedOn: $("watched-on").value || null, rating: stars, comment: $("comment").value });

function changeWatch(persons, seen) {
  const own = review();
  return send(async (id) => {
    let movie = null;
    for (const person of persons) {
      const body = person === me.person ? own : { watchedOn: own.watchedOn };
      ({ movie } = await request(watchUrl(id, person), seen ? { method: "PUT", body } : { method: "DELETE" }));
    }
    return movie;
  }, () => {
    if (persons.includes(me.person)) fillReview();
  });
}

$("review").addEventListener("submit", (event) => {
  event.preventDefault();
  const body = review();
  send(async (id) => (await request(watchUrl(id, me.person), { method: "PUT", body })).movie, () => {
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
  state.audience = me.person ?? "everyone";
  chips($("list-chips"), LISTS, state.list, (value) => { state.list = value; load(); });
  drawNames();
  showView();
}

// Everything that shows the two names, outside the list and the movie.
function drawNames() {
  options($("seen"), [
    ["any", "Seen or not"],
    ...people.flatMap(({ id, name }) => [[`not:${id}`, `Not seen by ${name}`], [`by:${id}`, `Seen by ${name}`]]),
    ["nobody", "Not seen by anyone"],
    ["everyone", "Seen by both"]
  ]);
  chips($("audience-chips"), [...people.map(({ id, name }) => [id, `For ${name}`]), ["everyone", "For both"]],
    state.audience, (value) => { state.audience = value; load(); });
  chips($("watched-chips"), [["someone", "Anyone"], ...people.map(({ id, name }) => [`by:${id}`, name]), ["everyone", "Both"]],
    state.watchedBy, (value) => { state.watchedBy = value; load(); });
  $("edit-name").hidden = !me.person;
  if (me.person) $("edit-name").textContent = `${nameOf(me.person)} ✎`;
}

$("edit-name").addEventListener("click", () => {
  $("name").value = nameOf(me.person);
  showMessage($("name-error"), "");
  $("names").showModal();
  $("name").select();
});
$("names-cancel").addEventListener("click", () => $("names").close());
$("names-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    ({ people } = await request(`/api/people/${me.person}`, { method: "PUT", body: { name: $("name").value } }));
    $("names").close();
    drawNames();
    load();
  } catch (error) {
    showMessage($("name-error"), error.message);
  }
});

start();
