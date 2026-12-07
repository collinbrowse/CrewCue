import test from "node:test";
import assert from "node:assert/strict";
import type {
  AthletePingBatchResponse,
  RaceRoomLatestPingResponse,
  RaceRoomPingTrackResponse,
  RaceRoomProjection
} from "@crewcue/contracts";
import { buildApp } from "../app.js";
import { lineStringRouteOverlayForCheckpoints } from "../lib/testCourseRouteLayer.js";
import { getRoomPersistenceMode } from "../lib/roomPersistence.js";
import { backlogFloorMs, setPingBeforeLockDelayForTests, setRaceRoomStatusForTests } from "./raceRooms.js";
import { runInFreshProcess } from "../lib/testFreshProcess.js";
import { setTrackAppendFailureForTests } from "../lib/athletePingTrack.js";

const HOUR_MS = 60 * 60 * 1000;

function buildClaims(sub: string) {
  return { sub, teamIds: ["team-1"], roomRoles: {} };
}

async function createPaidActiveRoom(
  app: ReturnType<typeof buildApp>,
  ownerToken: string,
  // Started long ago, so only the 48 h backlog limit applies in these route tests.
  raceStartAt = "2026-05-12T16:00:00.000Z",
  // Start and finish ~1.1 km apart on a straight route, unless a test needs another course.
  layout: {
    checkpoints: Array<{ id: string; latitude: number; longitude: number; tags?: string[] }>;
    route: Array<{ latitude: number; longitude: number }>;
  } = {
    checkpoints: [
      { id: "cp0", latitude: 42.0, longitude: -70.0 },
      { id: "cp1", latitude: 42.01, longitude: -70.0 }
    ],
    route: [
      { latitude: 42.0, longitude: -70.0 },
      { latitude: 42.01, longitude: -70.0 }
    ]
  }
): Promise<string> {
  const create = await app.inject({
    method: "POST",
    url: "/race-rooms",
    payload: { teamId: "team-1", athleteId: "owner-user", name: "Batch Room", creatorRole: "athlete" },
    headers: { authorization: `Bearer ${ownerToken}` }
  });
  assert.equal(create.statusCode, 201);
  const roomId = (create.json() as { id: string }).id;
  const paid = await app.inject({
    method: "POST",
    url: `/race-rooms/${roomId}/entitlement`,
    payload: { status: "paid" },
    headers: { authorization: `Bearer ${ownerToken}` }
  });
  assert.equal(paid.statusCode, 200);
  const course = await app.inject({
    method: "PUT",
    url: `/race-rooms/${roomId}/course`,
    payload: {
      course: { checkpoints: layout.checkpoints },
      routeOverlayLayer: lineStringRouteOverlayForCheckpoints(layout.route),
      plannedPaceSecondsPerKm: 720,
      raceStartAt
    },
    headers: { authorization: `Bearer ${ownerToken}` }
  });
  assert.equal(course.statusCode, 200);
  return roomId;
}

async function addCrewMember(app: ReturnType<typeof buildApp>, roomId: string, athleteToken: string, crewToken: string) {
  const issue = await app.inject({
    method: "POST",
    url: `/race-rooms/${roomId}/invites`,
    payload: { email: "crew@example.com", role: "crew_member" },
    headers: { authorization: `Bearer ${athleteToken}` }
  });
  assert.equal(issue.statusCode, 201);
  const accept = await app.inject({
    method: "POST",
    url: `/race-rooms/${roomId}/invites/accept`,
    payload: { token: (issue.json() as { token: string }).token },
    headers: { authorization: `Bearer ${crewToken}` }
  });
  assert.equal(accept.statusCode, 200);
}

/** `count` samples every 3 minutes ending `endAgoMs` before now, walking north along the course. */
function backlog(count: number, endAgoMs: number) {
  const end = Date.now() - endAgoMs;
  return Array.from({ length: count }, (_, i) => ({
    latitude: 42.0 + i * 0.0002,
    longitude: -70.0,
    recordedAt: new Date(end - (count - 1 - i) * 3 * 60 * 1000).toISOString(),
    horizontalAccuracyMeters: 10
  }));
}

async function postBatch(app: ReturnType<typeof buildApp>, roomId: string, token: string, payload: object) {
  return app.inject({
    method: "POST",
    url: `/race-rooms/${roomId}/pings/batch`,
    payload,
    headers: { authorization: `Bearer ${token}` }
  });
}

