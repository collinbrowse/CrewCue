import test from "node:test";
import assert from "node:assert/strict";
import { buildApp } from "../app.js";
import { getRoomPersistenceMode } from "../lib/roomPersistence.js";
import {
  lineStringRouteOverlayForCheckpoints,
  load50kCourseWithAids
} from "../lib/testCourseRouteLayer.js";
import type { RaceCourseCheckpoint, RaceRoom, WaypointTag } from "@crewcue/contracts";
import { runInFreshProcess } from "../lib/testFreshProcess.js";
import { setPingProjectionCommitDelayForTests, setRoomRuntimeLockWaitForTests } from "./raceRooms.js";

const GOLDEN_CHECKPOINT_IDS = ["start", "aid-1", "aid-2", "aid-3", "finish"] as const;
const RACE_START_AT = "2026-08-15T13:00:00.000Z";

function buildClaims(sub: string) {
  return {
    sub,
    teamIds: ["team-1"],
    roomRoles: {}
  };
}

type TestApp = ReturnType<typeof buildApp>;

function checkpointById(room: RaceRoom, id: string): RaceCourseCheckpoint {
  const checkpoint = room.course?.checkpoints.find((row) => row.id === id);
  assert.ok(checkpoint, `missing checkpoint ${id}`);
  return checkpoint;
}

async function createPaidRoom(app: TestApp, ownerToken: string, name: string): Promise<string> {
  const createResponse = await app.inject({
    method: "POST",
    url: "/race-rooms",
    payload: {
      teamId: "team-1",
      athleteId: "athlete-1",
      name,
      creatorRole: "team_manager"
    },
    headers: { authorization: `Bearer ${ownerToken}` }
  });
  assert.equal(createResponse.statusCode, 201);
  const roomId = (createResponse.json() as { id: string }).id;
  const entitlement = await app.inject({
    method: "POST",
    url: `/race-rooms/${roomId}/entitlement`,
    payload: { status: "paid" },
    headers: { authorization: `Bearer ${ownerToken}` }
  });
  assert.equal(entitlement.statusCode, 200);
  return roomId;
}

async function put50kCourse(
  app: TestApp,
  roomId: string,
  ownerToken: string,
  checkpoints: RaceCourseCheckpoint[],
  headers: Record<string, string> = {}
) {
  const fixture = load50kCourseWithAids();
  return app.inject({
    method: "PUT",
    url: `/race-rooms/${roomId}/course`,
    payload: {
      plannedPaceSecondsPerKm: fixture.plannedPaceSecondsPerKm,
      course: { checkpoints },
      routeOverlayLayer: fixture.routeOverlayLayer,
      raceStartAt: RACE_START_AT
    },
    headers: { authorization: `Bearer ${ownerToken}`, ...headers }
  });
}

async function getRoom(app: TestApp, roomId: string, ownerToken: string): Promise<RaceRoom> {
  const getResponse = await app.inject({
    method: "GET",
    url: `/race-rooms/${roomId}`,
    headers: { authorization: `Bearer ${ownerToken}` }
  });
  assert.equal(getResponse.statusCode, 200);
  return (getResponse.json() as { room: RaceRoom }).room;
}

function withTags(
  checkpoints: RaceCourseCheckpoint[],
  tagsById: Record<string, WaypointTag[] | undefined>
): RaceCourseCheckpoint[] {
  return checkpoints.map((checkpoint) => {
    if (!(checkpoint.id in tagsById)) {
      return checkpoint;
    }
    const tags = tagsById[checkpoint.id];
    if (tags === undefined) {
      const { tags: _omitted, ...rest } = checkpoint;
      return rest;
    }
    return { ...checkpoint, tags };
  });
}

test("EC1 omitted and empty tags persist as untagged landmarks", async () => {
  const app = buildApp();
  await app.ready();
  const ownerToken = app.jwt.sign(buildClaims("owner-w11-ec1"));
  const roomId = await createPaidRoom(app, ownerToken, "EC1 tags");
  const { checkpoints } = load50kCourseWithAids();
  assert.deepEqual(
    checkpoints.map((checkpoint) => checkpoint.id),
    [...GOLDEN_CHECKPOINT_IDS]
  );

  const putResponse = await put50kCourse(
    app,
    roomId,
    ownerToken,
    withTags(checkpoints, { "aid-1": [] })
  );
  assert.equal(putResponse.statusCode, 200);

  const room = await getRoom(app, roomId, ownerToken);
  const start = checkpointById(room, "start");
  const aid1 = checkpointById(room, "aid-1");
  assert.equal(start.tags, undefined);
  assert.deepEqual(aid1.tags, []);
  assert.equal(typeof start.latitude, "number");
  assert.equal(typeof start.longitude, "number");

  await app.close();
});

