import test from "node:test";
import assert from "node:assert/strict";
import { buildApp } from "../app.js";
import { resetJoinCodeBudgetForTests } from "../lib/joinCodeBudget.js";

test("repeated GPX preview requests from one user are throttled, other users are not", async () => {
  const app = buildApp();
  await app.ready();
  const tokenFor = (sub: string) => app.jwt.sign({ sub, teamIds: ["team-1"], roomRoles: {} });
  const call = (sub: string) =>
    app.inject({
      method: "POST",
      url: "/activity-history/gpx",
      headers: { authorization: `Bearer ${tokenFor(sub)}` },
      payload: {}
    });

  for (let i = 0; i < 10; i += 1) {
    assert.notEqual((await call("user-a")).statusCode, 429);
  }
  const limited = await call("user-a");
  assert.equal(limited.statusCode, 429);
  assert.ok(Number(limited.headers["retry-after"]) >= 1);
  assert.notEqual((await call("user-b")).statusCode, 429);
  await app.close();
});

test("routes outside the limited set are not throttled", async () => {
  const app = buildApp();
  await app.ready();
  for (let i = 0; i < 50; i += 1) {
    const res = await app.inject({ method: "GET", url: "/health/live" });
    assert.equal(res.statusCode, 200);
  }
  await app.close();
});

test("repeated room code attempts are throttled per user and per client address", async () => {
  const app = buildApp();
  await app.ready();
  // Postgres runs keep the shared code budget between runs.
  await resetJoinCodeBudgetForTests();
  const tokenFor = (sub: string) => app.jwt.sign({ sub, teamIds: ["team-1"], roomRoles: {} });
  const call = (sub: string) =>
    app.inject({
      method: "POST",
      url: "/race-rooms/join-by-code",
      headers: { authorization: `Bearer ${tokenFor(sub)}` },
      payload: { roomCode: "000000" }
    });

  for (let i = 0; i < 10; i += 1) {
    assert.equal((await call("user-a")).statusCode, 404);
  }
  const limited = await call("user-a");
  assert.equal(limited.statusCode, 429);
  assert.ok(Number(limited.headers["retry-after"]) >= 1);

  // Fresh accounts from the same address share one budget (10 used above + 20 more).
  for (let i = 0; i < 20; i += 1) {
    assert.equal((await call(`fresh-${i}`)).statusCode, 404);
  }
  assert.equal((await call("fresh-final")).statusCode, 429);
  await app.close();
});

test("pacing estimates: computing and attaching are each capped at 20 an hour per user", async () => {
  const app = buildApp();
  await app.ready();
  const tokenFor = (sub: string) => app.jwt.sign({ sub, teamIds: ["team-1"], roomRoles: {} });
  const compute = (sub: string) =>
    app.inject({
      method: "POST",
      url: "/pacing-estimates",
      headers: { authorization: `Bearer ${tokenFor(sub)}` },
      payload: {}
    });
  // Different rooms share one budget: the limit is per user, not per race.
  const attach = (sub: string, i: number) =>
    app.inject({
      method: "PUT",
      url: `/race-rooms/room-${i}/pacing-estimate`,
      headers: { authorization: `Bearer ${tokenFor(sub)}` },
      payload: { pacingEstimateId: "est-1" }
    });

  for (let i = 0; i < 20; i += 1) {
    assert.equal((await compute("user-a")).statusCode, 400);
    assert.equal((await attach("user-a", i)).statusCode, 404);
  }
  const computeLimited = await compute("user-a");
  assert.equal(computeLimited.statusCode, 429);
  // About an hour, not a minute.
  assert.ok(Number(computeLimited.headers["retry-after"]) > 60 * 59);
  assert.equal((await attach("user-a", 20)).statusCode, 429);
  assert.equal((await compute("user-b")).statusCode, 400);
  assert.equal((await attach("user-b", 0)).statusCode, 404);
  await app.close();
});