async function readTrack(app: ReturnType<typeof buildApp>, roomId: string, token: string, query = "") {
  const response = await app.inject({
    method: "GET",
    url: `/race-rooms/${roomId}/pings/track${query}`,
    headers: { authorization: `Bearer ${token}` }
  });
  return response;
}

test("backlogFloorMs: never more than 48 h back, and an hour before a race that already started", () => {
  const now = Date.parse("2026-11-04T12:00:00.000Z");
  assert.equal(backlogFloorMs(now, undefined), now - 48 * HOUR_MS);
  assert.equal(backlogFloorMs(now, now - 30 * 24 * HOUR_MS), now - 48 * HOUR_MS);
  assert.equal(backlogFloorMs(now, now - 2 * HOUR_MS), now - 3 * HOUR_MS);
});

test("accepts a 2-hour-old backlog in one request and stores the path", async () => {
  const app = buildApp();
  await app.ready();
  const token = app.jwt.sign(buildClaims("owner-user"));
  const roomId = await createPaidActiveRoom(app, token);

  const points = backlog(40, 2 * HOUR_MS);
  const response = await postBatch(app, roomId, token, { points, uploadIntervalSeconds: 180 });
  assert.equal(response.statusCode, 200);
  const body = response.json() as AthletePingBatchResponse;
  assert.equal(body.acceptedCount, 40);
  assert.ok(body.results.every((r) => r.decision === "accepted" && r.pingId));
  assert.ok(body.projection, "projection recomputed once for the whole batch");

  const latest = await app.inject({
    method: "GET",
    url: `/race-rooms/${roomId}/pings/latest`,
    headers: { authorization: `Bearer ${token}` }
  });
  const latestBody = latest.json() as { ping?: { recordedAt: string }; stalenessThresholdSeconds: number };
  assert.equal(latestBody.ping?.recordedAt, points[points.length - 1]!.recordedAt);
  assert.equal(latestBody.stalenessThresholdSeconds, 540);

  const track = (await readTrack(app, roomId, token)).json() as RaceRoomPingTrackResponse;
  assert.deepEqual(
    track.points.map((p) => p.recordedAt),
    points.map((p) => p.recordedAt)
  );
  assert.equal(track.nextCursor, undefined);
  await app.close();
});

test("one sample with 0 m accuracy does not lose the rest of the backlog", async () => {
  // iOS queues any accuracy >= 0. A 400 for the whole batch makes the phone drop every queued sample.
  const app = buildApp();
  await app.ready();
  const token = app.jwt.sign(buildClaims("owner-user"));
  const roomId = await createPaidActiveRoom(app, token);

  const points = backlog(20, 2 * HOUR_MS);
  points[7]!.horizontalAccuracyMeters = 0;
  const response = await postBatch(app, roomId, token, { points, uploadIntervalSeconds: 180 });
  assert.equal(response.statusCode, 200, response.body);
  const body = response.json() as AthletePingBatchResponse;
  assert.equal(body.acceptedCount, 20);
  assert.ok(body.results.every((r) => r.decision === "accepted"));

  const track = (await readTrack(app, roomId, token)).json() as RaceRoomPingTrackResponse;
  assert.deepEqual(
    track.points.map((p) => p.recordedAt),
    points.map((p) => p.recordedAt)
  );
  await app.close();
});

test("a single ping with 0 m accuracy is accepted as accuracy unknown", async () => {
  const app = buildApp();
  await app.ready();
  const token = app.jwt.sign(buildClaims("owner-user"));
  const roomId = await createPaidActiveRoom(app, token);

  const response = await app.inject({
    method: "POST",
    url: `/race-rooms/${roomId}/pings`,
    payload: {
      latitude: 42.0,
      longitude: -70.0,
      recordedAt: new Date(Date.now() - 1000).toISOString(),
      horizontalAccuracyMeters: 0
    },
    headers: { authorization: `Bearer ${token}` }
  });
  assert.equal(response.statusCode, 201, response.body);
  const body = response.json() as { decision: string; horizontalAccuracyMeters?: number };
  assert.equal(body.decision, "accepted");
  assert.equal(body.horizontalAccuracyMeters, undefined);
  await app.close();
});