test("EC2 invalid tag strings are rejected with 400 and not persisted", async () => {
  const app = buildApp();
  await app.ready();
  const ownerToken = app.jwt.sign(buildClaims("owner-w11-ec2"));
  const roomId = await createPaidRoom(app, ownerToken, "EC2 invalid tags");
  const { checkpoints } = load50kCourseWithAids();

  for (const invalid of ["AID", "finish", "Aid"]) {
    const putResponse = await put50kCourse(
      app,
      roomId,
      ownerToken,
      withTags(checkpoints, { "aid-1": [invalid as WaypointTag] })
    );
    assert.equal(putResponse.statusCode, 400, `expected 400 for tag ${invalid}`);
  }

  const beforeCourse = await getRoom(app, roomId, ownerToken);
  assert.equal(beforeCourse.course, undefined);

  const putOk = await put50kCourse(
    app,
    roomId,
    ownerToken,
    withTags(checkpoints, { "aid-1": ["aid"] })
  );
  assert.equal(putOk.statusCode, 200);

  const patchInvalid = await app.inject({
    method: "PATCH",
    url: `/race-rooms/${roomId}/checkpoints/aid-1`,
    payload: { tags: ["AID"] },
    headers: { authorization: `Bearer ${ownerToken}` }
  });
  assert.equal(patchInvalid.statusCode, 400);

  const postInvalid = await app.inject({
    method: "POST",
    url: `/race-rooms/${roomId}/checkpoints`,
    payload: {
      id: "water-1",
      latitude: checkpoints[0]!.latitude,
      longitude: checkpoints[0]!.longitude,
      tags: ["finish"]
    },
    headers: { authorization: `Bearer ${ownerToken}` }
  });
  assert.equal(postInvalid.statusCode, 400);

  const afterInvalid = await getRoom(app, roomId, ownerToken);
  assert.deepEqual(checkpointById(afterInvalid, "aid-1").tags, ["aid"]);
  assert.equal(
    afterInvalid.course?.checkpoints.some((checkpoint) => checkpoint.id === "water-1"),
    false
  );

  await app.close();
});

test("EC3 unauthorized and wrong-role callers cannot mutate waypoints", async () => {
  const app = buildApp();
  await app.ready();
  const ownerToken = app.jwt.sign(buildClaims("owner-w11-ec3"));
  const strangerToken = app.jwt.sign(buildClaims("stranger-w11-ec3"));
  const crewToken = app.jwt.sign(buildClaims("crew-w11-ec3"));
  const roomId = await createPaidRoom(app, ownerToken, "EC3 authz");
  const { checkpoints } = load50kCourseWithAids();
  const putOk = await put50kCourse(
    app,
    roomId,
    ownerToken,
    withTags(checkpoints, { "aid-1": ["aid"] })
  );
  assert.equal(putOk.statusCode, 200);

  const invite = await app.inject({
    method: "POST",
    url: `/race-rooms/${roomId}/invites`,
    payload: { email: "crew@example.com", role: "crew_member" },
    headers: { authorization: `Bearer ${ownerToken}` }
  });
  assert.equal(invite.statusCode, 201);
  const accept = await app.inject({
    method: "POST",
    url: `/race-rooms/${roomId}/invites/accept`,
    payload: { token: (invite.json() as { token: string }).token },
    headers: { authorization: `Bearer ${crewToken}` }
  });
  assert.equal(accept.statusCode, 200);

  const patchBody = { tags: ["crew"] };
  const postBody = {
    id: "water-1",
    latitude: checkpoints[0]!.latitude,
    longitude: checkpoints[0]!.longitude,
    tags: ["water"]
  };

  const unauthPut = await app.inject({
    method: "PUT",
    url: `/race-rooms/${roomId}/course`,
    payload: {
      plannedPaceSecondsPerKm: 360,
      course: { checkpoints },
      raceStartAt: RACE_START_AT
    }
  });
  assert.equal(unauthPut.statusCode, 401);

  const unauthPatch = await app.inject({
    method: "PATCH",
    url: `/race-rooms/${roomId}/checkpoints/aid-1`,
    payload: patchBody
  });
  assert.equal(unauthPatch.statusCode, 401);

  const unauthPost = await app.inject({
    method: "POST",
    url: `/race-rooms/${roomId}/checkpoints`,
    payload: postBody
  });
  assert.equal(unauthPost.statusCode, 401);

  const unauthDelete = await app.inject({
    method: "DELETE",
    url: `/race-rooms/${roomId}/checkpoints/aid-2`
  });
  assert.equal(unauthDelete.statusCode, 401);

  for (const token of [strangerToken, crewToken]) {
    const headers = { authorization: `Bearer ${token}` };
    const putDenied = await put50kCourse(app, roomId, token, checkpoints);
    assert.equal(putDenied.statusCode, 403);
    if (token === crewToken) {
      // Replacing the whole course is race setup: a crew member may edit course details, not this.
      continue;
    }
    const patchDenied = await app.inject({
      method: "PATCH",
      url: `/race-rooms/${roomId}/checkpoints/aid-1`,
      payload: patchBody,
      headers
    });
    assert.equal(patchDenied.statusCode, 403);
    const postDenied = await app.inject({
      method: "POST",
      url: `/race-rooms/${roomId}/checkpoints`,
      payload: postBody,
      headers
    });
    assert.equal(postDenied.statusCode, 403);
    const deleteDenied = await app.inject({
      method: "DELETE",
      url: `/race-rooms/${roomId}/checkpoints/aid-2`,
      headers
    });
    assert.equal(deleteDenied.statusCode, 403);
  }

  // A crew member may edit course details: patch, add and delete a checkpoint.
  const crewHeaders = { authorization: `Bearer ${crewToken}` };
  const crewPatch = await app.inject({
    method: "PATCH",
    url: `/race-rooms/${roomId}/checkpoints/aid-1`,
    payload: patchBody,
    headers: crewHeaders
  });
  assert.equal(crewPatch.statusCode, 200, crewPatch.body);
  const crewPost = await app.inject({
    method: "POST",
    url: `/race-rooms/${roomId}/checkpoints`,
    payload: postBody,
    headers: crewHeaders
  });
  assert.equal(crewPost.statusCode, 201, crewPost.body);
  const crewDelete = await app.inject({
    method: "DELETE",
    url: `/race-rooms/${roomId}/checkpoints/aid-2`,
    headers: crewHeaders
  });
  assert.equal(crewDelete.statusCode, 200, crewDelete.body);

  await app.close();
});