test("enforceRateLimit: a check that does not count refuses only a spent budget, after beforeReply", async () => {
  const app = buildApp();
  let released = 0;
  app.post("/__test/conditional-limit", async (request, reply) => {
    const count = (request.body as { count?: boolean } | undefined)?.count ?? true;
    const allowed = await app.enforceRateLimit(request, reply, "unpaidCourseSave", {
      count,
      beforeReply: async () => {
        released += 1;
      }
    });
    return allowed ? reply.send({ ok: true }) : reply;
  });
  await app.ready();
  const tokenFor = (sub: string) => app.jwt.sign({ sub, teamIds: ["team-1"], roomRoles: {} });
  const call = (sub: string, count: boolean) =>
    app.inject({
      method: "POST",
      url: "/__test/conditional-limit",
      headers: { authorization: `Bearer ${tokenFor(sub)}` },
      payload: { count }
    });

  // Checks alone never spend the budget (10 an hour).
  for (let i = 0; i < 15; i += 1) {
    assert.equal((await call("user-a", false)).statusCode, 200);
  }
  for (let i = 0; i < 10; i += 1) {
    assert.equal((await call("user-a", true)).statusCode, 200);
  }
  assert.equal(released, 0);
  const checked = await call("user-a", false);
  assert.equal(checked.statusCode, 429);
  assert.deepEqual(checked.json(), { error: "Too many requests" });
  assert.ok(Number(checked.headers["retry-after"]) > 60 * 59);
  assert.equal(released, 1, "beforeReply ran before the 429");
  assert.equal((await call("user-a", true)).statusCode, 429);
  assert.equal(released, 2);
  assert.equal((await call("user-b", false)).statusCode, 200);
  await app.close();
});

test("behind the platform edge, each caller's address named by CLIENT_IP_HEADER gets its own budget", async (t) => {
  const saved = process.env.CLIENT_IP_HEADER;
  process.env.CLIENT_IP_HEADER = "x-real-ip";
  t.after(() => {
    if (saved === undefined) delete process.env.CLIENT_IP_HEADER;
    else process.env.CLIENT_IP_HEADER = saved;
  });
  const app = buildApp();
  t.after(() => app.close());
  await app.ready();
  const edge = "100.64.0.2";
  const send = (caller: string) =>
    app.inject({
      method: "POST",
      url: "/billing/stripe",
      remoteAddress: edge,
      headers: { "content-type": "application/json", "x-real-ip": caller },
      payload: "{}"
    });
  for (let i = 0; i < 300; i++) {
    assert.notEqual((await send("203.0.113.9")).statusCode, 429);
  }
  assert.equal((await send("203.0.113.9")).statusCode, 429);
  assert.notEqual((await send("198.51.100.7")).statusCode, 429);

  const preview = (caller: string) =>
    app.inject({ method: "GET", url: "/race-rooms/join-preview/123456", remoteAddress: edge, headers: { "x-real-ip": caller } });
  for (let i = 0; i < 20; i++) await preview("203.0.113.10");
  assert.equal((await preview("203.0.113.10")).statusCode, 429);
  assert.notEqual((await preview("198.51.100.8")).statusCode, 429);
});

test("without CLIENT_IP_HEADER, or with a repeated or listed value, the socket address is the caller", async () => {
  const { clientIp } = await import("../lib/clientIp.js");
  const request = (headers: Record<string, string | string[]>) => ({ ip: "100.64.0.2", headers });
  assert.equal(clientIp(request({ "x-real-ip": "203.0.113.9" }), {}), "100.64.0.2");
  const env = { CLIENT_IP_HEADER: "X-Real-IP" };
  assert.equal(clientIp(request({ "x-real-ip": "203.0.113.9" }), env), "203.0.113.9");
  assert.equal(clientIp(request({ "x-real-ip": "203.0.113.9, 10.0.0.1" }), env), "100.64.0.2");
  assert.equal(clientIp(request({ "x-real-ip": ["203.0.113.9", "10.0.0.1"] }), env), "100.64.0.2");
  assert.equal(clientIp(request({}), env), "100.64.0.2");
});