test("a backlog whose track save failed is kept, not dropped as stale, when the phone retries it", async () => {
  // The phone keeps a batch that got a 5xx and sends it again. If the failed try already moved the
  // room's last accepted sample, the retry reads every sample as stale and the phone drops them all.
  const app = buildApp();
  await app.ready();
  const token = app.jwt.sign(buildClaims("owner-user"));
  const roomId = await createPaidActiveRoom(app, token);

  const points = backlog(30, 2 * HOUR_MS);
  setTrackAppendFailureForTests(new Error("simulated track save failure"));
  try {
    const failed = await postBatch(app, roomId, token, { points, uploadIntervalSeconds: 180 });
    assert.equal(failed.statusCode, 500, failed.body);
  } finally {
    setTrackAppendFailureForTests(undefined);
  }

  const retry = await postBatch(app, roomId, token, { points, uploadIntervalSeconds: 180 });
  assert.equal(retry.statusCode, 200, retry.body);
  const body = retry.json() as AthletePingBatchResponse;
  assert.deepEqual(
    body.results.filter((r) => r.decision !== "accepted").map((r) => `${r.recordedAt} ${r.decision} ${r.reason ?? ""}`),
    []
  );
  assert.equal(body.acceptedCount, 30);

  const track = (await readTrack(app, roomId, token)).json() as RaceRoomPingTrackResponse;
  assert.deepEqual(
    track.points.map((p) => p.recordedAt),
    points.map((p) => p.recordedAt)
  );
  await app.close();
});

test("a single ping whose track save failed is accepted when the phone retries it", async () => {
  const app = buildApp();
  await app.ready();
  const token = app.jwt.sign(buildClaims("owner-user"));
  const roomId = await createPaidActiveRoom(app, token);

  const ping = { latitude: 42.0, longitude: -70.0, recordedAt: new Date(Date.now() - 1000).toISOString() };
  const send = () =>
    app.inject({
      method: "POST",
      url: `/race-rooms/${roomId}/pings`,
      payload: ping,
      headers: { authorization: `Bearer ${token}` }
    });
  setTrackAppendFailureForTests(new Error("simulated track save failure"));
  try {
    const failed = await send();
    assert.equal(failed.statusCode, 500, failed.body);
  } finally {
    setTrackAppendFailureForTests(undefined);
  }

  const retry = await send();
  assert.equal(retry.statusCode, 201, retry.body);
  assert.equal((retry.json() as { decision: string }).decision, "accepted");
  const track = (await readTrack(app, roomId, token)).json() as RaceRoomPingTrackResponse;
  assert.deepEqual(
    track.points.map((p) => p.recordedAt),
    [ping.recordedAt]
  );
  await app.close();
});

test("judges points oldest first and reports results in request order", async () => {
  const app = buildApp();
  await app.ready();
  const token = app.jwt.sign(buildClaims("owner-user"));
  const roomId = await createPaidActiveRoom(app, token);

  const [a, b, c] = backlog(3, 10 * 60 * 1000);
  const future = { latitude: 42.001, longitude: -70.0, recordedAt: new Date(Date.now() + 10 * 60 * 1000).toISOString() };
  const ancient = { latitude: 42.0, longitude: -70.0, recordedAt: new Date(Date.now() - 72 * HOUR_MS).toISOString() };
  const fuzzy = { ...b!, recordedAt: new Date(Date.parse(b!.recordedAt) + 1000).toISOString(), horizontalAccuracyMeters: 900 };
  const response = await postBatch(app, roomId, token, { points: [c, future, a, ancient, fuzzy, b] });
  assert.equal(response.statusCode, 200);
  const body = response.json() as AthletePingBatchResponse;
  assert.deepEqual(
    body.results.map((r) => [r.decision, r.reason ?? null]),
    [
      ["accepted", null],
      ["rejected", "clock_skew"],
      ["accepted", null],
      ["rejected", "clock_skew"],
      ["rejected", "accuracy_too_poor"],
      ["accepted", null]
    ]
  );
  assert.equal(body.acceptedCount, 3);
  await app.close();
});