test("EC4 and EC5 PUT course idempotency replay still works when tags are present", async () => {
  const app = buildApp();
  await app.ready();
  const ownerToken = app.jwt.sign(buildClaims("owner-w11-ec4"));
  const roomId = await createPaidRoom(app, ownerToken, "EC4 idempotent tags");
  const { checkpoints } = load50kCourseWithAids();
  const tagged = withTags(checkpoints, { "aid-1": ["aid", "crew"], "aid-2": ["water"] });
  const headers = {
    authorization: `Bearer ${ownerToken}`,
    "idempotency-key": "w11-put-course-tags-replay"
  };

  const first = await put50kCourse(app, roomId, ownerToken, tagged, {
    "idempotency-key": headers["idempotency-key"]
  });
  assert.equal(first.statusCode, 200);
  const firstRoom = first.json() as RaceRoom;
  assert.deepEqual(checkpointById(firstRoom, "aid-1").tags, ["aid", "crew"]);

  const replay = await put50kCourse(app, roomId, ownerToken, tagged, {
    "idempotency-key": headers["idempotency-key"]
  });
  assert.equal(replay.statusCode, 200);
  assert.deepEqual(replay.json(), first.json());

  await app.close();
});

test("EC6 tags do not change lat/lng or meter distances", async () => {
  const app = buildApp();
  await app.ready();
  const ownerToken = app.jwt.sign(buildClaims("owner-w11-ec6"));
  const roomId = await createPaidRoom(app, ownerToken, "EC6 units");
  const { checkpoints } = load50kCourseWithAids();

  const withoutTags = await put50kCourse(app, roomId, ownerToken, checkpoints);
  assert.equal(withoutTags.statusCode, 200);
  const baseline = withoutTags.json() as RaceRoom;
  const baselineAid = checkpointById(baseline, "aid-1");

  const withAidTag = await put50kCourse(
    app,
    roomId,
    ownerToken,
    withTags(checkpoints, { "aid-1": ["aid"] })
  );
  assert.equal(withAidTag.statusCode, 200);
  const tagged = withAidTag.json() as RaceRoom;
  const taggedAid = checkpointById(tagged, "aid-1");

  assert.equal(taggedAid.latitude, baselineAid.latitude);
  assert.equal(taggedAid.longitude, baselineAid.longitude);
  assert.equal(taggedAid.distanceMetersFromStart, baselineAid.distanceMetersFromStart);
  assert.equal(typeof taggedAid.distanceMetersFromStart, "number");
  assert.ok((taggedAid.distanceMetersFromStart ?? 0) >= 0);
  assert.deepEqual(taggedAid.tags, ["aid"]);
  assert.equal(tagged.course?.derivedMetrics?.canonicalDistanceMeters, baseline.course?.derivedMetrics?.canonicalDistanceMeters);

  await app.close();
});

test("EC7 multiple tags on one waypoint round-trip through GET", async () => {
  const app = buildApp();
  await app.ready();
  const ownerToken = app.jwt.sign(buildClaims("owner-w11-ec7"));
  const roomId = await createPaidRoom(app, ownerToken, "EC7 multi-tag");
  const { checkpoints } = load50kCourseWithAids();

  const putResponse = await put50kCourse(
    app,
    roomId,
    ownerToken,
    withTags(checkpoints, { "aid-2": ["aid", "crew"] })
  );
  assert.equal(putResponse.statusCode, 200);

  const room = await getRoom(app, roomId, ownerToken);
  assert.deepEqual(checkpointById(room, "aid-2").tags, ["aid", "crew"]);

  const patched = await app.inject({
    method: "PATCH",
    url: `/race-rooms/${roomId}/checkpoints/aid-2`,
    payload: { title: "Crew aid", tags: ["aid", "dropbag", "crew"] },
    headers: { authorization: `Bearer ${ownerToken}` }
  });
  assert.equal(patched.statusCode, 200);
  const patchedRoom = patched.json() as RaceRoom;
  const aid2 = checkpointById(patchedRoom, "aid-2");
  assert.equal(aid2.title, "Crew aid");
  assert.deepEqual(aid2.tags, ["aid", "dropbag", "crew"]);

  const afterPatch = await getRoom(app, roomId, ownerToken);
  const persistedAid2 = checkpointById(afterPatch, "aid-2");
  assert.equal(persistedAid2.title, "Crew aid");
  assert.deepEqual(persistedAid2.tags, ["aid", "dropbag", "crew"]);

  await app.close();
});

