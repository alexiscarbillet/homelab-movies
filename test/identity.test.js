import assert from "node:assert/strict";
import test from "node:test";
import { createMetricsServer } from "../src/app.js";
import { resetAuthzMetrics } from "../src/identity.js";
import { as, closeServer, device, listen, personal, startApp } from "./helpers.js";

test("admin and member use the app alike; only the admin updates the catalogue by hand", async (t) => {
  resetAuthzMetrics();
  const { alice, bob } = await startApp(t);
  assert.deepEqual((await alice("/api/me")).body.user, { username: "alice", role: "admin" });
  const { user, people } = (await bob("/api/me")).body;
  assert.deepEqual(user, { username: "bob", role: "member" });
  assert.deepEqual(people, [{ username: "alice", name: "Alice" }, { username: "bob", name: "Bob" }]);

  const refused = await bob("/api/sync", { method: "POST" });
  assert.equal(refused.status, 403);
  assert.equal((await alice("/api/sync", { method: "POST" })).status, 202);
  const metrics = (await alice("/metrics")).body;
  assert.match(metrics, /homelab_authz_denied_total\{reason="forbidden",action="catalog.sync",user="bob",role="member"\} 1/);
});

test("a person is added at their first visit", async (t) => {
  const { base, alice } = await startApp(t, { env: { PEOPLE: "" }, synced: false });
  assert.deepEqual((await alice("/api/me")).body.people.map(({ username }) => username), ["alice"]);
  await as(base, personal("member", "carol"))("/api/me");
  assert.deepEqual((await alice("/api/me")).body.people.map(({ username }) => username), ["alice", "carol"]);
});

test("no personal certificate: 401 on the API, the page still loads", async (t) => {
  resetAuthzMetrics();
  const { base } = await startApp(t, { synced: false });
  for (const call of [as(base, null), as(base, device("phone"))]) {
    const refused = await call("/api/movies");
    assert.equal(refused.status, 401);
    assert.equal(refused.body.error, "Open this page with your personal lab certificate.");
    assert.equal((await call("/api/movies/1/watches/alice", { method: "DELETE" })).status, 401);
    assert.equal((await call("/")).status, 200);
  }
  const metrics = (await as(base, null)("/metrics")).body;
  assert.match(metrics, /homelab_authz_denied_total\{reason="unauthenticated",action="movies.api",user="",role=""\} 4/);
});

test("DEV_IDENTITY stands in for the certificate only outside the cluster", async (t) => {
  const local = await startApp(t, { env: { IDENTITY_REQUIRED: "", DEV_IDENTITY: "member:bob" }, synced: false });
  assert.equal((await as(local.base, null)("/api/me")).body.user.username, "bob");
  const cluster = await startApp(t, { env: { DEV_IDENTITY: "member:bob" }, synced: false });
  assert.equal((await as(cluster.base, null)("/api/me")).status, 401);
});

test("with METRICS_PORT, /metrics is served only by the metrics server", async (t) => {
  const { server, alice } = await startApp(t, { env: { METRICS_PORT: "9464" }, synced: false });
  const metricsServer = createMetricsServer(server);
  t.after(() => closeServer(metricsServer));
  const metricsBase = await listen(metricsServer);
  assert.equal((await alice("/metrics")).status, 404);
  const scraped = await fetch(`${metricsBase}/metrics`);
  assert.equal(scraped.status, 200);
  const text = await scraped.text();
  assert.match(text, /^homelab_movies_db_up 1$/m);
  assert.match(text, /# TYPE homelab_authz_denied_total counter/);
  assert.equal((await fetch(`${metricsBase}/api/me`)).status, 404);
});