test("a replayed batch is all duplicates and stores nothing twice", async () => {
  const app = buildApp();
  await app.ready();
  const token = app.jwt.sign(buildClaims("owner-user"));
  const roomId = await createPaidActiveRoom(app, token);
  const points = backlog(5, 30 * 60 * 1000);

  assert.equal((await postBatch(app, roomId, token, { points })).statusCode, 200);
  const replay = (await postBatch(app, roomId, token, { points })).json() as AthletePingBatchResponse;
  assert.equal(replay.acceptedCount, 0);
  assert.ok(replay.results.every((r) => r.decision === "duplicate"));

  // A sample older than the last one that the server never stored is stale, not a duplicate.
  const gap = { ...points[1]!, recordedAt: new Date(Date.parse(points[1]!.recordedAt) + 30_000).toISOString() };
  const stale = (await postBatch(app, roomId, token, { points: [gap] })).json() as AthletePingBatchResponse;
  assert.equal(stale.results[0]!.decision, "rejected");
  assert.equal(stale.results[0]!.reason, "stale_recorded_at");

  const track = (await readTrack(app, roomId, token)).json() as RaceRoomPingTrackResponse;
  assert.equal(track.points.length, 5);
  await app.close();
});

test("the speed check runs against the previous point within the batch", async () => {
  const app = buildApp();
  await app.ready();
  const token = app.jwt.sign(buildClaims("owner-user"));
  const roomId = await createPaidActiveRoom(app, token);
  const [a, b, c] = backlog(3, 10 * 60 * 1000);
  const teleport = { ...b!, latitude: 43.0 }; // ~110 km in 3 minutes
  const body = (await postBatch(app, roomId, token, { points: [a, teleport, c] })).json() as AthletePingBatchResponse;
  assert.deepEqual(
    body.results.map((r) => r.reason ?? r.decision),
    ["accepted", "implausible_motion", "accepted"]
  );
  await app.close();
});

test("crew may read the track but not upload a batch", async () => {
  const app = buildApp();
  await app.ready();
  const athleteToken = app.jwt.sign(buildClaims("owner-user"));
  const crewToken = app.jwt.sign(buildClaims("crew-user"));
  const strangerToken = app.jwt.sign(buildClaims("stranger-user"));
  const roomId = await createPaidActiveRoom(app, athleteToken);
  await addCrewMember(app, roomId, athleteToken, crewToken);

  const forged = await postBatch(app, roomId, crewToken, { points: backlog(2, 60_000) });
  assert.equal(forged.statusCode, 403);
  assert.equal((await postBatch(app, roomId, athleteToken, { points: backlog(2, 60_000) })).statusCode, 200);

  const crewRead = await readTrack(app, roomId, crewToken);
  assert.equal(crewRead.statusCode, 200);
  assert.equal((crewRead.json() as RaceRoomPingTrackResponse).points.length, 2);
  assert.equal((await readTrack(app, roomId, strangerToken)).statusCode, 403);
  await app.close();
});

test("rejects an empty, oversized, or inactive-room batch", async () => {
  const app = buildApp();
  await app.ready();
  const token = app.jwt.sign(buildClaims("owner-user"));
  const roomId = await createPaidActiveRoom(app, token);
  assert.equal((await postBatch(app, roomId, token, { points: [] })).statusCode, 400);
  assert.equal((await postBatch(app, roomId, token, { points: backlog(501, 0) })).statusCode, 400);

  await setRaceRoomStatusForTests(roomId, "completed");
  const inactive = await postBatch(app, roomId, token, { points: backlog(1, 0) });
  assert.equal(inactive.statusCode, 422);
  assert.equal((inactive.json() as { reason: string }).reason, "room_not_active");
  await app.close();
});

test("the track pages with after and nextCursor, and includes single pings", async () => {
  const app = buildApp();
  await app.ready();
  const token = app.jwt.sign(buildClaims("owner-user"));
  const roomId = await createPaidActiveRoom(app, token);
  const points = backlog(5, 5 * 60 * 1000);
  await postBatch(app, roomId, token, { points });
  const single = await app.inject({
    method: "POST",
    url: `/race-rooms/${roomId}/pings`,
    payload: { latitude: 42.0012, longitude: -70.0, recordedAt: new Date().toISOString() },
    headers: { authorization: `Bearer ${token}` }
  });
  assert.equal(single.statusCode, 201);

  const page1 = (await readTrack(app, roomId, token, "?limit=4")).json() as RaceRoomPingTrackResponse;
  assert.equal(page1.points.length, 4);
  assert.equal(page1.nextCursor, points[3]!.recordedAt);
  const page2 = (
    await readTrack(app, roomId, token, `?limit=4&after=${encodeURIComponent(page1.nextCursor!)}`)
  ).json() as RaceRoomPingTrackResponse;
  assert.equal(page2.points.length, 2);
  assert.equal(page2.points[0]!.recordedAt, points[4]!.recordedAt);
  assert.equal(page2.nextCursor, undefined);

  assert.equal((await readTrack(app, roomId, token, "?limit=0")).statusCode, 400);
  assert.equal((await readTrack(app, roomId, token, "?after=yesterday")).statusCode, 400);
  await app.close();
});