test("map workspace PUT persists valid waypoint tags and rejects invalid tags without clobbering course", async () => {
  const app = buildApp();
  await app.ready();
  const ownerToken = app.jwt.sign(buildClaims("owner-w11-map-tags"));
  const headers = { authorization: `Bearer ${ownerToken}` };
  const roomId = await createPaidRoom(app, ownerToken, "map workspace tags");
  const checkpoints: RaceCourseCheckpoint[] = [
    { id: "cp0", latitude: 41.0, longitude: -71.0, tags: ["aid", "crew"] },
    { id: "cp1", latitude: 41.01, longitude: -71.0, tags: [] }
  ];
  const routeOverlayLayer = lineStringRouteOverlayForCheckpoints(checkpoints);

  const saved = await app.inject({
    method: "PUT",
    url: `/race-rooms/${roomId}/map-workspace`,
    payload: {
      layers: [routeOverlayLayer],
      selectedLayerId: routeOverlayLayer.id,
      drivesProjectionLayerId: routeOverlayLayer.id,
      checkpoints
    },
    headers
  });
  assert.equal(saved.statusCode, 200);
  const savedRoom = saved.json() as RaceRoom;
  assert.deepEqual(checkpointById(savedRoom, "cp0").tags, ["aid", "crew"]);
  assert.deepEqual(checkpointById(savedRoom, "cp1").tags, []);
  assert.deepEqual(savedRoom.mapWorkspace?.checkpoints.find((checkpoint) => checkpoint.id === "cp0")?.tags, [
    "aid",
    "crew"
  ]);

  const invalid = await app.inject({
    method: "PUT",
    url: `/race-rooms/${roomId}/map-workspace`,
    payload: {
      layers: [routeOverlayLayer],
      selectedLayerId: routeOverlayLayer.id,
      drivesProjectionLayerId: routeOverlayLayer.id,
      checkpoints: [
        checkpoints[0],
        { id: "cp1", latitude: 41.01, longitude: -71.0, tags: ["finish"] }
      ]
    },
    headers
  });
  assert.equal(invalid.statusCode, 400);

  const afterInvalid = await getRoom(app, roomId, ownerToken);
  assert.deepEqual(checkpointById(afterInvalid, "cp0").tags, ["aid", "crew"]);
  assert.deepEqual(checkpointById(afterInvalid, "cp1").tags, []);

  const workspace = await app.inject({
    method: "GET",
    url: `/race-rooms/${roomId}/map-workspace`,
    headers
  });
  assert.equal(workspace.statusCode, 200);
  const workspaceBody = workspace.json() as { mapWorkspace: { checkpoints: RaceCourseCheckpoint[] } };
  assert.deepEqual(workspaceBody.mapWorkspace.checkpoints.find((checkpoint) => checkpoint.id === "cp0")?.tags, [
    "aid",
    "crew"
  ]);
  assert.deepEqual(workspaceBody.mapWorkspace.checkpoints.find((checkpoint) => checkpoint.id === "cp1")?.tags, []);

  await app.close();
});

test("EC8 delete visited checkpoint returns 400 and leaves course unchanged", async () => {
  const app = buildApp();
  await app.ready();
  const ownerToken = app.jwt.sign(buildClaims("owner-w11-ec8"));
  const roomId = await createPaidRoom(app, ownerToken, "EC8 visited delete");

  const activate = await app.inject({
    method: "PUT",
    url: `/race-rooms/${roomId}/course`,
    payload: {
      course: {
        checkpoints: [
          { id: "cp0", latitude: 41.0, longitude: -71.0, tags: ["aid"] },
          { id: "cp1", latitude: 41.01, longitude: -71.0, tags: ["water"] }
        ]
      },
      routeOverlayLayer: lineStringRouteOverlayForCheckpoints([
        { latitude: 41.0, longitude: -71.0 },
        { latitude: 41.01, longitude: -71.0 }
      ]),
      plannedPaceSecondsPerKm: 600,
      raceStartAt: "2026-05-12T16:00:00.000Z"
    },
    headers: { authorization: `Bearer ${ownerToken}` }
  });
  assert.equal(activate.statusCode, 200);
  const before = activate.json() as RaceRoom;
  const activatedAtMs = Date.parse(before.activatedAt ?? "");

  await app.inject({
    method: "POST",
    url: `/race-rooms/${roomId}/pings`,
    payload: {
      latitude: 41.0,
      longitude: -71.0,
      recordedAt: new Date(activatedAtMs + 30_000).toISOString()
    },
    headers: { authorization: `Bearer ${ownerToken}` }
  });
  const manual = await app.inject({
    method: "POST",
    url: `/race-rooms/${roomId}/checkpoints/cp0/manual-stop`,
    payload: {
      arrivalAt: new Date(activatedAtMs + 40_000).toISOString(),
      departureAt: new Date(activatedAtMs + 200_000).toISOString()
    },
    headers: { authorization: `Bearer ${ownerToken}` }
  });
  assert.equal(manual.statusCode, 200);

  const deleted = await app.inject({
    method: "DELETE",
    url: `/race-rooms/${roomId}/checkpoints/cp0`,
    headers: { authorization: `Bearer ${ownerToken}` }
  });
  assert.equal(deleted.statusCode, 400);
  assert.match((deleted.json() as { error: string }).error, /visited checkpoint: cp0/);

  const after = await getRoom(app, roomId, ownerToken);
  assert.deepEqual(
    after.course?.checkpoints.map((checkpoint) => checkpoint.id),
    before.course?.checkpoints.map((checkpoint) => checkpoint.id)
  );
  assert.deepEqual(checkpointById(after, "cp0").tags, ["aid"]);

  await app.close();
});

