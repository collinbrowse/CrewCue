import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey } from "jose";
import { buildApp } from "../app.js";

const AUDIENCE = "https://api.crewcue.test";
const KID = "test-key";

type KeyServer = { up: boolean; requests: number };

/** The API with Auth0 configured, pointed at a local signing-key endpoint the test can take down. */
async function withAuth0App(
  fn: (ctx: {
    app: FastifyInstance;
    keys: KeyServer;
    issuer: string;
    token: (options?: { key?: CryptoKey; kid?: string; expiresAt?: number }) => Promise<string>;
  }) => Promise<void>
): Promise<void> {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: KID, alg: "RS256", use: "sig" };
  const keys: KeyServer = { up: true, requests: 0 };
  const server = createServer((_request, response) => {
    keys.requests += 1;
    response.writeHead(keys.up ? 200 : 503, { "content-type": "application/json" });
    response.end(JSON.stringify(keys.up ? { keys: [jwk] } : { error: "unavailable" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  const saved = { issuer: process.env.AUTH0_ISSUER, audience: process.env.AUTH0_AUDIENCE };
  process.env.AUTH0_ISSUER = issuer;
  process.env.AUTH0_AUDIENCE = AUDIENCE;
  const app = buildApp();
  try {
    await app.ready();
    await fn({
      app,
      keys,
      issuer,
      token: ({ key = privateKey, kid = KID, expiresAt = Math.floor(Date.now() / 1000) + 7200 } = {}) =>
        new SignJWT({ teamIds: [], roomRoles: {} })
          .setProtectedHeader({ alg: "RS256", kid })
          .setSubject("auth0|runner")
          .setIssuer(issuer)
          .setAudience(AUDIENCE)
          .setExpirationTime(expiresAt)
          .sign(key)
    });
  } finally {
    await app.close();
    if (saved.issuer === undefined) delete process.env.AUTH0_ISSUER;
    else process.env.AUTH0_ISSUER = saved.issuer;
    if (saved.audience === undefined) delete process.env.AUTH0_AUDIENCE;
    else process.env.AUTH0_AUDIENCE = saved.audience;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function mine(app: FastifyInstance, token: string) {
  return app.inject({ method: "GET", url: "/race-rooms/mine", headers: { authorization: `Bearer ${token}` } });
}

test("a runner's valid session is not refused when Auth0's keys can't be read after an API start", async () => {
  await withAuth0App(async ({ app, keys, token }) => {
    const bearer = await token();
    keys.up = false;

    // The phone answers any 401 by signing out and wiping its queued pings, so this must not be one.
    const pings = await app.inject({
      method: "POST",
      url: "/race-rooms/some-room/pings/batch",
      headers: { authorization: `Bearer ${bearer}` },
      payload: { pings: [] }
    });
    assert.equal(pings.statusCode, 503, pings.body);
    assert.equal(pings.json().code, "auth_keys_unavailable");

    keys.up = true;
    assert.equal((await mine(app, bearer)).statusCode, 200);
  });
});

test("a session that worked is not refused when the ten-minute key refresh fails mid-race", async (t: TestContext) => {
  await withAuth0App(async ({ app, keys, token }) => {
    const bearer = await token();
    assert.equal((await mine(app, bearer)).statusCode, 200);
    const before = keys.requests;

    t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 11 * 60 * 1000 });
    keys.up = false;
    const during = await mine(app, bearer);
    assert.ok(keys.requests > before, "the keys were fetched again");
    assert.equal(during.statusCode, 503, during.body);

    keys.up = true;
    assert.equal((await mine(app, bearer)).statusCode, 200);
  });
});

test("a bad token is still 401, and a signed-out request never waits on the keys", async () => {
  await withAuth0App(async ({ app, keys, issuer, token }) => {
    const other = await generateKeyPair("RS256");
    const wrongAlgorithm = await new SignJWT({ teamIds: [], roomRoles: {} })
      .setProtectedHeader({ alg: "HS256", kid: KID })
      .setSubject("auth0|runner")
      .setIssuer(issuer)
      .setAudience(AUDIENCE)
      .setExpirationTime("2h")
      .sign(new TextEncoder().encode("a-shared-secret-of-enough-length"));
    const bad = {
      expired: await token({ expiresAt: Math.floor(Date.now() / 1000) - 60 }),
      "signed by another key": await token({ key: other.privateKey }),
      "unknown key id": await token({ kid: "someone-else" }),
      "wrong algorithm": wrongAlgorithm,
      garbage: "not-a-jwt"
    };
    for (const [label, bearer] of Object.entries(bad)) {
      assert.equal((await mine(app, bearer)).statusCode, 401, label);
    }

    keys.up = false;
    assert.equal((await app.inject({ method: "GET", url: "/race-rooms/mine" })).statusCode, 401);
  });
});