test(
  "the runner's uploaded path survives an API restart, and replaying the same upload still stores nothing twice",
  { skip: getRoomPersistenceMode() !== "postgres" && "needs Postgres (test:pg)", timeout: 60_000 },
  async () => {
    const app = buildApp();
    await app.ready();
    const athlete = app.jwt.sign(buildClaims("owner-user"));
    const crew = app.jwt.sign(buildClaims("crew-user"));
    const roomId = await createPaidActiveRoom(app, athlete);
    await addCrewMember(app, roomId, athlete, crew);
    const points = backlog(12, 40 * 60 * 1000);
    const first = await postBatch(app, roomId, athlete, { points });
    assert.equal(first.statusCode, 200);
    assert.equal((first.json() as AthletePingBatchResponse).acceptedCount, 12);
    await app.close();

    // A fresh process has no memory of this room or its path; both must come back from Postgres.
    const script = `
      const { buildApp } = await import(process.argv[1]);
      const [roomId, athlete, crew, pointsJson] = process.argv.slice(2);
      const app = buildApp();
      await app.ready();
      const headers = (t) => ({ authorization: "Bearer " + t });
      const track = async () =>
        (await app.inject({ method: "GET", url: "/race-rooms/" + roomId + "/pings/track", headers: headers(crew) })).json();
      const before = await track();
      const replay = await app.inject({
        method: "POST",
        url: "/race-rooms/" + roomId + "/pings/batch",
        payload: { points: JSON.parse(pointsJson) },
        headers: headers(athlete)
      });
      const after = await track();
      process.stdout.write("\\nRESULT:" + JSON.stringify({ before, replay: replay.json(), after }) + "\\n");
      await app.close();
      process.exit(0);
    `;
    const result = runInFreshProcess(script, [roomId, athlete, crew, JSON.stringify(points)]) as {
      before: RaceRoomPingTrackResponse;
      replay: AthletePingBatchResponse;
      after: RaceRoomPingTrackResponse;
    };
    const times = points.map((p) => p.recordedAt);
    assert.deepEqual(result.before.points.map((p) => p.recordedAt), times, "crew still see the whole path, oldest first");
    assert.equal(result.replay.acceptedCount, 0);
    assert.ok(result.replay.results.every((r) => r.decision === "duplicate"), "a retry after the restart is recognised");
    assert.deepEqual(result.after.points.map((p) => p.recordedAt), times, "the retry stored nothing twice");
  }
);