test(
  "after an API restart a checkpoint the runner already passed still cannot be deleted from the course",
  { skip: getRoomPersistenceMode() !== "postgres" && "needs Postgres (test:pg)", timeout: 60_000 },
  async () => {
    const app = buildApp();
    await app.ready();
    // The athlete owns the room so their phone is a member and its pings drive runner progress.
    const ownerToken = app.jwt.sign(buildClaims("athlete-w11-ec8-restart"));
    const created = await app.inject({
      method: "POST",
      url: "/race-rooms",
      payload: {
        teamId: "team-1",
        athleteId: "athlete-w11-ec8-restart",
        name: "EC8 visited delete after restart",
        creatorRole: "athlete"
      },
      headers: { authorization: `Bearer ${ownerToken}` }
    });
    assert.equal(created.statusCode, 201);
    const roomId = (created.json() as { id: string }).id;
    const paid = await app.inject({
      method: "POST",
      url: `/race-rooms/${roomId}/entitlement`,
      payload: { status: "paid" },
      headers: { authorization: `Bearer ${ownerToken}` }
    });
    assert.equal(paid.statusCode, 200);

    const activate = await app.inject({
      method: "PUT",
      url: `/race-rooms/${roomId}/course`,
      payload: {
        course: {
          checkpoints: [
            { id: "cp0", latitude: 41.0, longitude: -71.0, tags: ["aid"] },
            { id: "cp1", latitude: 41.005, longitude: -71.0, tags: ["water"] },
            { id: "cp2", latitude: 41.01, longitude: -71.0 }
          ]
        },
        routeOverlayLayer: lineStringRouteOverlayForCheckpoints([
          { latitude: 41.0, longitude: -71.0 },
          { latitude: 41.005, longitude: -71.0 },
          { latitude: 41.01, longitude: -71.0 }
        ]),
        plannedPaceSecondsPerKm: 600,
        raceStartAt: "2026-05-12T16:00:00.000Z"
      },
      headers: { authorization: `Bearer ${ownerToken}` }
    });
    assert.equal(activate.statusCode, 200);
    const before = activate.json() as RaceRoom;
    const activatedAtMs = Date.parse(before.activatedAt ?? "");

    const crewChiefToken = app.jwt.sign(buildClaims("crew-chief-w11-ec8-restart"));
    const invite = await app.inject({
      method: "POST",
      url: `/race-rooms/${roomId}/invites`,
      payload: { email: "crew-chief-ec8@example.com", role: "crew_chief" },
      headers: { authorization: `Bearer ${ownerToken}` }
    });
    assert.equal(invite.statusCode, 201);
    const accepted = await app.inject({
      method: "POST",
      url: `/race-rooms/${roomId}/invites/accept`,
      payload: { token: (invite.json() as { token: string }).token },
      headers: { authorization: `Bearer ${crewChiefToken}` }
    });
    assert.equal(accepted.statusCode, 200);

    const ping = await app.inject({
      method: "POST",
      url: `/race-rooms/${roomId}/pings`,
      payload: {
        latitude: 41.0,
        longitude: -71.0,
        recordedAt: new Date().toISOString()
      },
      headers: { authorization: `Bearer ${ownerToken}` }
    });
    assert.ok(ping.statusCode < 300, `the athlete's ping is accepted (${ping.statusCode})`);
    const manual = await app.inject({
      method: "POST",
      url: `/race-rooms/${roomId}/checkpoints/cp0/manual-stop`,
      payload: {
        arrivalAt: new Date(activatedAtMs + 40_000).toISOString(),
        departureAt: new Date(activatedAtMs + 200_000).toISOString()
      },
      headers: { authorization: `Bearer ${crewChiefToken}` }
    });
    assert.equal(manual.statusCode, 200);
    await app.close();

    // A fresh process has no projection in memory; the "runner already passed cp0" fact must come
    // back from Postgres, or a crew edit could silently drop an aid station the runner already used.
    const script = `
      const { buildApp } = await import(process.argv[1]);
      const app = buildApp();
      await app.ready();
      const auth = { authorization: "Bearer " + process.argv[3] };
      const url = "/race-rooms/" + process.argv[2];
      const visited = await app.inject({ method: "DELETE", url: url + "/checkpoints/cp0", headers: auth });
      const unvisited = await app.inject({ method: "DELETE", url: url + "/checkpoints/cp1", headers: auth });
      const room = await app.inject({ method: "GET", url, headers: auth });
      process.stdout.write("\\nRESULT:" + JSON.stringify({
        visited: { status: visited.statusCode, body: visited.json() },
        unvisited: { status: unvisited.statusCode },
        room: room.json()
      }) + "\\n");
      await app.close();
      process.exit(0);
    `;
    const result = runInFreshProcess(script, [roomId, crewChiefToken]) as {
      visited: { status: number; body: { error?: string } };
      unvisited: { status: number };
      room: { room: RaceRoom };
    };
    assert.equal(result.visited.status, 400, "the passed checkpoint is still protected after the restart");
    assert.match(result.visited.body.error ?? "", /visited checkpoint: cp0/);
    assert.equal(result.unvisited.status, 200, "a checkpoint the runner has not reached can still be removed");
    assert.deepEqual(
      result.room.room.course?.checkpoints.map((checkpoint) => checkpoint.id),
      ["cp0", "cp2"],
      "only the unvisited checkpoint is gone"
    );
    assert.deepEqual(checkpointById(result.room.room, "cp0").tags, ["aid"]);
  }
);

test("EC9 PATCH unknown checkpoint returns 404", async () => {
  const app = buildApp();
  await app.ready();
  const ownerToken = app.jwt.sign(buildClaims("owner-w11-ec9"));
  const roomId = await createPaidRoom(app, ownerToken, "EC9 patch 404");
  const { checkpoints } = load50kCourseWithAids();
  const putResponse = await put50kCourse(app, roomId, ownerToken, checkpoints);
  assert.equal(putResponse.statusCode, 200);

  const missing = await app.inject({
    method: "PATCH",
    url: `/race-rooms/${roomId}/checkpoints/not-a-real-id`,
    payload: { tags: ["crew"] },
    headers: { authorization: `Bearer ${ownerToken}` }
  });
  assert.equal(missing.statusCode, 404);

  const deleteMissing = await app.inject({
    method: "DELETE",
    url: `/race-rooms/${roomId}/checkpoints/not-a-real-id`,
    headers: { authorization: `Bearer ${ownerToken}` }
  });
  assert.equal(deleteMissing.statusCode, 404);

  await app.close();
});

