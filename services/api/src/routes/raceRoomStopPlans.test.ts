import test from "node:test";
import assert from "node:assert/strict";
import { buildApp } from "../app.js";
import { getRoomPersistenceMode, isRoomPersistenceEnabled, loadRaceRoom } from "../lib/roomPersistence.js";
import { runStepsInFreshProcess } from "../lib/testFreshProcess.js";
import { load50kCourseWithAids } from "../lib/testCourseRouteLayer.js";
import {
  ingestPersistedRaceRoomWithoutClobberForTests,
  ingestPersistedRaceRoomsWithoutClobberForTests
} from "./raceRooms.js";
import type {
  CrewScheduleSheet,
  RaceCourseCheckpoint,
  RaceRoom,
  RaceRoomStopPlan,
  StopPlanNote
} from "@crewcue/contracts";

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

function geometryFingerprint(checkpoint: RaceCourseCheckpoint) {
  return {
    latitude: checkpoint.latitude,
    longitude: checkpoint.longitude,
    distanceMetersFromStart: checkpoint.distanceMetersFromStart,
    plannedStopSeconds: checkpoint.plannedStopSeconds,
    tags: checkpoint.tags,
    title: checkpoint.title
  };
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

async function put50kCourse(app: TestApp, roomId: string, ownerToken: string) {
  const fixture = load50kCourseWithAids();
  const response = await app.inject({
    method: "PUT",
    url: `/race-rooms/${roomId}/course`,
    payload: {
      plannedPaceSecondsPerKm: fixture.plannedPaceSecondsPerKm,
      course: { checkpoints: fixture.checkpoints },
      routeOverlayLayer: fixture.routeOverlayLayer,
      raceStartAt: RACE_START_AT
    },
    headers: { authorization: `Bearer ${ownerToken}` }
  });
  assert.equal(response.statusCode, 200);
  return response.json() as RaceRoom;
}

async function getRoom(app: TestApp, roomId: string, token: string): Promise<RaceRoom> {
  const getResponse = await app.inject({
    method: "GET",
    url: `/race-rooms/${roomId}`,
    headers: { authorization: `Bearer ${token}` }
  });
  assert.equal(getResponse.statusCode, 200);
  return (getResponse.json() as { room: RaceRoom }).room;
}

async function getMyRooms(app: TestApp, token: string): Promise<RaceRoom[]> {
  const response = await app.inject({
    method: "GET",
    url: "/race-rooms/mine",
    headers: { authorization: `Bearer ${token}` }
  });
  assert.equal(response.statusCode, 200);
  return (response.json() as { rooms: RaceRoom[] }).rooms;
}

async function getStopPlans(app: TestApp, roomId: string, token: string) {
  return app.inject({
    method: "GET",
    url: `/race-rooms/${roomId}/stop-plans`,
    headers: { authorization: `Bearer ${token}` }
  });
}

async function getStopPlan(app: TestApp, roomId: string, checkpointId: string, token: string) {
  return app.inject({
    method: "GET",
    url: `/race-rooms/${roomId}/stop-plans/${checkpointId}`,
    headers: { authorization: `Bearer ${token}` }
  });
}

async function putStopPlan(
  app: TestApp,
  roomId: string,
  checkpointId: string,
  token: string,
  payload: object | string,
  extraHeaders: Record<string, string> = {}
) {
  return app.inject({
    method: "PUT",
    url: `/race-rooms/${roomId}/stop-plans/${checkpointId}`,
    payload,
    headers: { authorization: `Bearer ${token}`, ...extraHeaders }
  });
}

type StopPlanBody = {
  roomId: string;
  checkpointId: string;
  delayOverrideSeconds?: number;
  athleteNotes?: StopPlanNote;
  planNotes?: StopPlanNote;
};

test("EC1 omitted optional notes/delay leave overlay empty and waypoint unchanged", async () => {
  const app = buildApp();
  await app.ready();
  const ownerToken = app.jwt.sign(buildClaims("owner-w12-ec1"));
  const roomId = await createPaidRoom(app, ownerToken, "EC1 omitted overlay");
  const seeded = await put50kCourse(app, roomId, ownerToken);
  assert.deepEqual(
    seeded.course?.checkpoints.map((checkpoint) => checkpoint.id),
    [...GOLDEN_CHECKPOINT_IDS]
  );
  const beforeAid2 = geometryFingerprint(checkpointById(seeded, "aid-2"));

  const listBefore = await getStopPlans(app, roomId, ownerToken);
  assert.equal(listBefore.statusCode, 200);
  assert.deepEqual(listBefore.json(), { roomId, stopPlans: [] });

  const getBefore = await getStopPlan(app, roomId, "aid-2", ownerToken);
  assert.equal(getBefore.statusCode, 200);
  assert.deepEqual(getBefore.json(), { roomId, checkpointId: "aid-2" });

  const putEmpty = await putStopPlan(app, roomId, "aid-2", ownerToken, {});
  assert.equal(putEmpty.statusCode, 200);
  assert.deepEqual(putEmpty.json(), { roomId, checkpointId: "aid-2" });

  const getAfter = await getStopPlan(app, roomId, "aid-2", ownerToken);
  assert.equal(getAfter.statusCode, 200);
  assert.deepEqual(getAfter.json(), { roomId, checkpointId: "aid-2" });
  assert.equal((getAfter.json() as StopPlanBody).delayOverrideSeconds, undefined);
  assert.equal((getAfter.json() as StopPlanBody).athleteNotes, undefined);
  assert.equal((getAfter.json() as StopPlanBody).planNotes, undefined);

  const roomAfter = await getRoom(app, roomId, ownerToken);
  assert.equal(roomAfter.stopPlans, undefined);
  assert.deepEqual(geometryFingerprint(checkpointById(roomAfter, "aid-2")), beforeAid2);
  assert.equal("athleteNotes" in (checkpointById(roomAfter, "aid-2") as object), false);

  await app.close();
});

test("EC2 invalid delay returns 400 and leaves persisted overlay unchanged", async () => {
  const app = buildApp();
  await app.ready();
  const ownerToken = app.jwt.sign(buildClaims("owner-w12-ec2"));
  const roomId = await createPaidRoom(app, ownerToken, "EC2 invalid delay");
  const course = await put50kCourse(app, roomId, ownerToken);
  const plannedBefore = checkpointById(course, "aid-2").plannedStopSeconds;

  const seeded = await putStopPlan(app, roomId, "aid-2", ownerToken, {
    delayOverrideSeconds: 120,
    planNotes: { id: "note-plan-aid-2", body: "Crew at mile 20" }
  });
  assert.equal(seeded.statusCode, 200);
  const before = seeded.json() as StopPlanBody;

  for (const invalid of [-1, "120", true, { seconds: 120 }]) {
    const denied = await putStopPlan(app, roomId, "aid-2", ownerToken, { delayOverrideSeconds: invalid });
    assert.equal(denied.statusCode, 400, `expected 400 for ${String(invalid)}`);
  }

  const extraField = await putStopPlan(app, roomId, "aid-2", ownerToken, {
    delayOverrideSeconds: 999,
    unexpected: true
  });
  assert.equal(extraField.statusCode, 400);

  const corrupt = await app.inject({
    method: "PUT",
    url: `/race-rooms/${roomId}/stop-plans/aid-2`,
    headers: {
      authorization: `Bearer ${ownerToken}`,
      "content-type": "application/json"
    },
    payload: '{"delayOverrideSeconds":'
  });
  assert.equal(corrupt.statusCode, 400);

  const after = await getStopPlan(app, roomId, "aid-2", ownerToken);
  assert.equal(after.statusCode, 200);
  assert.deepEqual(after.json(), before);
  assert.equal((after.json() as StopPlanBody).delayOverrideSeconds, 120);

  const room = await getRoom(app, roomId, ownerToken);
  assert.equal(checkpointById(room, "aid-2").plannedStopSeconds, plannedBefore);

  await app.close();
});

test("EC3 unauthorized and unpaid callers cannot write; crew_member can write; members can read", async () => {
  const app = buildApp();
  await app.ready();
  const ownerToken = app.jwt.sign(buildClaims("owner-w12-ec3"));
  const strangerToken = app.jwt.sign(buildClaims("stranger-w12-ec3"));
  const crewToken = app.jwt.sign(buildClaims("crew-w12-ec3"));
  const roomId = await createPaidRoom(app, ownerToken, "EC3 authz overlay");
  await put50kCourse(app, roomId, ownerToken);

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

  const payload = { delayOverrideSeconds: 90, athleteNotes: { body: "should not persist" } };

  const unauthPut = await app.inject({
    method: "PUT",
    url: `/race-rooms/${roomId}/stop-plans/aid-1`,
    payload
  });
  assert.equal(unauthPut.statusCode, 401);

  const strangerPut = await putStopPlan(app, roomId, "aid-1", strangerToken, payload);
  assert.equal(strangerPut.statusCode, 403);

  const afterDenied = await getStopPlan(app, roomId, "aid-1", ownerToken);
  assert.equal(afterDenied.statusCode, 200);
  assert.deepEqual(afterDenied.json(), { roomId, checkpointId: "aid-1" });

  // A crew member may write stop plans: PUT, PATCH, then DELETE.
  const crewPut = await putStopPlan(app, roomId, "aid-1", crewToken, payload);
  assert.equal(crewPut.statusCode, 200, crewPut.body);
  const crewPatch = await app.inject({
    method: "PATCH",
    url: `/race-rooms/${roomId}/stop-plans/aid-1`,
    payload: { delayOverrideSeconds: 60 },
    headers: { authorization: `Bearer ${crewToken}` }
  });
  assert.equal(crewPatch.statusCode, 200, crewPatch.body);
  const crewDelete = await app.inject({
    method: "DELETE",
    url: `/race-rooms/${roomId}/stop-plans/aid-1`,
    headers: { authorization: `Bearer ${crewToken}` }
  });
  assert.equal(crewDelete.statusCode, 200, crewDelete.body);

  const ownerPut = await putStopPlan(app, roomId, "aid-1", ownerToken, { delayOverrideSeconds: 45 });
  assert.equal(ownerPut.statusCode, 200);

  const crewRead = await getStopPlan(app, roomId, "aid-1", crewToken);
  assert.equal(crewRead.statusCode, 200);
  assert.equal((crewRead.json() as StopPlanBody).delayOverrideSeconds, 45);

  const unpay = await app.inject({
    method: "POST",
    url: `/race-rooms/${roomId}/entitlement`,
    payload: { status: "unpaid" },
    headers: { authorization: `Bearer ${ownerToken}` }
  });
  assert.equal(unpay.statusCode, 200);
  const unpaidWrite = await putStopPlan(app, roomId, "aid-1", ownerToken, { delayOverrideSeconds: 999 });
  assert.equal(unpaidWrite.statusCode, 402);
  assert.equal((unpaidWrite.json() as { error: string }).error, "Entitlement unpaid");
  const crewUnpaidWrite = await putStopPlan(app, roomId, "aid-1", crewToken, { delayOverrideSeconds: 999 });
  assert.equal(crewUnpaidWrite.statusCode, 402, crewUnpaidWrite.body);

  const repay = await app.inject({
    method: "POST",
    url: `/race-rooms/${roomId}/entitlement`,
    payload: { status: "paid" },
    headers: { authorization: `Bearer ${ownerToken}` }
  });
  assert.equal(repay.statusCode, 200);
  const afterUnpaid = await getStopPlan(app, roomId, "aid-1", ownerToken);
  assert.equal(afterUnpaid.statusCode, 200);
  assert.equal((afterUnpaid.json() as StopPlanBody).delayOverrideSeconds, 45);

  await app.close();
});

test("EC4 idempotent write replay returns the stored overlay response", async () => {
  const app = buildApp();
  await app.ready();
  const ownerToken = app.jwt.sign(buildClaims("owner-w12-ec4"));
  const roomId = await createPaidRoom(app, ownerToken, "EC4 idempotent overlay");
  await put50kCourse(app, roomId, ownerToken);
  const headers = { "idempotency-key": "w12-stop-plan-replay" };
  const payload = {
    delayOverrideSeconds: 120,
    planNotes: { id: "note-plan-aid-2", body: "Drop bag left side" }
  };

  const first = await putStopPlan(app, roomId, "aid-2", ownerToken, payload, headers);
  assert.equal(first.statusCode, 200);
  const firstBody = first.json() as StopPlanBody;
  assert.equal(firstBody.delayOverrideSeconds, 120);
  assert.equal(firstBody.planNotes?.id, "note-plan-aid-2");

  const replay = await putStopPlan(app, roomId, "aid-2", ownerToken, payload, headers);
  assert.equal(replay.statusCode, 200);
  assert.deepEqual(replay.json(), first.json());

  const after = await getStopPlan(app, roomId, "aid-2", ownerToken);
  assert.equal(after.statusCode, 200);
  assert.deepEqual(after.json(), firstBody);

  await app.close();
});

test("EC5 duplicate upsert is idempotent with stable note ids and room-scoped overlays", async () => {
  const app = buildApp();
  await app.ready();
  const ownerToken = app.jwt.sign(buildClaims("owner-w12-ec5"));
  const roomA = await createPaidRoom(app, ownerToken, "EC5 room A");
  const roomB = await createPaidRoom(app, ownerToken, "EC5 room B");
  await put50kCourse(app, roomA, ownerToken);
  await put50kCourse(app, roomB, ownerToken);

  const payload = {
    delayOverrideSeconds: 60,
    athleteNotes: { body: "Walk the hill" },
    planNotes: { id: "note-plan-aid-3", body: "Crew car at lot B" }
  };

  const first = await putStopPlan(app, roomA, "aid-3", ownerToken, payload);
  assert.equal(first.statusCode, 200);
  const firstBody = first.json() as StopPlanBody;
  assert.equal(typeof firstBody.athleteNotes?.id, "string");
  assert.ok((firstBody.athleteNotes?.id ?? "").length > 0);
  assert.equal(firstBody.planNotes?.id, "note-plan-aid-3");

  const second = await putStopPlan(app, roomA, "aid-3", ownerToken, payload);
  assert.equal(second.statusCode, 200);
  const secondBody = second.json() as StopPlanBody;
  assert.equal(secondBody.athleteNotes?.id, firstBody.athleteNotes?.id);
  assert.equal(secondBody.planNotes?.id, "note-plan-aid-3");
  assert.deepEqual(secondBody, firstBody);

  const after = await getStopPlan(app, roomA, "aid-3", ownerToken);
  assert.equal(after.statusCode, 200);
  assert.deepEqual(after.json(), firstBody);

  const roomBGet = await getStopPlan(app, roomB, "aid-3", ownerToken);
  assert.equal(roomBGet.statusCode, 200);
  assert.deepEqual(roomBGet.json(), { roomId: roomB, checkpointId: "aid-3" });

  const listA = await getStopPlans(app, roomA, ownerToken);
  const listB = await getStopPlans(app, roomB, ownerToken);
  assert.equal((listA.json() as { stopPlans: RaceRoomStopPlan[] }).stopPlans.length, 1);
  assert.deepEqual((listB.json() as { stopPlans: RaceRoomStopPlan[] }).stopPlans, []);

  await app.close();
});

test("EC6 delay is extra seconds and notes have no timezone fields", async () => {
  const app = buildApp();
  await app.ready();
  const ownerToken = app.jwt.sign(buildClaims("owner-w12-ec6"));
  const roomId = await createPaidRoom(app, ownerToken, "EC6 seconds");
  const seeded = await put50kCourse(app, roomId, ownerToken);
  const beforeAid2 = geometryFingerprint(checkpointById(seeded, "aid-2"));
  const plannedBefore = checkpointById(seeded, "aid-2").plannedStopSeconds;

  const put = await putStopPlan(app, roomId, "aid-2", ownerToken, {
    delayOverrideSeconds: 120,
    planNotes: { id: "note-plan-aid-2", body: "Extra 2 minutes for drop bag" }
  });
  assert.equal(put.statusCode, 200);
  const body = put.json() as StopPlanBody;
  assert.equal(body.delayOverrideSeconds, 120);
  assert.equal(typeof body.delayOverrideSeconds, "number");
  assert.equal("timezone" in (body.planNotes as object), false);
  assert.equal("clockArrivalAt" in body, false);

  const after = await getStopPlan(app, roomId, "aid-2", ownerToken);
  assert.equal(after.statusCode, 200);
  assert.equal((after.json() as StopPlanBody).delayOverrideSeconds, 120);

  const room = await getRoom(app, roomId, ownerToken);
  const aid2 = checkpointById(room, "aid-2");
  assert.equal(aid2.plannedStopSeconds, plannedBefore);
  assert.deepEqual(geometryFingerprint(aid2), beforeAid2);
  assert.equal("delayOverrideSeconds" in aid2, false);

  const patchTitle = await app.inject({
    method: "PATCH",
    url: `/race-rooms/${roomId}/checkpoints/aid-2`,
    payload: { title: "Aid 2" },
    headers: { authorization: `Bearer ${ownerToken}` }
  });
  assert.equal(patchTitle.statusCode, 200);
  const afterTitle = await getStopPlan(app, roomId, "aid-2", ownerToken);
  assert.equal((afterTitle.json() as StopPlanBody).delayOverrideSeconds, 120);
  const roomAfterTitle = await getRoom(app, roomId, ownerToken);
  assert.equal(checkpointById(roomAfterTitle, "aid-2").plannedStopSeconds, plannedBefore);
  assert.equal(checkpointById(roomAfterTitle, "aid-2").latitude, beforeAid2.latitude);

  if (isRoomPersistenceEnabled()) {
    const persisted = await loadRaceRoom(roomId);
    assert.ok(persisted, "postgres payload missing after overlay upsert");
    const overlay = persisted.stopPlans?.find((plan) => plan.checkpointId === "aid-2");
    assert.equal(overlay?.delayOverrideSeconds, 120);
    assert.equal(overlay?.planNotes?.id, "note-plan-aid-2");
    assert.equal("delayOverrideSeconds" in checkpointById(persisted, "aid-2"), false);
  }

  await app.close();
});

test("EC7 unknown checkpoint or room returns 404 and creates no overlay row", async () => {
  const app = buildApp();
  await app.ready();
  const ownerToken = app.jwt.sign(buildClaims("owner-w12-ec7"));
  const roomId = await createPaidRoom(app, ownerToken, "EC7 missing checkpoint");
  await put50kCourse(app, roomId, ownerToken);

  const missingCp = await putStopPlan(app, roomId, "not-a-checkpoint", ownerToken, {
    delayOverrideSeconds: 30,
    athleteNotes: { id: "note-athlete-missing", body: "should not persist" }
  });
  assert.equal(missingCp.statusCode, 404);

  const getMissing = await getStopPlan(app, roomId, "not-a-checkpoint", ownerToken);
  assert.equal(getMissing.statusCode, 404);

  const list = await getStopPlans(app, roomId, ownerToken);
  assert.equal(list.statusCode, 200);
  assert.deepEqual((list.json() as { stopPlans: RaceRoomStopPlan[] }).stopPlans, []);

  const room = await getRoom(app, roomId, ownerToken);
  assert.equal(room.stopPlans, undefined);
  assert.equal(room.course?.checkpoints.some((checkpoint) => checkpoint.id === "not-a-checkpoint"), false);

  const missingRoomPut = await putStopPlan(app, "missing-room", "aid-1", ownerToken, { delayOverrideSeconds: 10 });
  assert.equal(missingRoomPut.statusCode, 404);
  const missingRoomGet = await getStopPlans(app, "missing-room", ownerToken);
  assert.equal(missingRoomGet.statusCode, 404);

  await app.close();
});

test("EC8 clearing delay/notes removes the overlay and keeps the waypoint", async () => {
  const app = buildApp();
  await app.ready();
  const ownerToken = app.jwt.sign(buildClaims("owner-w12-ec8"));
  const roomId = await createPaidRoom(app, ownerToken, "EC8 clear overlay");
  const seeded = await put50kCourse(app, roomId, ownerToken);
  const beforeAid1 = geometryFingerprint(checkpointById(seeded, "aid-1"));
  const beforeAid3 = geometryFingerprint(checkpointById(seeded, "aid-3"));

  const putAid1 = await putStopPlan(app, roomId, "aid-1", ownerToken, {
    delayOverrideSeconds: 15,
    athleteNotes: { id: "note-athlete-aid-1", body: "Fill bottles" }
  });
  assert.equal(putAid1.statusCode, 200);
  const putAid3 = await putStopPlan(app, roomId, "aid-3", ownerToken, {
    delayOverrideSeconds: 480,
    planNotes: { id: "note-plan-aid-3", body: "Long crew stop" },
    athleteNotes: { id: "note-athlete-aid-3", body: "Change socks" }
  });
  assert.equal(putAid3.statusCode, 200);

  const clearDelay = await app.inject({
    method: "PATCH",
    url: `/race-rooms/${roomId}/stop-plans/aid-1`,
    payload: { delayOverrideSeconds: null, athleteNotes: null },
    headers: { authorization: `Bearer ${ownerToken}` }
  });
  assert.equal(clearDelay.statusCode, 200);
  const afterNull = await getStopPlan(app, roomId, "aid-1", ownerToken);
  assert.equal(afterNull.statusCode, 200);
  assert.deepEqual(afterNull.json(), { roomId, checkpointId: "aid-1" });

  const emptyBodyClears = await putStopPlan(app, roomId, "aid-3", ownerToken, {
    planNotes: { id: "note-plan-aid-3", body: "   " },
    athleteNotes: { body: "" }
  });
  assert.equal(emptyBodyClears.statusCode, 200);
  assert.equal((emptyBodyClears.json() as StopPlanBody).planNotes, undefined);
  assert.equal((emptyBodyClears.json() as StopPlanBody).athleteNotes, undefined);
  assert.equal((emptyBodyClears.json() as StopPlanBody).delayOverrideSeconds, 480);

  const deleted = await app.inject({
    method: "DELETE",
    url: `/race-rooms/${roomId}/stop-plans/aid-3`,
    headers: { authorization: `Bearer ${ownerToken}` }
  });
  assert.equal(deleted.statusCode, 200);
  const afterDelete = await getStopPlan(app, roomId, "aid-3", ownerToken);
  assert.equal(afterDelete.statusCode, 200);
  assert.deepEqual(afterDelete.json(), { roomId, checkpointId: "aid-3" });

  const list = await getStopPlans(app, roomId, ownerToken);
  assert.deepEqual((list.json() as { stopPlans: RaceRoomStopPlan[] }).stopPlans, []);

  const room = await getRoom(app, roomId, ownerToken);
  assert.equal(room.stopPlans, undefined);
  assert.deepEqual(geometryFingerprint(checkpointById(room, "aid-1")), beforeAid1);
  assert.deepEqual(geometryFingerprint(checkpointById(room, "aid-3")), beforeAid3);
  assert.ok(room.course?.checkpoints.some((checkpoint) => checkpoint.id === "aid-1"));
  assert.ok(room.course?.checkpoints.some((checkpoint) => checkpoint.id === "aid-3"));

  await app.close();
});

test("GET list omits overlays for deleted checkpoints and saveRaceRoom prunes the room document", async () => {
  const app = buildApp();
  await app.ready();
  const ownerToken = app.jwt.sign(buildClaims("owner-w12-orphan"));
  const roomId = await createPaidRoom(app, ownerToken, "orphan overlay prune");
  await put50kCourse(app, roomId, ownerToken);

  const putAid1 = await putStopPlan(app, roomId, "aid-1", ownerToken, { delayOverrideSeconds: 15 });
  assert.equal(putAid1.statusCode, 200);
  const putAid2 = await putStopPlan(app, roomId, "aid-2", ownerToken, {
    delayOverrideSeconds: 120,
    planNotes: { id: "note-plan-aid-2", body: "Should vanish with the waypoint" }
  });
  assert.equal(putAid2.statusCode, 200);

  const deleted = await app.inject({
    method: "DELETE",
    url: `/race-rooms/${roomId}/checkpoints/aid-2`,
    headers: { authorization: `Bearer ${ownerToken}` }
  });
  assert.equal(deleted.statusCode, 200);

  const list = await getStopPlans(app, roomId, ownerToken);
  assert.equal(list.statusCode, 200);
  const listed = (list.json() as { stopPlans: RaceRoomStopPlan[] }).stopPlans;
  assert.deepEqual(
    listed.map((plan) => plan.checkpointId),
    ["aid-1"]
  );
  assert.equal(listed[0]?.delayOverrideSeconds, 15);

  const getDeleted = await getStopPlan(app, roomId, "aid-2", ownerToken);
  assert.equal(getDeleted.statusCode, 404);

  const remaining = await getStopPlan(app, roomId, "aid-1", ownerToken);
  assert.equal(remaining.statusCode, 200);
  assert.equal((remaining.json() as StopPlanBody).delayOverrideSeconds, 15);

  const room = await getRoom(app, roomId, ownerToken);
  assert.equal(room.course?.checkpoints.some((checkpoint) => checkpoint.id === "aid-2"), false);
  assert.ok(room.course?.checkpoints.some((checkpoint) => checkpoint.id === "aid-1"));
  assert.deepEqual(
    (room.stopPlans ?? []).map((plan) => plan.checkpointId),
    ["aid-1"]
  );

  if (isRoomPersistenceEnabled()) {
    const persisted = await loadRaceRoom(roomId);
    assert.deepEqual(
      (persisted?.stopPlans ?? []).map((plan) => plan.checkpointId),
      ["aid-1"]
    );
  }

  await app.close();
});

test("stale GET /mine snapshot does not wipe a newer stop-plan on the next write", async () => {
  const app = buildApp();
  await app.ready();
  const ownerToken = app.jwt.sign(buildClaims("owner-list-clobber"));
  const roomId = await createPaidRoom(app, ownerToken, "list cache clobber");
  await put50kCourse(app, roomId, ownerToken);

  const first = await putStopPlan(app, roomId, "aid-1", ownerToken, {
    planNotes: { id: "note-aid-1", body: "Drop bag at aid 1" }
  });
  assert.equal(first.statusCode, 200);

  const roomAfterFirst = await getRoom(app, roomId, ownerToken);
  const staleListSnapshot: RaceRoom = { ...roomAfterFirst };
  delete staleListSnapshot.stopPlans;
  // Late list continuation: a SELECT started before the aid-1 write committed.
  ingestPersistedRaceRoomsWithoutClobberForTests([staleListSnapshot]);

  const roomsAfterLateList = await getMyRooms(app, ownerToken);
  const listedRoom = roomsAfterLateList.find((room) => room.id === roomId);
  assert.ok(listedRoom);
  assert.equal(
    listedRoom.stopPlans?.find((plan) => plan.checkpointId === "aid-1")?.planNotes?.body,
    "Drop bag at aid 1"
  );

  const second = await putStopPlan(app, roomId, "aid-2", ownerToken, {
    planNotes: { id: "note-aid-2", body: "Crew at aid 2" }
  });
  assert.equal(second.statusCode, 200);

  const plans = await getStopPlans(app, roomId, ownerToken);
  assert.equal(plans.statusCode, 200);
  const overlay = (plans.json() as { stopPlans: RaceRoomStopPlan[] }).stopPlans;
  assert.equal(overlay.find((plan) => plan.checkpointId === "aid-1")?.planNotes?.body, "Drop bag at aid 1");
  assert.equal(overlay.find((plan) => plan.checkpointId === "aid-2")?.planNotes?.body, "Crew at aid 2");

  if (isRoomPersistenceEnabled()) {
    const persisted = await loadRaceRoom(roomId);
    assert.equal(
      persisted?.stopPlans?.find((plan) => plan.checkpointId === "aid-1")?.planNotes?.body,
      "Drop bag at aid 1"
    );
    assert.equal(
      persisted?.stopPlans?.find((plan) => plan.checkpointId === "aid-2")?.planNotes?.body,
      "Crew at aid 2"
    );
  }

  await app.close();
});

test("stale getRaceRoom hydrate does not wipe a newer stop-plan on the next write", async () => {
  const app = buildApp();
  await app.ready();
  const ownerToken = app.jwt.sign(buildClaims("owner-get-clobber"));
  const roomId = await createPaidRoom(app, ownerToken, "getRaceRoom cache clobber");
  await put50kCourse(app, roomId, ownerToken);

  const first = await putStopPlan(app, roomId, "aid-1", ownerToken, {
    planNotes: { id: "note-aid-1", body: "Drop bag at aid 1" }
  });
  assert.equal(first.statusCode, 200);

  const roomAfterFirst = await getRoom(app, roomId, ownerToken);
  const staleGetSnapshot: RaceRoom = { ...roomAfterFirst };
  delete staleGetSnapshot.stopPlans;
  // Late getRaceRoom continuation: cache-miss SELECT started before the aid-1 write
  // committed (typical after API restart when schedule/course GETs race a stop-plan PUT).
  const liveAfterHydrate = ingestPersistedRaceRoomWithoutClobberForTests(staleGetSnapshot);
  assert.equal(
    liveAfterHydrate.stopPlans?.find((plan) => plan.checkpointId === "aid-1")?.planNotes?.body,
    "Drop bag at aid 1"
  );

  const second = await putStopPlan(app, roomId, "aid-2", ownerToken, {
    planNotes: { id: "note-aid-2", body: "Crew at aid 2" }
  });
  assert.equal(second.statusCode, 200);

  const plans = await getStopPlans(app, roomId, ownerToken);
  assert.equal(plans.statusCode, 200);
  const overlay = (plans.json() as { stopPlans: RaceRoomStopPlan[] }).stopPlans;
  assert.equal(overlay.find((plan) => plan.checkpointId === "aid-1")?.planNotes?.body, "Drop bag at aid 1");
  assert.equal(overlay.find((plan) => plan.checkpointId === "aid-2")?.planNotes?.body, "Crew at aid 2");

  if (isRoomPersistenceEnabled()) {
    const persisted = await loadRaceRoom(roomId);
    assert.equal(
      persisted?.stopPlans?.find((plan) => plan.checkpointId === "aid-1")?.planNotes?.body,
      "Drop bag at aid 1"
    );
    assert.equal(
      persisted?.stopPlans?.find((plan) => plan.checkpointId === "aid-2")?.planNotes?.body,
      "Crew at aid 2"
    );
  }

  await app.close();
});

test(
  "the runner's aid-station plan reaches crew unchanged after an API restart, and a crew edit then keeps it (Postgres)",
  { skip: getRoomPersistenceMode() !== "postgres" && "needs Postgres (test:pg)", timeout: 60_000 },
  async () => {
    const app = buildApp();
    await app.ready();
    const owner = "owner-stopplan-restart";
    const crew = "crew-stopplan-restart";
    const ownerToken = app.jwt.sign(buildClaims(owner));
    const crewToken = app.jwt.sign(buildClaims(crew));
    const roomId = await createPaidRoom(app, ownerToken, "Aid plan survives restart");
    const seeded = await put50kCourse(app, roomId, ownerToken);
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

    const schedule = async (token: string) => {
      const response = await app.inject({
        method: "GET",
        url: `/race-rooms/${roomId}/schedule`,
        headers: { authorization: `Bearer ${token}` }
      });
      assert.equal(response.statusCode, 200);
      return response.json() as CrewScheduleSheet;
    };
    const baseline = await schedule(crewToken);
    const aid1PlannedBefore = checkpointById(seeded, "aid-1").plannedStopSeconds ?? 0;

    // The runner plans a 10-minute stop at aid 1, and 4 extra minutes plus notes at aid 2.
    const stops = await app.inject({
      method: "PATCH",
      url: `/race-rooms/${roomId}/checkpoint-stops`,
      payload: { stops: [{ checkpointId: "aid-1", plannedStopSeconds: 600 }] },
      headers: { authorization: `Bearer ${ownerToken}` }
    });
    assert.equal(stops.statusCode, 200);
    const aid2Plan = await putStopPlan(app, roomId, "aid-2", ownerToken, {
      delayOverrideSeconds: 240,
      athleteNotes: { body: "Swap to the dry socks in the drop bag" },
      planNotes: { id: "note-plan-aid-2-restart", body: "Crew car on the left past the tent" }
    });
    assert.equal(aid2Plan.statusCode, 200);

    const plansBefore = (await getStopPlans(app, roomId, crewToken)).json() as { stopPlans: RaceRoomStopPlan[] };
    const scheduleBefore = await schedule(crewToken);
    await app.close();

    // The API restarts. Crew open the race, then one of them adds a delay at aid 3. Nothing of the
    // room is in memory: the plan must come back from Postgres, and the crew write must not lose it.
    const [plansAfter, scheduleAfter, roomAfter, crewEdit, plansAfterEdit, scheduleAfterEdit] = runStepsInFreshProcess([
      { method: "GET", url: `/race-rooms/${roomId}/stop-plans`, user: crew },
      { method: "GET", url: `/race-rooms/${roomId}/schedule`, user: crew },
      { method: "GET", url: `/race-rooms/${roomId}`, user: crew },
      { method: "PUT", url: `/race-rooms/${roomId}/stop-plans/aid-3`, user: crew, payload: { delayOverrideSeconds: 60 } },
      { method: "GET", url: `/race-rooms/${roomId}/stop-plans`, user: owner },
      { method: "GET", url: `/race-rooms/${roomId}/schedule`, user: owner }
    ]);

    assert.equal(plansAfter?.status, 200);
    assert.deepEqual(plansAfter?.body, plansBefore, "crew read the same aid plan after the restart");
    const aid2 = plansBefore.stopPlans.find((plan) => plan.checkpointId === "aid-2");
    assert.equal(aid2?.delayOverrideSeconds, 240);
    assert.equal(aid2?.athleteNotes?.body, "Swap to the dry socks in the drop bag");
    assert.equal(aid2?.planNotes?.body, "Crew car on the left past the tent");

    const rows = (sheet: CrewScheduleSheet) =>
      sheet.stops.map((stop) => ({
        checkpointId: stop.checkpointId,
        clockArrivalAt: stop.clockArrivalAt,
        elapsedSeconds: stop.elapsedSeconds,
        plannedStoppageSeconds: stop.plannedStoppageSeconds,
        delayOverrideSeconds: stop.delayOverrideSeconds ?? null
      }));
    assert.equal(scheduleAfter?.status, 200);
    assert.deepEqual(rows(scheduleAfter?.body as CrewScheduleSheet), rows(scheduleBefore), "crew see the same arrival times");
    const elapsed = (sheet: CrewScheduleSheet, id: string) =>
      sheet.stops.find((stop) => stop.checkpointId === id)!.elapsedSeconds;
    const afterSheet = scheduleAfter?.body as CrewScheduleSheet;
    assert.equal(
      elapsed(afterSheet, "aid-3"),
      elapsed(baseline, "aid-3") + (600 - aid1PlannedBefore) + 240,
      "aid 3 is still pushed back by the longer aid 1 stop and the aid 2 delay"
    );
    assert.equal(roomAfter?.status, 200);
    assert.equal(checkpointById((roomAfter?.body as { room: RaceRoom }).room, "aid-1").plannedStopSeconds, 600);

    assert.equal(crewEdit?.status, 200, "crew can still edit the plan after the restart");
    assert.equal(plansAfterEdit?.status, 200);
    const editedPlans = (plansAfterEdit?.body as { stopPlans: RaceRoomStopPlan[] }).stopPlans;
    assert.deepEqual(
      editedPlans.find((plan) => plan.checkpointId === "aid-2"),
      aid2,
      "the crew edit at aid 3 keeps the runner's aid 2 plan"
    );
    assert.equal(editedPlans.find((plan) => plan.checkpointId === "aid-3")?.delayOverrideSeconds, 60);
    const editedSheet = scheduleAfterEdit?.body as CrewScheduleSheet;
    assert.equal(scheduleAfterEdit?.status, 200);
    assert.equal(editedSheet.stops.find((stop) => stop.checkpointId === "aid-1")?.plannedStoppageSeconds, 600);
    assert.equal(elapsed(editedSheet, "finish"), elapsed(afterSheet, "finish") + 60, "the finish moves by the new delay only");
  }
);