test(
  "a phone that drains its outbox after an API restart moves crew forward and never rewinds them",
  { skip: getRoomPersistenceMode() !== "postgres" && "needs Postgres (test:pg)", timeout: 60_000 },
  async () => {
    const app = buildApp();
    await app.ready();
    const athlete = app.jwt.sign(buildClaims("owner-user"));
    const crew = app.jwt.sign(buildClaims("crew-user"));
    const roomId = await createPaidActiveRoom(app, athlete);
    await addCrewMember(app, roomId, athlete, crew);
    const sample = (minutesAgo: number, latitude: number) => ({
      latitude,
      longitude: -70.0,
      recordedAt: new Date(Date.now() - minutesAgo * 60 * 1000).toISOString(),
      horizontalAccuracyMeters: 10
    });
    const p0 = sample(30, 42.0);
    const p1 = sample(27, 42.0005);
    const straggler = sample(24, 42.001); // queued on the phone but never sent before the restart
    const p3 = sample(21, 42.0015);
    const p4 = sample(1.75, 42.003);
    const p5 = sample(1, 42.0035);

    const sent = await postBatch(app, roomId, athlete, { points: [p0, p1, p3] });
    assert.equal(sent.statusCode, 200);
    assert.equal((sent.json() as AthletePingBatchResponse).acceptedCount, 3);
    const latestBefore = await app.inject({
      method: "GET",
      url: `/race-rooms/${roomId}/pings/latest`,
      headers: { authorization: `Bearer ${crew}` }
    });
    const before = (latestBefore.json() as RaceRoomLatestPingResponse).ping;
    assert.equal(before?.recordedAt, p3.recordedAt);
    await app.close();

    // The API restarts (deploy, crash). The phone, back in signal, sends its outbox: a straggler
    // older than what crew already see, a retry of the last sample (its response was lost), and
    // two new samples. All the server knows about the runner must come back from Postgres.
    const script = `
      const { buildApp } = await import(process.argv[1]);
      const [roomId, athlete, crew, pointsJson, replayJson] = process.argv.slice(2);
      const app = buildApp();
      await app.ready();
      const headers = (t) => ({ authorization: "Bearer " + t });
      const get = async (url) => (await app.inject({ method: "GET", url, headers: headers(crew) })).json();
      const drain = await app.inject({
        method: "POST",
        url: "/race-rooms/" + roomId + "/pings/batch",
        payload: { points: JSON.parse(pointsJson) },
        headers: headers(athlete)
      });
      const singleReplay = await app.inject({
        method: "POST",
        url: "/race-rooms/" + roomId + "/pings",
        payload: JSON.parse(replayJson),
        headers: headers(athlete)
      });
      const out = {
        drainStatus: drain.statusCode,
        drain: drain.json(),
        singleReplay: { status: singleReplay.statusCode, body: singleReplay.json() },
        latest: await get("/race-rooms/" + roomId + "/pings/latest"),
        projection: await get("/race-rooms/" + roomId + "/projection"),
        track: await get("/race-rooms/" + roomId + "/pings/track")
      };
      process.stdout.write("\\nRESULT:" + JSON.stringify(out) + "\\n");
      await app.close();
      process.exit(0);
    `;
    const result = runInFreshProcess(script, [
      roomId,
      athlete,
      crew,
      JSON.stringify([straggler, p3, p4, p5]),
      JSON.stringify(p4)
    ]) as {
      drainStatus: number;
      drain: AthletePingBatchResponse;
      singleReplay: { status: number; body: { reason?: string } };
      latest: RaceRoomLatestPingResponse;
      projection: RaceRoomProjection;
      track: RaceRoomPingTrackResponse;
    };

    assert.equal(result.drainStatus, 200);
    assert.deepEqual(
      result.drain.results.map((r) => [r.decision, r.reason ?? null]),
      [
        ["rejected", "stale_recorded_at"],
        ["duplicate", null],
        ["accepted", null],
        ["accepted", null]
      ],
      "the straggler is refused, the retry is recognised, the new samples land"
    );
    assert.equal(result.drain.acceptedCount, 2);
    const newestId = result.drain.results[3]?.pingId;
    assert.ok(newestId);

    assert.equal(result.singleReplay.status, 422, "an older single ping after the restart is still refused");
    assert.equal(result.singleReplay.body.reason, "stale_recorded_at");

    // Crew see the newest sample, further along than before the restart.
    assert.equal(result.latest.ping?.pingId, newestId);
    assert.equal(result.latest.ping?.recordedAt, p5.recordedAt);
    assert.ok(
      (result.latest.ping?.progressMeters ?? 0) > (before?.progressMeters ?? Number.POSITIVE_INFINITY),
      `progress moves forward: ${before?.progressMeters} -> ${result.latest.ping?.progressMeters}`
    );
    assert.equal(result.projection.asOfPingId, newestId);
    assert.equal(result.projection.progressMeters, result.latest.ping?.progressMeters);
    assert.deepEqual(
      result.track.points.map((p) => p.recordedAt),
      [p0, p1, p3, p4, p5].map((p) => p.recordedAt),
      "the path has every accepted sample once, oldest first, and not the straggler"
    );
  }
);