test("POST adds a tagged waypoint and DELETE removes an unvisited one", async () => {
  const app = buildApp();
  await app.ready();
  const ownerToken = app.jwt.sign(buildClaims("owner-w11-crud"));
  const roomId = await createPaidRoom(app, ownerToken, "waypoint CRUD");
  const { checkpoints } = load50kCourseWithAids();
  const putResponse = await put50kCourse(
    app,
    roomId,
    ownerToken,
    withTags(checkpoints, { "aid-1": ["aid"] })
  );
  assert.equal(putResponse.statusCode, 200);
  const finish = checkpointById(putResponse.json() as RaceRoom, "finish");

  const noCourseRoomId = await createPaidRoom(app, ownerToken, "no course yet");
  const postNoCourse = await app.inject({
    method: "POST",
    url: `/race-rooms/${noCourseRoomId}/checkpoints`,
    payload: {
      id: "water-1",
      latitude: finish.latitude,
      longitude: finish.longitude,
      tags: ["water"]
    },
    headers: { authorization: `Bearer ${ownerToken}` }
  });
  assert.equal(postNoCourse.statusCode, 400);

  const created = await app.inject({
    method: "POST",
    url: `/race-rooms/${roomId}/checkpoints`,
    payload: {
      id: "water-1",
      title: "Stream crossing",
      latitude: finish.latitude,
      longitude: finish.longitude,
      tags: ["water"]
    },
    headers: { authorization: `Bearer ${ownerToken}` }
  });
  assert.equal(created.statusCode, 201);
  const createdRoom = created.json() as RaceRoom;
  const water = checkpointById(createdRoom, "water-1");
  assert.equal(water.title, "Stream crossing");
  assert.deepEqual(water.tags, ["water"]);
  assert.equal(typeof water.distanceMetersFromStart, "number");
  assert.deepEqual(checkpointById(createdRoom, "aid-1").tags, ["aid"]);
  assert.equal(
    createdRoom.course?.derivedMetrics?.canonicalDistanceMeters,
    (putResponse.json() as RaceRoom).course?.derivedMetrics?.canonicalDistanceMeters
  );
  assert.ok(createdRoom.mapWorkspace?.drivesProjectionLayerId);

  const afterPost = await getRoom(app, roomId, ownerToken);
  assert.deepEqual(checkpointById(afterPost, "water-1").tags, ["water"]);
  assert.deepEqual(checkpointById(afterPost, "aid-1").tags, ["aid"]);

  const duplicate = await app.inject({
    method: "POST",
    url: `/race-rooms/${roomId}/checkpoints`,
    payload: {
      id: "water-1",
      latitude: finish.latitude,
      longitude: finish.longitude
    },
    headers: { authorization: `Bearer ${ownerToken}` }
  });
  assert.equal(duplicate.statusCode, 400);

  const deleted = await app.inject({
    method: "DELETE",
    url: `/race-rooms/${roomId}/checkpoints/aid-3`,
    headers: { authorization: `Bearer ${ownerToken}` }
  });
  assert.equal(deleted.statusCode, 200);
  const afterDelete = deleted.json() as RaceRoom;
  assert.equal(
    afterDelete.course?.checkpoints.some((checkpoint) => checkpoint.id === "aid-3"),
    false
  );
  assert.ok(afterDelete.course?.checkpoints.some((checkpoint) => checkpoint.id === "start"));
  assert.ok(afterDelete.course?.checkpoints.some((checkpoint) => checkpoint.id === "water-1"));
  assert.deepEqual(checkpointById(afterDelete, "aid-1").tags, ["aid"]);

  const afterDeleteGet = await getRoom(app, roomId, ownerToken);
  assert.equal(
    afterDeleteGet.course?.checkpoints.some((checkpoint) => checkpoint.id === "aid-3"),
    false
  );
  assert.deepEqual(checkpointById(afterDeleteGet, "water-1").tags, ["water"]);

  await app.close();
});

