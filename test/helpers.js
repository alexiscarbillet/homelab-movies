import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/app.js";
import { createTmdb } from "../src/tmdb.js";
import { createFakeTmdb } from "./fake-tmdb.js";

// Traefik's passTLSClientCert header (src/identity.js); a device certificate has no OU.
const CERT_HEADER = "X-Forwarded-Tls-Client-Cert-Info";
export const personal = (role, name) => encodeURIComponent(`Subject="OU=${role},CN=${name}"`);
export const device = (name) => encodeURIComponent(`Subject="CN=${name}"`);
export const NOW = "2026-12-13T12:00:00.000Z";

export function closeServer(server) {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
    server.closeAllConnections();
  });
}

export async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${server.address().port}`;
}

// The app with a full catalogue from the fake TMDB, unless `synced` is false.
export async function startApp(t, { env = {}, token = "test-token", synced = true, fake = createFakeTmdb() } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "movies-"));
  const clock = { now: new Date(NOW) };
  const tmdb = createTmdb({ token, fetchImpl: fake.fetch, pauseMs: 0, retryMs: 1 });
  const server = createApp({
    dbPath: join(directory, "movies.sqlite"),
    env: { IDENTITY_REQUIRED: "true", PEOPLE: "alice,bob", ...env },
    tmdb,
    clock: () => clock.now,
    syncOptions: { detailsPauseMs: 0, log: () => {} }
  });
  t.after(async () => {
    await closeServer(server);
    await rm(directory, { recursive: true, force: true });
  });
  const base = await listen(server);
  if (synced) await server.sync.idle();
  return {
    server, base, clock, fake, tmdb,
    alice: as(base, personal("admin", "alice")),
    bob: as(base, personal("member", "bob"))
  };
}

export function as(base, certificate) {
  return async (path, { method = "GET", body, action = true } = {}) => {
    const headers = certificate ? { [CERT_HEADER]: certificate } : {};
    if (method !== "GET" && action) headers["X-Movies-Action"] = "1";
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const response = await fetch(`${base}${path}`, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body)
    });
    const type = response.headers.get("content-type") ?? "";
    return { status: response.status, body: type.includes("json") ? await response.json() : await response.text() };
  };
}

export const titles = ({ body }) => body.movies.map(({ title }) => title);