test("crossing the finish records one finished effort with its stops", async () => {
  const { listFinishedEfforts, resetFinishedEffortsForTests } = await import("../lib/finishedEffortStore.js");
  resetFinishedEffortsForTests();
  const app = buildApp();
  await app.ready();
  const token = app.jwt.sign(buildClaims("owner-user"));
  const roomId = await createPaidActiveRoom(app, token);
  // Walk the ~1.1 km course start → finish, then past it again (no second record).
  const end = Date.now() - 60_000;
  const points = Array.from({ length: 12 }, (_, i) => ({
    latitude: 42.0 + i * 0.001,
    longitude: -70.0,
    recordedAt: new Date(end - (11 - i) * 60_000).toISOString()
  }));
  const body = (await postBatch(app, roomId, token, { points })).json() as AthletePingBatchResponse;
  assert.equal(body.acceptedCount, 12);
  const efforts = (await listFinishedEfforts()).filter((e) => e.roomId === roomId);
  assert.equal(efforts.length, 1);
  assert.equal(efforts[0]!.athleteUserId, "owner-user");
  assert.ok(efforts[0]!.actualFinishSeconds > 0);
  assert.equal(efforts[0]!.slowdownSlope, undefined, "a 1 km course is too short to measure slowdown");
  await postBatch(app, roomId, token, { points: [{ latitude: 42.0115, longitude: -70.0, recordedAt: new Date().toISOString() }] });
  assert.equal((await listFinishedEfforts()).filter((e) => e.roomId === roomId).length, 1);
  // The finished race also becomes CrewCue course history (one effort) for later rooms.
  const { getCourseHistoryEvents } = await import("../lib/courseHistory/store.js");
  const [history] = await getCourseHistoryEvents([`crewcue:${roomId}`]);
  assert.equal(history?.usage, "product");
  assert.equal(history?.event.efforts.length, 1);
  await app.close();
});

test("with no finish waypoint, passing the last aid is not the finish; the route's end is", async () => {
  const { listFinishedEfforts, resetFinishedEffortsForTests } = await import("../lib/finishedEffortStore.js");
  resetFinishedEffortsForTests();
  const app = buildApp();
  await app.ready();
  const token = app.jwt.sign(buildClaims("owner-user"));
  // A ~2.2 km route whose checkpoints stop at an aid station halfway (a file with no finish waypoint).
  const roomId = await createPaidActiveRoom(app, token, undefined, {
    checkpoints: [
      { id: "cp0", latitude: 42.0, longitude: -70.0 },
      { id: "aid", latitude: 42.01, longitude: -70.0, tags: ["aid"] }
    ],
    route: [
      { latitude: 42.0, longitude: -70.0 },
      { latitude: 42.02, longitude: -70.0 }
    ]
  });
  // A sample every minute, ~111 m north each: the aid at sample 10, the route's end at sample 20.
  const end = Date.now() - 60_000;
  const points = Array.from({ length: 23 }, (_, i) => ({
    latitude: 42.0 + Math.min(i, 20) * 0.001,
    longitude: -70.0,
    recordedAt: new Date(end - (22 - i) * 60_000).toISOString()
  }));
  const pastAid = (await postBatch(app, roomId, token, { points: points.slice(0, 13) })).json() as AthletePingBatchResponse;
  assert.equal(pastAid.acceptedCount, 13);
  assert.deepEqual(
    (await listFinishedEfforts()).filter((e) => e.roomId === roomId),
    [],
    "past the last aid, a kilometre short of the line, the runner has not finished"
  );
  const toEnd = (await postBatch(app, roomId, token, { points: points.slice(13) })).json() as AthletePingBatchResponse;
  assert.equal(toEnd.acceptedCount, 10);
  const efforts = (await listFinishedEfforts()).filter((e) => e.roomId === roomId);
  assert.equal(efforts.length, 1);
  const reachedEndAt = Date.parse(points[20]!.recordedAt);
  assert.equal(
    efforts[0]!.actualFinishSeconds,
    (reachedEndAt - Date.parse("2026-05-12T16:00:00.000Z")) / 1000,
    "the finish is the first sample at the route's end, not the newest one of the upload"
  );
  assert.equal(efforts[0]!.finishedAt, new Date(reachedEndAt).toISOString());
  // Its course history ends at the route's end, with the aid as an aid.
  const { getCourseHistoryEvents } = await import("../lib/courseHistory/store.js");
  const [history] = await getCourseHistoryEvents([`crewcue:${roomId}`]);
  assert.deepEqual(history?.event.checkpoints.map((cp) => cp.id), ["cp0", "aid", "finish"]);
  const splits = history?.event.efforts[0]?.splits ?? [];
  assert.deepEqual(splits.map((split) => split.checkpointId), ["aid", "finish"]);
  assert.equal(splits[1]!.inSeconds, (reachedEndAt - Date.parse("2026-05-12T16:00:00.000Z")) / 1000);
  await app.close();
});