test("POST inserts a mid-course waypoint by route progress, not after finish", async () => {
  const app = buildApp();
  await app.ready();
  const ownerToken = app.jwt.sign(buildClaims("owner-w11-insert-order"));
  const roomId = await createPaidRoom(app, ownerToken, "mid-course insert");
  const { checkpoints } = load50kCourseWithAids();
  const putResponse = await put50kCourse(app, roomId, ownerToken, checkpoints);
  assert.equal(putResponse.statusCode, 200);
  const before = putResponse.json() as RaceRoom;
  const start = checkpointById(before, "start");
  const aid1 = checkpointById(before, "aid-1");
  const finishBefore = checkpointById(before, "finish");
  assert.ok((start.distanceMetersFromStart ?? 0) < (aid1.distanceMetersFromStart ?? 0));

  const created = await app.inject({
    method: "POST",
    url: `/race-rooms/${roomId}/checkpoints`,
    payload: {
      id: "water-mid",
      title: "Creek before Aid 1",
      latitude: 39.195,
      longitude: -120.25,
      tags: ["water"]
    },
    headers: { authorization: `Bearer ${ownerToken}` }
  });
  assert.equal(created.statusCode, 201);
  const after = created.json() as RaceRoom;
  const ids = after.course?.checkpoints.map((checkpoint) => checkpoint.id) ?? [];
  assert.deepEqual(ids, ["start", "water-mid", "aid-1", "aid-2", "aid-3", "finish"]);

  const water = checkpointById(after, "water-mid");
  const aid1After = checkpointById(after, "aid-1");
  const finishAfter = checkpointById(after, "finish");
  assert.equal(typeof water.distanceMetersFromStart, "number");
  assert.ok((water.distanceMetersFromStart ?? 0) > (start.distanceMetersFromStart ?? 0));
  assert.ok((water.distanceMetersFromStart ?? 0) < (aid1After.distanceMetersFromStart ?? 0));
  assert.equal(finishAfter.distanceMetersFromStart, finishBefore.distanceMetersFromStart);
  assert.deepEqual(water.tags, ["water"]);

  const persisted = await getRoom(app, roomId, ownerToken);
  assert.deepEqual(
    persisted.course?.checkpoints.map((checkpoint) => checkpoint.id),
    ids
  );
  assert.ok(
    (checkpointById(persisted, "water-mid").distanceMetersFromStart ?? 0) <
      (checkpointById(persisted, "aid-1").distanceMetersFromStart ?? 0)
  );

  await app.close();
});

test("DELETE refuses to leave fewer than two checkpoints", async () => {
  const app = buildApp();
  await app.ready();
  const ownerToken = app.jwt.sign(buildClaims("owner-w11-min-cp"));
  const roomId = await createPaidRoom(app, ownerToken, "min two checkpoints");

  const activate = await app.inject({
    method: "PUT",
    url: `/race-rooms/${roomId}/course`,
    payload: {
      course: {
        checkpoints: [
          { id: "cp0", latitude: 41.0, longitude: -71.0, tags: ["aid"] },
          { id: "cp1", latitude: 41.01, longitude: -71.0, tags: ["water"] }
        ]
      },
      routeOverlayLayer: lineStringRouteOverlayForCheckpoints([
        { latitude: 41.0, longitude: -71.0 },
        { latitude: 41.01, longitude: -71.0 }
      ]),
      plannedPaceSecondsPerKm: 600,
      raceStartAt: "2026-05-12T16:00:00.000Z"
    },
    headers: { authorization: `Bearer ${ownerToken}` }
  });
  assert.equal(activate.statusCode, 200);

  const deleted = await app.inject({
    method: "DELETE",
    url: `/race-rooms/${roomId}/checkpoints/cp1`,
    headers: { authorization: `Bearer ${ownerToken}` }
  });
  assert.equal(deleted.statusCode, 400);
  assert.match((deleted.json() as { error: string }).error, /at least two checkpoints/);

  const after = await getRoom(app, roomId, ownerToken);
  assert.deepEqual(
    after.course?.checkpoints.map((checkpoint) => checkpoint.id),
    ["cp0", "cp1"]
  );
  assert.deepEqual(checkpointById(after, "cp0").tags, ["aid"]);
  assert.deepEqual(checkpointById(after, "cp1").tags, ["water"]);

  await app.close();
});

type InjectedResponse = Awaited<ReturnType<TestApp["inject"]>>;

/** A paid race on a four-stop course: its athlete's token, and a crew member's who joined by room code. */
async function createRaceWithCrew(app: TestApp, slug: string) {
  const athleteId = `athlete-${slug}`;
  const athleteToken = app.jwt.sign(buildClaims(athleteId));
  const crewToken = app.jwt.sign(buildClaims(`crew-${slug}`));
  const created = await app.inject({
    method: "POST",
    url: "/race-rooms",
    payload: { teamId: "team-1", athleteId, name: slug, creatorRole: "athlete" },
    headers: { authorization: `Bearer ${athleteToken}` }
  });
  assert.equal(created.statusCode, 201, created.body);
  const roomId = (created.json() as { id: string }).id;
  const paid = await app.inject({
    method: "POST",
    url: `/race-rooms/${roomId}/entitlement`,
    payload: { status: "paid" },
    headers: { authorization: `Bearer ${athleteToken}` }
  });
  assert.equal(paid.statusCode, 200, paid.body);
  const checkpoints = [
    { id: "start", latitude: 41.0, longitude: -71.0 },
    { id: "aid-1", latitude: 41.01, longitude: -71.0 },
    { id: "aid-2", latitude: 41.02, longitude: -71.0 },
    { id: "finish", latitude: 41.03, longitude: -71.0 }
  ];
  const course = await app.inject({
    method: "PUT",
    url: `/race-rooms/${roomId}/course`,
    payload: {
      course: { checkpoints },
      routeOverlayLayer: lineStringRouteOverlayForCheckpoints(checkpoints),
      plannedPaceSecondsPerKm: 600,
      raceStartAt: new Date(Date.now() - 60 * 60 * 1000).toISOString()
    },
    headers: { authorization: `Bearer ${athleteToken}` }
  });
  assert.equal(course.statusCode, 200, course.body);
  const joined = await app.inject({
    method: "POST",
    url: "/race-rooms/join-by-code",
    payload: { roomCode: (created.json() as RaceRoom).joinCode },
    headers: { authorization: `Bearer ${crewToken}` }
  });
  assert.equal(joined.statusCode, 200, joined.body);
  return { roomId, athleteToken, crewToken };
}

/**
 * Send `edits` in order while the runner's ping is still being stored, so each one reads the room
 * and then waits its turn behind that ping, and let the ping finish. Returns the edits' responses.
 */
async function editWhilePingIsStored(
  app: TestApp,
  roomId: string,
  athleteToken: string,
  edits: Array<() => Promise<InjectedResponse>>
): Promise<InjectedResponse[]> {
  let releasePing!: () => void;
  const pingGate = new Promise<void>((resolve) => {
    releasePing = resolve;
  });
  let pingHolding!: () => void;
  const pingEntered = new Promise<void>((resolve) => {
    pingHolding = resolve;
  });
  setPingProjectionCommitDelayForTests(roomId, async () => {
    pingHolding();
    await pingGate;
  });
  let queued: (() => void) | undefined;
  setRoomRuntimeLockWaitForTests((waitingRoomId) => {
    if (waitingRoomId === roomId) queued?.();
  });
  try {
    const ping = app.inject({
      method: "POST",
      url: `/race-rooms/${roomId}/pings`,
      payload: { latitude: 41.002, longitude: -71.0, recordedAt: new Date().toISOString() },
      headers: { authorization: `Bearer ${athleteToken}` }
    });
    await pingEntered;
    const responses: Array<Promise<InjectedResponse>> = [];
    for (const edit of edits) {
      const waiting = new Promise<void>((resolve) => {
        queued = resolve;
      });
      responses.push(edit());
      await waiting;
    }
    releasePing();
    assert.equal((await ping).statusCode, 201);
    return await Promise.all(responses);
  } finally {
    releasePing();
    setPingProjectionCommitDelayForTests(roomId, undefined);
    setRoomRuntimeLockWaitForTests(undefined);
  }
}

test("two crew adding aid stations at the same moment both keep theirs", { timeout: 15_000 }, async () => {
  const app = buildApp();
  await app.ready();
  try {
    const { roomId, athleteToken, crewToken } = await createRaceWithCrew(app, "two-adds");
    const add = (id: string, latitude: number, token: string) => () =>
      app.inject({
        method: "POST",
        url: `/race-rooms/${roomId}/checkpoints`,
        payload: { id, title: id, latitude, longitude: -71.0 },
        headers: { authorization: `Bearer ${token}` }
      });
    const [first, second] = await editWhilePingIsStored(app, roomId, athleteToken, [
      add("water-a", 41.005, athleteToken),
      add("water-b", 41.015, crewToken)
    ]);
    assert.equal(first!.statusCode, 201, first!.body);
    assert.equal(second!.statusCode, 201, second!.body);

    const expected = ["start", "water-a", "aid-1", "water-b", "aid-2", "finish"];
    const room = await getRoom(app, roomId, crewToken);
    assert.deepEqual(room.course?.checkpoints.map((checkpoint) => checkpoint.id), expected);
    assert.deepEqual(
      (second!.json() as RaceRoom).course?.checkpoints.map((checkpoint) => checkpoint.id),
      expected,
      "the second phone is sent the course as saved"
    );
  } finally {
    await app.close();
  }
});

test("a planned stop saved just before another crew member adds an aid station is kept", { timeout: 15_000 }, async () => {
  const app = buildApp();
  await app.ready();
  try {
    const { roomId, athleteToken, crewToken } = await createRaceWithCrew(app, "stop-then-add");
    const [stops, added] = await editWhilePingIsStored(app, roomId, athleteToken, [
      () =>
        app.inject({
          method: "PATCH",
          url: `/race-rooms/${roomId}/checkpoint-stops`,
          payload: { stops: [{ checkpointId: "aid-2", plannedStopSeconds: 900 }] },
          headers: { authorization: `Bearer ${athleteToken}` }
        }),
      () =>
        app.inject({
          method: "POST",
          url: `/race-rooms/${roomId}/checkpoints`,
          payload: { id: "water-a", latitude: 41.005, longitude: -71.0 },
          headers: { authorization: `Bearer ${crewToken}` }
        })
    ]);
    assert.equal(stops!.statusCode, 200, stops!.body);
    assert.equal(added!.statusCode, 201, added!.body);

    const room = await getRoom(app, roomId, crewToken);
    assert.equal(checkpointById(room, "aid-2").plannedStopSeconds, 900);
    checkpointById(room, "water-a");
  } finally {
    await app.close();
  }
});

test("an aid station checked in just before its delete is applied is not removed", { timeout: 15_000 }, async () => {
  const app = buildApp();
  await app.ready();
  try {
    const { roomId, athleteToken, crewToken } = await createRaceWithCrew(app, "checkin-then-delete");
    const now = Date.now();
    const [checkIn, deleted] = await editWhilePingIsStored(app, roomId, athleteToken, [
      () =>
        app.inject({
          method: "POST",
          url: `/race-rooms/${roomId}/checkpoints/aid-1/manual-stop`,
          payload: {
            arrivalAt: new Date(now - 20 * 60 * 1000).toISOString(),
            departureAt: new Date(now - 10 * 60 * 1000).toISOString()
          },
          headers: { authorization: `Bearer ${crewToken}` }
        }),
      () =>
        app.inject({
          method: "DELETE",
          url: `/race-rooms/${roomId}/checkpoints/aid-1`,
          headers: { authorization: `Bearer ${athleteToken}` }
        })
    ]);
    assert.equal(checkIn!.statusCode, 200, checkIn!.body);
    assert.equal(deleted!.statusCode, 400, deleted!.body);
    assert.match((deleted!.json() as { error: string }).error, /visited checkpoint: aid-1/);
    checkpointById(await getRoom(app, roomId, crewToken), "aid-1");
  } finally {
    await app.close();
  }
});