test("a backlog upload that waited for the room lock is projected on the course saved meanwhile", async () => {
  const app = buildApp();
  await app.ready();
  const token = app.jwt.sign(buildClaims("owner-user"));
  // Started an hour ago: the race is not locked yet (no race ping, inside 48 h), so the route can change.
  const raceStartAt = new Date(Math.floor(Date.now() / 1000) * 1000 - 3_600_000).toISOString();
  const roomId = await createPaidActiveRoom(app, token, raceStartAt);

  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let markPaused: (() => void) | undefined;
  const paused = new Promise<void>((resolve) => {
    markPaused = resolve;
  });
  setPingBeforeLockDelayForTests(roomId, async () => {
    markPaused?.();
    await gate;
  });
  try {
    const upload = postBatch(app, roomId, token, { points: backlog(4, 60_000) });
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      paused,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timed out waiting for the upload to pause before the room lock")), 5_000);
      })
    ]).finally(() => clearTimeout(timer));

    const longer = [
      { latitude: 42.0, longitude: -70.0 },
      { latitude: 42.02, longitude: -70.0 }
    ];
    const replace = await app.inject({
      method: "PUT",
      url: `/race-rooms/${roomId}/course`,
      payload: {
        course: {
          checkpoints: [
            { id: "cp0", ...longer[0] },
            { id: "cp1", ...longer[1] }
          ]
        },
        routeOverlayLayer: lineStringRouteOverlayForCheckpoints(longer),
        plannedPaceSecondsPerKm: 720,
        raceStartAt
      },
      headers: { authorization: `Bearer ${token}` }
    });
    assert.equal(replace.statusCode, 200, replace.body);
    release?.();

    const response = await upload;
    assert.equal(response.statusCode, 200, response.body);
    const body = response.json() as AthletePingBatchResponse;
    assert.equal(body.acceptedCount, 4);
    assert.ok(body.projection, "batch response carries a projection");
    assert.ok(
      body.projection.courseLengthMeters > 2_000,
      `projection must use the replaced ~2.2 km course, got ${body.projection.courseLengthMeters} m`
    );
  } finally {
    release?.();
    setPingBeforeLockDelayForTests(roomId, undefined);
    await app.close();
  }
});

test("a crew_member's course-detail edit keeps the runner's pings; map-workspace replace is refused", async () => {
  const app = buildApp();
  await app.ready();
  const ownerToken = app.jwt.sign(buildClaims("owner-user"));
  const crewToken = app.jwt.sign(buildClaims("crew-user"));
  const roomId = await createPaidActiveRoom(app, ownerToken);
  await addCrewMember(app, roomId, ownerToken, crewToken);
  const crewAuth = { authorization: `Bearer ${crewToken}` };

  const points = backlog(10, 10 * 60 * 1000);
  const posted = await postBatch(app, roomId, ownerToken, { points, uploadIntervalSeconds: 180 });
  assert.equal(posted.statusCode, 200);
  const latestUrl = `/race-rooms/${roomId}/pings/latest`;
  const lastPing = points[points.length - 1]!.recordedAt;

  const edit = await app.inject({
    method: "PATCH",
    url: `/race-rooms/${roomId}/checkpoints/cp1`,
    payload: { tags: ["aid"] },
    headers: crewAuth
  });
  assert.equal(edit.statusCode, 200, edit.body);

  const workspaceRead = await app.inject({ method: "GET", url: `/race-rooms/${roomId}/map-workspace`, headers: crewAuth });
  assert.equal(workspaceRead.statusCode, 200);
  const replace = await app.inject({
    method: "PUT",
    url: `/race-rooms/${roomId}/map-workspace`,
    payload: workspaceRead.json(),
    headers: crewAuth
  });
  assert.equal(replace.statusCode, 403, replace.body);
  assert.equal((replace.json() as { error: string }).error, "Insufficient permissions");

  const latest = await app.inject({ method: "GET", url: latestUrl, headers: crewAuth });
  assert.equal((latest.json() as { ping?: { recordedAt: string } }).ping?.recordedAt, lastPing);
  const track = (await readTrack(app, roomId, crewToken)).json() as RaceRoomPingTrackResponse;
  assert.equal(track.points.length, 10);
  await app.close();
});
