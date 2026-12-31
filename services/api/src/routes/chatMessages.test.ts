import test from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";
import type { ChatMessagePage, ChatPhotoUploadResponse, ChatSendMessageResponse } from "@crewcue/contracts";
import { buildApp } from "../app.js";
import { lineStringRouteOverlayForCheckpoints } from "../lib/testCourseRouteLayer.js";
import { _resetChatPersistenceForTests, deleteChatDataForUser, listChatPushDevicesForUsers } from "../lib/chatPersistence.js";
import { _resetChatMessageStoreForTests, setChatInsertCommitDelayForTests } from "../lib/chatMessageStore.js";
import { chatRoomWaiterCount } from "../lib/chatLive.js";
import { resetChatPushTransport, setChatPushTransport, type ChatPushDispatchInput } from "../lib/chatPushDispatch.js";
import { _settleChatPushForTests } from "./chatRoutes.js";
import { runChatRetentionPass } from "../lib/chatRetention.js";
import { bucketChatPhotoStore, chatPhotoStore, setChatPhotoStoreForTests } from "../lib/chatPhotoStore.js";
import { sweepUnattachedChatPhotos } from "../lib/chatPhotoSweep.js";
import { getRoomPersistenceMode } from "../lib/roomPersistence.js";
import { runInFreshProcess } from "../lib/testFreshProcess.js";
import { fakeApnsToken } from "../lib/testPushTokens.js";

type App = ReturnType<typeof buildApp>;

const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 9, 9, 9]);
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const HOUR_MS = 60 * 60 * 1000;

function claims(sub: string) {
  return { sub, teamIds: ["team-chat"], roomRoles: {} };
}

async function createRoom(app: App, ownerToken: string, ownerSub: string): Promise<string> {
  const created = await app.inject({
    method: "POST",
    url: "/race-rooms",
    payload: { teamId: "team-chat", athleteId: ownerSub, name: "Leadville 100", creatorRole: "athlete" },
    headers: { authorization: `Bearer ${ownerToken}` }
  });
  assert.equal(created.statusCode, 201);
  const roomId = (created.json() as { id: string }).id;
  const pay = await app.inject({
    method: "POST",
    url: `/race-rooms/${roomId}/entitlement`,
    payload: { status: "paid" },
    headers: { authorization: `Bearer ${ownerToken}` }
  });
  assert.equal(pay.statusCode, 200);
  const activate = await app.inject({
    method: "PUT",
    url: `/race-rooms/${roomId}/course`,
    payload: {
      course: {
        checkpoints: [
          { id: "cp0", latitude: 42.0, longitude: -70.0 },
          { id: "cp1", latitude: 42.01, longitude: -70.0 }
        ]
      },
      routeOverlayLayer: lineStringRouteOverlayForCheckpoints([
        { latitude: 42.0, longitude: -70.0 },
        { latitude: 42.01, longitude: -70.0 }
      ]),
      plannedPaceSecondsPerKm: 720,
      raceStartAt: "2026-05-12T16:00:00.000Z"
    },
    headers: { authorization: `Bearer ${ownerToken}` }
  });
  assert.equal(activate.statusCode, 200);
  return roomId;
}

async function addMember(app: App, roomId: string, ownerToken: string, memberToken: string, name: string) {
  const invite = await app.inject({
    method: "POST",
    url: `/race-rooms/${roomId}/invites`,
    payload: { email: `${name.toLowerCase()}@example.com`, role: "crew_member" },
    headers: { authorization: `Bearer ${ownerToken}` }
  });
  assert.equal(invite.statusCode, 201);
  const accept = await app.inject({
    method: "POST",
    url: `/race-rooms/${roomId}/invites/accept`,
    payload: { token: (invite.json() as { token: string }).token },
    headers: { authorization: `Bearer ${memberToken}` }
  });
  assert.equal(accept.statusCode, 200);
  const sub = (app.jwt.decode(memberToken) as { sub: string }).sub;
  const named = await app.inject({
    method: "PATCH",
    url: `/race-rooms/${roomId}/members/${encodeURIComponent(sub)}`,
    payload: { displayName: name },
    headers: { authorization: `Bearer ${memberToken}` }
  });
  assert.equal(named.statusCode, 200);
}

async function send(app: App, token: string, roomId: string, payload: Record<string, unknown>) {
  return app.inject({
    method: "POST",
    url: `/chat/rooms/${roomId}/messages`,
    payload,
    headers: { authorization: `Bearer ${token}` }
  });
}

async function list(app: App, token: string, roomId: string, query = "") {
  return app.inject({
    method: "GET",
    url: `/chat/rooms/${roomId}/messages${query}`,
    headers: { authorization: `Bearer ${token}` }
  });
}

async function registerPush(app: App, token: string, deviceId: string, platform = "ios", pushToken = platform === "ios" ? fakeApnsToken(`tok-${deviceId}`) : `tok-${deviceId}`) {
  const res = await app.inject({
    method: "POST",
    url: "/chat/push/tokens",
    payload: { deviceId, platform, token: pushToken },
    headers: { authorization: `Bearer ${token}` }
  });
  assert.equal(res.statusCode, 201);
}

/** Polls until `check` holds. The 30 s bound only catches a hang: a busy machine may take a while. */
async function waitUntil(check: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.fail(`timed out waiting for ${label}`);
}

function capturePush(): ChatPushDispatchInput[] {
  const captured: ChatPushDispatchInput[] = [];
  setChatPushTransport(async (input) => {
    captured.push(input);
    return { delivered: input.targets.length, attempts: input.targets.length, failures: [], invalidDeviceIds: [] };
  });
  return captured;
}

async function withApp(fn: (app: App) => Promise<void>): Promise<void> {
  _resetChatPersistenceForTests();
  _resetChatMessageStoreForTests();
  resetChatPushTransport();
  const app = buildApp();
  await app.ready();
  try {
    await fn(app);
  } finally {
    await _settleChatPushForTests();
    resetChatPushTransport();
    await app.close();
  }
}

test("chat messages: a non-member can neither read nor post; signed-out is 401", async () => {
  await withApp(async (app) => {
    const owner = app.jwt.sign(claims("owner-nm"));
    const stranger = app.jwt.sign(claims("stranger-nm"));
    const roomId = await createRoom(app, owner, "owner-nm");
    assert.equal((await send(app, owner, roomId, { clientMessageId: "c1", text: "hi" })).statusCode, 201);
    assert.equal((await list(app, stranger, roomId)).statusCode, 403);
    assert.equal((await list(app, stranger, roomId, "?after=0&wait=1")).statusCode, 403);
    assert.equal((await send(app, stranger, roomId, { clientMessageId: "x", text: "let me in" })).statusCode, 403);
    const anon = await app.inject({ method: "GET", url: `/chat/rooms/${roomId}/messages` });
    assert.equal(anon.statusCode, 401);
    const photo = await app.inject({
      method: "POST",
      url: `/chat/rooms/${roomId}/photos`,
      payload: Buffer.from([0xff, 0xd8, 0xff]),
      headers: { authorization: `Bearer ${stranger}`, "content-type": "image/jpeg" }
    });
    assert.equal(photo.statusCode, 403);
    const page = (await list(app, owner, roomId)).json() as ChatMessagePage;
    assert.equal(page.messages.length, 1, "the stranger's post was not stored");
  });
});

const ROOM_UNPAID = { error: "Race not unlocked", code: "room_unpaid" };

async function setEntitlement(app: App, roomId: string, ownerToken: string, status: "paid" | "unpaid") {
  const res = await app.inject({
    method: "POST",
    url: `/race-rooms/${roomId}/entitlement`,
    payload: { status },
    headers: { authorization: `Bearer ${ownerToken}` }
  });
  assert.equal(res.statusCode, 200);
}

test("chat messages: an unpaid race refuses chat with 402 room_unpaid, the runner included", async () => {
  await withApp(async (app) => {
    const owner = app.jwt.sign(claims("owner-unpaid-chat"));
    const crew = app.jwt.sign(claims("crew-unpaid-chat"));
    const roomId = await createRoom(app, owner, "owner-unpaid-chat");
    await addMember(app, roomId, owner, crew, "Ada");
    assert.equal((await send(app, owner, roomId, { clientMessageId: "paid-1", text: "see you at aid 1" })).statusCode, 201);

    await setEntitlement(app, roomId, owner, "unpaid");
    for (const [label, who] of [["runner", owner], ["crew", crew]] as const) {
      const read = await list(app, who, roomId);
      assert.equal(read.statusCode, 402, `${label} read`);
      assert.deepEqual(read.json(), ROOM_UNPAID);
      const post = await send(app, who, roomId, { clientMessageId: `unpaid-${label}`, text: "hello?" });
      assert.equal(post.statusCode, 402);
      assert.deepEqual(post.json(), ROOM_UNPAID);
      const photo = await app.inject({
        method: "POST",
        url: `/chat/rooms/${roomId}/photos`,
        payload: Buffer.from([0xff, 0xd8, 0xff]),
        headers: { authorization: `Bearer ${who}`, "content-type": "image/jpeg" }
      });
      assert.equal(photo.statusCode, 402);
      const diagnostics = await app.inject({
        method: "GET",
        url: `/chat/rooms/${roomId}/diagnostics`,
        headers: { authorization: `Bearer ${who}` }
      });
      assert.equal(diagnostics.statusCode, 402);
    }
    // Notification prefs stay member-only, so a client can keep its settings screen.
    const prefs = await app.inject({
      method: "GET",
      url: `/chat/rooms/${roomId}/notification-prefs`,
      headers: { authorization: `Bearer ${crew}` }
    });
    assert.equal(prefs.statusCode, 200);
    // A non-member still gets 403, not a payment prompt.
    assert.equal((await list(app, app.jwt.sign(claims("stranger-unpaid-chat")), roomId)).statusCode, 403);

    await setEntitlement(app, roomId, owner, "paid");
    const page = (await list(app, crew, roomId)).json() as ChatMessagePage;
    assert.deepEqual(page.messages.map((m) => m.text), ["see you at aid 1"], "nothing was stored while unpaid");
  });
});

test("chat messages: a long-poll that wakes after the race is unpaid returns 402", async () => {
  await withApp(async (app) => {
    const owner = app.jwt.sign(claims("owner-unpaid-poll"));
    const crew = app.jwt.sign(claims("crew-unpaid-poll"));
    const roomId = await createRoom(app, owner, "owner-unpaid-poll");
    await addMember(app, roomId, owner, crew, "Ada");
    const poll = list(app, crew, roomId, "?after=0&wait=1");
    await waitUntil(() => chatRoomWaiterCount(roomId) > 0, "the poll to park");
    await setEntitlement(app, roomId, owner, "unpaid");
    const res = await poll;
    assert.equal(res.statusCode, 402);
    assert.deepEqual(res.json(), ROOM_UNPAID);
  });
});

test("chat messages: a retried client message id is stored once", async () => {
  await withApp(async (app) => {
    const captured = capturePush();
    const owner = app.jwt.sign(claims("owner-dup"));
    const crew = app.jwt.sign(claims("crew-dup"));
    const roomId = await createRoom(app, owner, "owner-dup");
    await addMember(app, roomId, owner, crew, "Ada");
    await registerPush(app, crew, "crew-dup-phone");
    const first = await send(app, owner, roomId, { clientMessageId: "same", text: "aid 3 in 20" });
    const retry = await send(app, owner, roomId, { clientMessageId: "same", text: "aid 3 in 20" });
    assert.equal(first.statusCode, 201);
    assert.equal(retry.statusCode, 200);
    const a = first.json() as ChatSendMessageResponse;
    const b = retry.json() as ChatSendMessageResponse;
    assert.equal(a.duplicate, false);
    assert.equal(b.duplicate, true);
    assert.equal(a.message.id, b.message.id);
    // Same id from a different sender is a different message.
    assert.equal((await send(app, crew, roomId, { clientMessageId: "same", text: "copy" })).statusCode, 201);
    const page = (await list(app, owner, roomId)).json() as ChatMessagePage;
    assert.deepEqual(page.messages.map((m) => m.text), ["aid 3 in 20", "copy"]);
    await _settleChatPushForTests();
    assert.equal(captured.length, 1, "the retry does not push again (the crew's own message pushes nobody with a device)");
  });
});

test("chat messages: list pages oldest-first with cursors and member names", async () => {
  await withApp(async (app) => {
    const owner = app.jwt.sign(claims("owner-page"));
    const crew = app.jwt.sign(claims("crew-page"));
    const roomId = await createRoom(app, owner, "owner-page");
    await addMember(app, roomId, owner, crew, "Ada");
    const empty = (await list(app, owner, roomId)).json() as ChatMessagePage;
    assert.deepEqual(empty.messages, []);
    assert.equal(empty.latestCursor, "");
    assert.equal(empty.olderCursor, undefined);
    for (let i = 1; i <= 5; i += 1) {
      assert.equal((await send(app, i % 2 ? owner : crew, roomId, { clientMessageId: `m${i}`, text: `msg ${i}` })).statusCode, 201);
    }
    const latest = (await list(app, crew, roomId, "?limit=2")).json() as ChatMessagePage;
    assert.deepEqual(latest.messages.map((m) => m.text), ["msg 4", "msg 5"]);
    assert.equal(latest.selfUserId, "crew-page");
    assert.equal(latest.members.find((m) => m.userId === "crew-page")?.displayName, "Ada");
    assert.ok(latest.olderCursor);
    const older = (await list(app, crew, roomId, `?limit=2&before=${latest.olderCursor}`)).json() as ChatMessagePage;
    assert.deepEqual(older.messages.map((m) => m.text), ["msg 2", "msg 3"]);
    assert.equal(older.latestCursor, latest.latestCursor);
    const oldest = (await list(app, crew, roomId, `?limit=2&before=${older.olderCursor}`)).json() as ChatMessagePage;
    assert.deepEqual(oldest.messages.map((m) => m.text), ["msg 1"]);
    assert.equal(oldest.olderCursor, undefined);
    const newer = (await list(app, crew, roomId, `?after=${older.messages[1]!.id}`)).json() as ChatMessagePage;
    assert.deepEqual(newer.messages.map((m) => m.text), ["msg 4", "msg 5"]);
    assert.equal((await list(app, crew, roomId, "?after=1&before=3")).statusCode, 400);
    assert.equal((await list(app, crew, roomId, "?after=abc")).statusCode, 400);
  });
});

test(
  "chat messages: paging stays in send order when message ids gain a digit",
  { skip: getRoomPersistenceMode() !== "postgres" && "needs Postgres (test:pg)" },
  async () => {
    await withApp(async (app) => {
      const owner = app.jwt.sign(claims("owner-digits"));
      const roomId = await createRoom(app, owner, "owner-digits");
      const first = await send(app, owner, roomId, { clientMessageId: `d0-${Date.now()}`, text: "warm-up" });
      assert.equal(first.statusCode, 201);
      const firstId = Number((first.json() as ChatSendMessageResponse).message.id);

      // Move the id sequence forward so the next five messages straddle a power of ten (…98, 99, 100, 101, 102).
      let boundary = 10;
      while (boundary <= firstId + 3) boundary *= 10;
      const pool = new Pool({ connectionString: process.env.DATABASE_URL });
      try {
        await pool.query("SELECT setval(pg_get_serial_sequence('chat_messages', 'seq'), $1)", [boundary - 3]);
        await pageAcrossBoundary();
      } finally {
        // Put the sequence back so a reused database does not climb a power of ten on every run.
        await pool.query("DELETE FROM chat_messages WHERE room_id = $1", [roomId]);
        await pool.query(
          `SELECT setval(pg_get_serial_sequence('chat_messages', 'seq'),
                         GREATEST($1::bigint, (SELECT COALESCE(MAX(seq), 0) FROM chat_messages)))`,
          [firstId]
        );
        await pool.end();
      }

        async function pageAcrossBoundary(): Promise<void> {
        const ids: number[] = [];
        for (let i = 1; i <= 5; i += 1) {
          const sent = await send(app, owner, roomId, { clientMessageId: `d${i}-${Date.now()}`, text: `msg ${i}` });
          assert.equal(sent.statusCode, 201);
          ids.push(Number((sent.json() as ChatSendMessageResponse).message.id));
        }
        assert.deepEqual(ids, [boundary - 2, boundary - 1, boundary, boundary + 1, boundary + 2]);

        // Opening the chat shows the newest messages, not the ones with the shorter ids.
        const latest = (await list(app, owner, roomId, "?limit=2")).json() as ChatMessagePage;
        assert.deepEqual(latest.messages.map((m) => m.text), ["msg 4", "msg 5"]);
        assert.equal(latest.latestCursor, String(boundary + 2));
        // Scrolling back and catching up both walk the messages in send order.
        const older = (await list(app, owner, roomId, `?limit=2&before=${latest.olderCursor}`)).json() as ChatMessagePage;
        assert.deepEqual(older.messages.map((m) => m.text), ["msg 2", "msg 3"]);
        const catchUp = (await list(app, owner, roomId, `?after=${firstId}&limit=3`)).json() as ChatMessagePage;
        assert.deepEqual(catchUp.messages.map((m) => m.text), ["msg 1", "msg 2", "msg 3"]);
        assert.equal(catchUp.latestCursor, String(boundary));
        }
    });
  }
);

test(
  "chat messages: a crew phone following the cursor gets both of two sends that commit out of order",
  { skip: getRoomPersistenceMode() !== "postgres" && "needs Postgres (test:pg)" },
  async () => {
    await withApp(async (app) => {
      const owner = app.jwt.sign(claims("owner-overlap"));
      const crew = app.jwt.sign(claims("crew-overlap"));
      const roomId = await createRoom(app, owner, "owner-overlap");
      await addMember(app, roomId, owner, crew, "Pacer");
      const opened = (await list(app, crew, roomId)).json() as ChatMessagePage;
      const startCursor = opened.latestCursor || "0";

      // The runner's send takes its id first but is still committing when the crew's send lands.
      let paused = false;
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      setChatInsertCommitDelayForTests(async () => {
        paused = true;
        await held;
      });
      const first = send(app, owner, roomId, { clientMessageId: "overlap-a", text: "at the aid station" });
      await waitUntil(() => paused, "first send to hold before commit");
      const second = send(app, crew, roomId, { clientMessageId: "overlap-b", text: "on my way" });
      await Promise.race([second, new Promise((r) => setTimeout(r, 500))]);

      // A crew phone polls in that moment, then keeps following the cursor it was given.
      const during = (await list(app, crew, roomId, `?after=${startCursor}`)).json() as ChatMessagePage;
      release();
      assert.equal((await first).statusCode, 201);
      assert.equal((await second).statusCode, 201);
      const next = during.latestCursor || startCursor;
      const after = (await list(app, crew, roomId, `?after=${next}`)).json() as ChatMessagePage;

      const seen = [...during.messages, ...after.messages].map((m) => m.text).sort();
      assert.deepEqual(seen, ["at the aid station", "on my way"]);
    });
  }
);

test("chat messages: a long-poll wakes when a crew member posts", async () => {
  await withApp(async (app) => {
    const owner = app.jwt.sign(claims("owner-live"));
    const crew = app.jwt.sign(claims("crew-live"));
    const roomId = await createRoom(app, owner, "owner-live");
    await addMember(app, roomId, owner, crew, "Ada");
    const start = (await list(app, crew, roomId)).json() as ChatMessagePage;
    const poll = list(app, crew, roomId, `?after=${start.latestCursor || "0"}&wait=25`);
    await waitUntil(() => chatRoomWaiterCount(roomId) > 0, "the poll to park");
    assert.equal((await send(app, owner, roomId, { clientMessageId: "live-1", text: "leaving aid 2" })).statusCode, 201);
    // The post itself releases the parked poll (no wall clock, so a busy machine can't fail this);
    // a poll that only woke on its 25 s timeout would still be parked here.
    assert.equal(chatRoomWaiterCount(roomId), 0, "woke on the post, not the timeout");
    const res = await poll;
    assert.equal(res.statusCode, 200);
    const page = res.json() as ChatMessagePage;
    assert.deepEqual(page.messages.map((m) => m.text), ["leaving aid 2"]);
    assert.equal(page.latestCursor, page.messages[0]!.id);
  });
});

test("chat messages: a long-poll with nothing new returns empty after the wait", async () => {
  await withApp(async (app) => {
    const owner = app.jwt.sign(claims("owner-idle"));
    const roomId = await createRoom(app, owner, "owner-idle");
    const res = await list(app, owner, roomId, "?after=0&wait=1");
    assert.equal(res.statusCode, 200);
    const page = res.json() as ChatMessagePage;
    assert.deepEqual(page.messages, []);
    assert.equal(page.latestCursor, "0");
    assert.equal((await list(app, owner, roomId, "?after=0&wait=26")).statusCode, 400);
  });
});

test("chat messages: removing a member closes their open poll and refuses their posts", async () => {
  await withApp(async (app) => {
    const owner = app.jwt.sign(claims("owner-rm"));
    const crew = app.jwt.sign(claims("crew-rm"));
    const roomId = await createRoom(app, owner, "owner-rm");
    await addMember(app, roomId, owner, crew, "Ada");
    const poll = list(app, crew, roomId, "?after=0&wait=20");
    await waitUntil(() => chatRoomWaiterCount(roomId) > 0, "the poll to park");
    const removed = await app.inject({
      method: "DELETE",
      url: `/race-rooms/${roomId}/members/crew-rm`,
      headers: { authorization: `Bearer ${owner}` }
    });
    assert.equal(removed.statusCode, 200);
    assert.equal((await poll).statusCode, 403);
    assert.equal((await send(app, crew, roomId, { clientMessageId: "late", text: "still here?" })).statusCode, 403);
  });
});

test("chat messages: push honours prefs, mentions, and skips the sender", async () => {
  await withApp(async (app) => {
    const captured = capturePush();
    const owner = app.jwt.sign(claims("owner-push"));
    const ada = app.jwt.sign(claims("ada-push"));
    const bo = app.jwt.sign(claims("bo-push"));
    const roomId = await createRoom(app, owner, "owner-push");
    await addMember(app, roomId, owner, ada, "Ada");
    await addMember(app, roomId, owner, bo, "Bo");
    await registerPush(app, owner, "owner-phone");
    await registerPush(app, ada, "ada-phone", "android");
    await registerPush(app, bo, "bo-phone");
    const mute = await app.inject({
      method: "POST",
      url: `/chat/rooms/${roomId}/notification-prefs`,
      payload: { preference: "none" },
      headers: { authorization: `Bearer ${bo}` }
    });
    assert.equal(mute.statusCode, 200);
    const mentionsOnly = await app.inject({
      method: "POST",
      url: `/chat/rooms/${roomId}/notification-prefs`,
      payload: { preference: "mentions" },
      headers: { authorization: `Bearer ${ada}` }
    });
    assert.equal(mentionsOnly.statusCode, 200);

    await send(app, owner, roomId, { clientMessageId: "p1", text: "plain update" });
    await _settleChatPushForTests();
    assert.equal(captured.length, 0, "muted Bo and mentions-only Ada get nothing");

    await send(app, owner, roomId, { clientMessageId: "p2", text: "@ada bring the headlamp" });
    await _settleChatPushForTests();
    assert.equal(captured.length, 1);
    const push = captured[0]!;
    assert.deepEqual(push.targets.map((t) => t.deviceId), ["ada-phone"]);
    assert.equal(push.title, "Leadville 100");
    assert.equal(push.kind, "chat");
    assert.equal(push.roomId, roomId);
    assert.match(push.body, /bring the headlamp/);

    await send(app, ada, roomId, { clientMessageId: "p3", text: "on it" });
    await _settleChatPushForTests();
    assert.deepEqual(captured[1]?.targets.map((t) => t.deviceId), ["owner-phone"]);
    assert.equal(captured[1]?.body, "Ada: on it");
  });
});

test("chat messages: a token the provider rejects is pruned", async () => {
  await withApp(async (app) => {
    setChatPushTransport(async (input) => ({
      delivered: 0,
      attempts: input.targets.length,
      failures: input.targets.map((t) => ({ deviceId: t.deviceId, reason: "Unregistered" })),
      invalidDeviceIds: input.targets.map((t) => t.deviceId)
    }));
    const owner = app.jwt.sign(claims("owner-prune"));
    const crew = app.jwt.sign(claims("crew-prune"));
    const roomId = await createRoom(app, owner, "owner-prune");
    await addMember(app, roomId, owner, crew, "Ada");
    await registerPush(app, crew, "stale-phone");
    assert.equal((await listChatPushDevicesForUsers(["crew-prune"])).length, 1);
    await send(app, owner, roomId, { clientMessageId: "x", text: "hello" });
    await _settleChatPushForTests();
    assert.equal((await listChatPushDevicesForUsers(["crew-prune"])).length, 0);
  });
});

test("chat messages: a phone handed to someone else stops getting the first crew member's race chat", async () => {
  await withApp(async (app) => {
    const captured = capturePush();
    const run = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const ownerSub = `owner-handoff-${run}`;
    const adaSub = `ada-handoff-${run}`;
    const boSub = `bo-handoff-${run}`;
    const owner = app.jwt.sign(claims(ownerSub));
    const ada = app.jwt.sign(claims(adaSub));
    const bo = app.jwt.sign(claims(boSub));
    // Ada crews the first race; Bo crews only the second.
    const adaRace = await createRoom(app, owner, ownerSub);
    await addMember(app, adaRace, owner, ada, "Ada");
    const boRace = await createRoom(app, owner, ownerSub);
    await addMember(app, boRace, owner, bo, "Bo");

    const register = (who: string, deviceId: string, pushToken: string) =>
      registerPush(app, who, deviceId, "ios", pushToken);
    const pushedTokens = async (roomId: string, clientMessageId: string) => {
      const before = captured.length;
      assert.equal((await send(app, owner, roomId, { clientMessageId, text: "leaving aid 4" })).statusCode, 201);
      await _settleChatPushForTests();
      return captured.slice(before).flatMap((push) => push.targets.map((t) => t.token));
    };

    // Same app install: Ada signs out, Bo signs in, and the phone re-registers its device id and token.
    const phone = `phone-${run}`;
    const phoneToken = fakeApnsToken(`apns-${run}`);
    await register(ada, phone, phoneToken);
    assert.deepEqual(await pushedTokens(adaRace, `a1-${run}`), [phoneToken], "Ada's phone gets her race chat");
    await register(bo, phone, phoneToken);
    assert.deepEqual(await pushedTokens(adaRace, `a2-${run}`), [], "Ada's race chat no longer reaches Bo's phone");
    assert.deepEqual(await pushedTokens(boRace, `b1-${run}`), [phoneToken], "Bo's race chat reaches it");

    // Reinstalled app: a new device id, but the OS hands back the same push token.
    const oldInstall = `old-install-${run}`;
    const reinstallToken = fakeApnsToken(`apns-reinstall-${run}`);
    await register(ada, oldInstall, reinstallToken);
    assert.deepEqual(await pushedTokens(adaRace, `a3-${run}`), [reinstallToken]);
    await register(bo, `new-install-${run}`, reinstallToken);
    assert.deepEqual(await pushedTokens(adaRace, `a4-${run}`), [], "the old install's row went with its token");
    assert.deepEqual((await listChatPushDevicesForUsers([adaSub])).map((d) => d.deviceId), []);
    assert.deepEqual((await pushedTokens(boRace, `b2-${run}`)).sort(), [phoneToken, reinstallToken].sort());
  });
});

test("chat messages: oversize text, oversize photo, and wrong photo type are refused", async () => {
  await withApp(async (app) => {
    const owner = app.jwt.sign(claims("owner-limit"));
    const roomId = await createRoom(app, owner, "owner-limit");
    assert.equal((await send(app, owner, roomId, { clientMessageId: "big", text: "x".repeat(4001) })).statusCode, 413);
    assert.equal((await send(app, owner, roomId, { clientMessageId: "ok", text: "x".repeat(4000) })).statusCode, 201);
    assert.equal((await send(app, owner, roomId, { clientMessageId: "none", text: "   " })).statusCode, 400);
    const huge = await app.inject({
      method: "POST",
      url: `/chat/rooms/${roomId}/photos`,
      payload: Buffer.alloc(10 * 1024 * 1024 + 1),
      headers: { authorization: `Bearer ${owner}`, "content-type": "image/jpeg" }
    });
    assert.equal(huge.statusCode, 413);
    const gif = await app.inject({
      method: "POST",
      url: `/chat/rooms/${roomId}/photos`,
      payload: "GIF89a",
      headers: { authorization: `Bearer ${owner}`, "content-type": "text/plain" }
    });
    assert.equal(gif.statusCode, 415);
  });
});

test("chat messages: photos upload, attach, and load from a signed URL; others' keys are refused", async () => {
  await withApp(async (app) => {
    const owner = app.jwt.sign(claims("owner-photo"));
    const crew = app.jwt.sign(claims("crew-photo"));
    const roomId = await createRoom(app, owner, "owner-photo");
    await addMember(app, roomId, owner, crew, "Ada");
    const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
    const upload = await app.inject({
      method: "POST",
      url: `/chat/rooms/${roomId}/photos`,
      payload: bytes,
      headers: { authorization: `Bearer ${owner}`, "content-type": "image/jpeg" }
    });
    assert.equal(upload.statusCode, 201);
    const { photoKey, byteSize } = upload.json() as ChatPhotoUploadResponse;
    assert.equal(byteSize, bytes.length);
    assert.equal((await send(app, crew, roomId, { clientMessageId: "steal", photoKey })).statusCode, 400);
    assert.equal(
      (await send(app, owner, roomId, { clientMessageId: "bogus", photoKey: photoKey.replace(/[0-9a-f]{8}-/, "00000000-") }))
        .statusCode,
      400
    );
    const sent = await send(app, owner, roomId, { clientMessageId: "pic", photoKey, text: "aid 2 table" });
    assert.equal(sent.statusCode, 201);
    const page = (await list(app, crew, roomId)).json() as ChatMessagePage;
    const photo = page.messages[0]?.photo;
    assert.ok(photo);
    assert.equal(photo.contentType, "image/jpeg");
    assert.equal(photo.byteSize, bytes.length);
    const fetched = await app.inject({ method: "GET", url: photo.url });
    assert.equal(fetched.statusCode, 200);
    assert.deepEqual(fetched.rawPayload, bytes);
    const tamperedUrl = photo.url.replace(/sig=([0-9a-f])/, (_m, c: string) => `sig=${c === "0" ? "1" : "0"}`);
    const tampered = await app.inject({ method: "GET", url: tamperedUrl });
    assert.equal(tampered.statusCode, 404);
  });
});

async function uploadPhoto(app: App, token: string, roomId: string, payload: Buffer | string, contentType: string) {
  return app.inject({
    method: "POST",
    url: `/chat/rooms/${roomId}/photos`,
    payload,
    headers: { authorization: `Bearer ${token}`, "content-type": contentType }
  });
}

test("chat messages: a photo upload whose bytes are not the declared image type is refused", async () => {
  await withApp(async (app) => {
    const owner = app.jwt.sign(claims("owner-magic"));
    const roomId = await createRoom(app, owner, "owner-magic");
    const html = await uploadPhoto(app, owner, roomId, "<html><script>alert(1)</script></html>", "image/jpeg");
    assert.equal(html.statusCode, 415);
    assert.equal((await uploadPhoto(app, owner, roomId, PNG_BYTES, "image/jpeg")).statusCode, 415, "PNG sent as JPEG");
    assert.equal((await uploadPhoto(app, owner, roomId, JPEG_BYTES, "image/webp")).statusCode, 415, "JPEG sent as WebP");
    const png = await uploadPhoto(app, owner, roomId, PNG_BYTES, "image/png");
    assert.equal(png.statusCode, 201);
    const uploaded = png.json() as ChatPhotoUploadResponse;
    assert.equal(uploaded.contentType, "image/png");
    assert.match(uploaded.photoKey, /\.png$/);
  });
});

test("chat messages: a served photo carries nosniff and a locked-down content policy", async () => {
  await withApp(async (app) => {
    const owner = app.jwt.sign(claims("owner-nosniff"));
    const roomId = await createRoom(app, owner, "owner-nosniff");
    const { photoKey } = (await uploadPhoto(app, owner, roomId, JPEG_BYTES, "image/jpeg")).json() as ChatPhotoUploadResponse;
    assert.equal((await send(app, owner, roomId, { clientMessageId: "p", photoKey })).statusCode, 201);
    const photo = ((await list(app, owner, roomId)).json() as ChatMessagePage).messages[0]?.photo;
    assert.ok(photo);
    const fetched = await app.inject({ method: "GET", url: photo.url });
    assert.equal(fetched.statusCode, 200);
    assert.equal(fetched.headers["content-type"], "image/jpeg");
    assert.equal(fetched.headers["x-content-type-options"], "nosniff");
    assert.equal(fetched.headers["content-disposition"], "inline");
    assert.equal(fetched.headers["content-security-policy"], "default-src 'none'; sandbox");
  });
});

test("chat messages: photo uploads are capped at 60 an hour per user", async () => {
  await withApp(async (app) => {
    const owner = app.jwt.sign(claims("owner-rate"));
    const crew = app.jwt.sign(claims("crew-rate"));
    const roomId = await createRoom(app, owner, "owner-rate");
    await addMember(app, roomId, owner, crew, "Ada");
    for (let i = 0; i < 60; i += 1) {
      assert.equal((await uploadPhoto(app, owner, roomId, JPEG_BYTES, "image/jpeg")).statusCode, 201);
    }
    const limited = await uploadPhoto(app, owner, roomId, JPEG_BYTES, "image/jpeg");
    assert.equal(limited.statusCode, 429);
    assert.ok(Number(limited.headers["retry-after"]) >= 1);
    assert.equal((await uploadPhoto(app, crew, roomId, JPEG_BYTES, "image/jpeg")).statusCode, 201, "another user is not limited");
  });
});

test("chat photos no message attached within a day are swept from storage; attached ones stay", async () => {
  await withApp(async (app) => {
    const owner = app.jwt.sign(claims("owner-sweep"));
    const roomId = await createRoom(app, owner, "owner-sweep");
    const upload = async () =>
      ((await uploadPhoto(app, owner, roomId, JPEG_BYTES, "image/jpeg")).json() as ChatPhotoUploadResponse).photoKey;
    const attached = await upload();
    const orphan = await upload();
    assert.equal((await send(app, owner, roomId, { clientMessageId: "keep", photoKey: attached })).statusCode, 201);
    const store = chatPhotoStore();
    assert.ok(store);

    await sweepUnattachedChatPhotos(new Date(Date.now() + 23 * HOUR_MS));
    assert.ok(await store.stat(orphan), "inside the grace period the upload is kept");

    const swept = await sweepUnattachedChatPhotos(new Date(Date.now() + 25 * HOUR_MS));
    assert.ok(swept.deleted >= 1);
    assert.equal(await store.stat(orphan), undefined, "the unattached photo is deleted");
    assert.ok(await store.stat(attached), "the attached photo is kept");
    const again = await sweepUnattachedChatPhotos(new Date(Date.now() + 25 * HOUR_MS));
    assert.equal(again.deleted, 0, "its row went with it, so a second pass finds nothing");
    const photo = ((await list(app, owner, roomId)).json() as ChatMessagePage).messages[0]?.photo;
    assert.ok(photo);
    assert.equal((await app.inject({ method: "GET", url: photo.url })).statusCode, 200);
  });
});

/** A bucket whose next requests of a method answer the queued statuses before it works normally. */
function flakyBucket() {
  const objects = new Map<string, { contentType: string; byteSize: number }>();
  const failures: Array<{ method: string; status: number }> = [];
  const store = bucketChatPhotoStore(
    { bucket: "b", endpoint: "https://bucket.test", accessKeyId: "id", secretAccessKey: "s", region: "auto", urlStyle: "path" },
    async (url, init) => {
      const answer = (status: number, headers: Record<string, string> = {}) => ({
        ok: status >= 200 && status < 300,
        status,
        headers: { get: (name: string) => headers[name] ?? null }
      });
      const failing = failures.findIndex((f) => f.method === init.method);
      if (failing >= 0) return answer(failures.splice(failing, 1)[0]!.status);
      const key = new URL(url).pathname;
      if (init.method === "PUT") {
        objects.set(key, { contentType: init.headers?.["content-type"] ?? "", byteSize: init.body?.length ?? 0 });
        return answer(200);
      }
      if (init.method === "DELETE") {
        objects.delete(key);
        return answer(204);
      }
      const held = objects.get(key);
      return held
        ? answer(200, { "content-type": held.contentType, "content-length": String(held.byteSize) })
        : answer(404);
    }
  );
  return { store, objects, failNext: (method: string, status: number) => failures.push({ method, status }) };
}

test("chat messages: a photo message sent while the photo store is briefly down is delivered on the phone's retry", async () => {
  const bucket = flakyBucket();
  setChatPhotoStoreForTests(bucket.store);
  try {
    await withApp(async (app) => {
      const owner = app.jwt.sign(claims("owner-flaky"));
      const roomId = await createRoom(app, owner, "owner-flaky");
      const { photoKey } = (await uploadPhoto(app, owner, roomId, JPEG_BYTES, "image/jpeg")).json() as ChatPhotoUploadResponse;
      const message = { clientMessageId: "photo-1", text: "He is at mile 60, needs shoes", photoKey };
      for (const status of [503, 429]) {
        bucket.failNext("HEAD", status);
        const refused = await send(app, owner, roomId, message);
        // The outbox drops a message on 400/403/404/413/415 and retries it on a 5xx.
        assert.equal(refused.statusCode, 502, `photo store answered ${status}: ${refused.body}`);
      }

      assert.equal((await send(app, owner, roomId, message)).statusCode, 201);
      const page = (await list(app, owner, roomId)).json() as ChatMessagePage;
      assert.deepEqual(page.messages.map((m) => m.text), ["He is at mile 60, needs shoes"]);
      assert.equal(page.messages[0]?.photo?.contentType, "image/jpeg");

      const missing = await send(app, owner, roomId, {
        clientMessageId: "photo-2",
        photoKey: photoKey.replace(/[0-9a-f-]{36}\.jpg$/, "00000000-0000-0000-0000-000000000000.jpg")
      });
      assert.equal(missing.statusCode, 400, "a photo the store does not hold is still refused for good");
    });
  } finally {
    setChatPhotoStoreForTests(undefined);
  }
});

test("chat photo sweep: a photo the store could not delete or check stays listed, and the next pass deletes it", async () => {
  const bucket = flakyBucket();
  setChatPhotoStoreForTests(bucket.store);
  try {
    await withApp(async (app) => {
      const owner = app.jwt.sign(claims("owner-flaky-sweep"));
      const roomId = await createRoom(app, owner, "owner-flaky-sweep");
      assert.equal((await uploadPhoto(app, owner, roomId, JPEG_BYTES, "image/jpeg")).statusCode, 201);
      assert.equal((await uploadPhoto(app, owner, roomId, JPEG_BYTES, "image/jpeg")).statusCode, 201);
      const later = new Date(Date.now() + 25 * HOUR_MS);
      bucket.failNext("DELETE", 503);
      bucket.failNext("HEAD", 503);
      await sweepUnattachedChatPhotos(later);
      assert.equal(bucket.objects.size, 1, "the other photo is still swept in the same pass");
      await sweepUnattachedChatPhotos(later);
      assert.equal(bucket.objects.size, 0, "the photo is deleted on the next pass, not left in the bucket for good");
    });
  } finally {
    setChatPhotoStoreForTests(undefined);
  }
});

test("chat retention deletes a finished room's messages and photos", async () => {
  await withApp(async (app) => {
    const owner = app.jwt.sign(claims("owner-ret"));
    const roomId = await createRoom(app, owner, "owner-ret");
    const upload = await app.inject({
      method: "POST",
      url: `/chat/rooms/${roomId}/photos`,
      payload: PNG_BYTES,
      headers: { authorization: `Bearer ${owner}`, "content-type": "image/png" }
    });
    const { photoKey } = upload.json() as ChatPhotoUploadResponse;
    await send(app, owner, roomId, { clientMessageId: "a", text: "one", photoKey });
    await send(app, owner, roomId, { clientMessageId: "b", text: "two" });
    const results = await runChatRetentionPass(
      [{ id: roomId, eventEndsAt: "2026-01-01T00:00:00.000Z", status: "completed" as never }],
      new Date("2026-03-01T00:00:00.000Z")
    );
    assert.equal(results[0]?.messagesPurged, 2);
    assert.equal(results[0]?.photosPurged, 1);
    const page = (await list(app, owner, roomId)).json() as ChatMessagePage;
    assert.deepEqual(page.messages, []);
  });
});

test(
  "chat messages: the crew's conversation survives an API restart, and a retry after the restart is not stored twice",
  { skip: getRoomPersistenceMode() !== "postgres" && "needs Postgres (test:pg)", timeout: 60_000 },
  async () => {
    let roomId = "";
    let ownerToken = "";
    let crewToken = "";
    let firstId = "";
    let latestCursor = "";
    await withApp(async (app) => {
      const sub = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      ownerToken = app.jwt.sign(claims(`owner-rs-${sub}`));
      crewToken = app.jwt.sign(claims(`crew-rs-${sub}`));
      roomId = await createRoom(app, ownerToken, `owner-rs-${sub}`);
      await addMember(app, roomId, ownerToken, crewToken, "Ada");
      const a = await send(app, ownerToken, roomId, { clientMessageId: "rs-1", text: "aid 3 in 20" });
      const b = await send(app, crewToken, roomId, { clientMessageId: "rs-2", text: "copy, leaving now" });
      assert.equal(a.statusCode, 201);
      assert.equal(b.statusCode, 201);
      firstId = (a.json() as ChatSendMessageResponse).message.id;
      const page = (await list(app, crewToken, roomId)).json() as ChatMessagePage;
      assert.deepEqual(page.messages.map((m) => m.text), ["aid 3 in 20", "copy, leaving now"]);
      latestCursor = page.latestCursor;
    });

    // A fresh process has no chat state in memory; everything must come back from Postgres.
    const script = `
      const { buildApp } = await import(process.argv[1]);
      const [roomId, owner, crew] = process.argv.slice(2);
      const app = buildApp();
      await app.ready();
      const call = (method, token, url, payload) =>
        app.inject({ method, url, payload, headers: { authorization: "Bearer " + token } });
      const before = (await call("GET", crew, "/chat/rooms/" + roomId + "/messages")).json();
      const retry = await call("POST", owner, "/chat/rooms/" + roomId + "/messages", { clientMessageId: "rs-1", text: "aid 3 in 20" });
      const fresh = await call("POST", crew, "/chat/rooms/" + roomId + "/messages", { clientMessageId: "rs-3", text: "at aid 3" });
      const after = (await call("GET", owner, "/chat/rooms/" + roomId + "/messages")).json();
      const out = {
        beforeTexts: before.messages.map((m) => m.text),
        beforeCursor: before.latestCursor,
        retryStatus: retry.statusCode,
        retry: retry.json(),
        freshStatus: fresh.statusCode,
        afterTexts: after.messages.map((m) => m.text)
      };
      process.stdout.write("\\nRESULT:" + JSON.stringify(out) + "\\n");
      await app.close();
      process.exit(0);
    `;
    const result = runInFreshProcess(script, [roomId, ownerToken, crewToken]) as {
      beforeTexts: string[];
      beforeCursor: string;
      retryStatus: number;
      retry: ChatSendMessageResponse;
      freshStatus: number;
      afterTexts: string[];
    };
    assert.deepEqual(result.beforeTexts, ["aid 3 in 20", "copy, leaving now"]);
    assert.equal(result.beforeCursor, latestCursor);
    assert.equal(result.retryStatus, 200);
    assert.equal(result.retry.duplicate, true);
    assert.equal(result.retry.message.id, firstId);
    assert.equal(result.freshStatus, 201);
    assert.deepEqual(result.afterTexts, ["aid 3 in 20", "copy, leaving now", "at aid 3"]);
  }
);

test(
  "chat messages: after an API restart crew phones registered before it still get the runner's race chat push, a debug iPhone still on the APNs sandbox, and a signed-out phone stays quiet",
  { skip: getRoomPersistenceMode() !== "postgres" && "needs Postgres (test:pg)", timeout: 60_000 },
  async () => {
    const run = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const ownerSub = `owner-push-rs-${run}`;
    let roomId = "";
    let ownerToken = "";
    const adaPhone = { deviceId: `ada-iphone-${run}`, token: fakeApnsToken(`ada-apns-${run}`) };
    const boPhone = { deviceId: `bo-pixel-${run}`, token: `fcm-bo-${run}` };
    const cyPhone = { deviceId: `cy-iphone-${run}`, token: fakeApnsToken(`cy-apns-${run}`) };
    await withApp(async (app) => {
      const captured = capturePush();
      ownerToken = app.jwt.sign(claims(ownerSub));
      const ada = app.jwt.sign(claims(`ada-push-rs-${run}`));
      const bo = app.jwt.sign(claims(`bo-push-rs-${run}`));
      const cy = app.jwt.sign(claims(`cy-push-rs-${run}`));
      roomId = await createRoom(app, ownerToken, ownerSub);
      await addMember(app, roomId, ownerToken, ada, "Ada");
      await addMember(app, roomId, ownerToken, bo, "Bo");
      await addMember(app, roomId, ownerToken, cy, "Cy");
      // The path the phone's outbox replays: Ada runs a debug build, so APNs must use the sandbox.
      const register = async (token: string, payload: Record<string, unknown>) => {
        const res = await app.inject({ method: "POST", url: "/chat/push/tokens", payload, headers: { authorization: `Bearer ${token}` } });
        assert.equal(res.statusCode, 201);
      };
      await register(ada, { ...adaPhone, platform: "ios", apnsEnvironment: "development" });
      await register(bo, { ...boPhone, platform: "android" });
      await register(cy, { ...cyPhone, platform: "ios", apnsEnvironment: "production" });
      // Cy signs out before the restart.
      const signOut = await app.inject({
        method: "DELETE",
        url: `/chat/devices/${encodeURIComponent(cyPhone.deviceId)}`,
        headers: { authorization: `Bearer ${cy}` }
      });
      assert.equal(signOut.statusCode, 204);

      assert.equal((await send(app, ownerToken, roomId, { clientMessageId: "pre", text: "starting now" })).statusCode, 201);
      await _settleChatPushForTests();
      assert.equal(captured.length, 1, "the crew is pushed before the restart");
    });

    // A fresh process has no push devices in memory; they must come back from Postgres.
    const script = `
      const { buildApp } = await import(process.argv[1]);
      const { setChatPushTransport } = await import(new URL("./lib/chatPushDispatch.js", process.argv[1]).href);
      const { _settleChatPushForTests } = await import(new URL("./routes/chatRoutes.js", process.argv[1]).href);
      const [roomId, owner] = process.argv.slice(2);
      const pushes = [];
      setChatPushTransport(async (input) => {
        pushes.push({ title: input.title, kind: input.kind, roomId: input.roomId, body: input.body, targets: input.targets });
        return { delivered: input.targets.length, attempts: input.targets.length, failures: [], invalidDeviceIds: [] };
      });
      const app = buildApp();
      await app.ready();
      const sent = await app.inject({
        method: "POST",
        url: "/chat/rooms/" + roomId + "/messages",
        payload: { clientMessageId: "post", text: "leaving aid 3, see you at aid 4" },
        headers: { authorization: "Bearer " + owner }
      });
      await _settleChatPushForTests();
      process.stdout.write("\\nRESULT:" + JSON.stringify({ status: sent.statusCode, pushes }) + "\\n");
      await app.close();
      process.exit(0);
    `;
    type Target = { platform: string; token: string; deviceId: string; apnsEnvironment?: string };
    const result = runInFreshProcess<{
      status: number;
      pushes: Array<{ title: string; kind: string; roomId: string; body: string; targets: Target[] }>;
    }>(script, [roomId, ownerToken]);
    assert.equal(result.status, 201);
    assert.equal(result.pushes.length, 1, "one push fan-out for the runner's message");
    const push = result.pushes[0]!;
    assert.equal(push.kind, "chat");
    assert.equal(push.roomId, roomId);
    assert.equal(push.title, "Leadville 100");
    assert.match(push.body, /leaving aid 3, see you at aid 4/);
    const targets = push.targets
      .map((t) => ({ platform: t.platform, deviceId: t.deviceId, token: t.token, apnsEnvironment: t.apnsEnvironment ?? null }))
      .sort((a, b) => a.deviceId.localeCompare(b.deviceId));
    assert.deepEqual(
      targets,
      [
        { platform: "ios", ...adaPhone, apnsEnvironment: "development" },
        { platform: "android", ...boPhone, apnsEnvironment: null }
      ].sort((a, b) => a.deviceId.localeCompare(b.deviceId)),
      "Ada's debug iPhone (sandbox) and Bo's Pixel; not Cy's signed-out phone, not the runner's own"
    );
  }
);

test("account deletion removes the messages and photos a user sent, and nobody else's", async () => {
  await withApp(async (app) => {
    const owner = app.jwt.sign(claims("owner-gone"));
    const crew = app.jwt.sign(claims("crew-gone"));
    const roomId = await createRoom(app, owner, "owner-gone");
    await addMember(app, roomId, owner, crew, "Ada");
    const upload = await app.inject({
      method: "POST",
      url: `/chat/rooms/${roomId}/photos`,
      payload: JPEG_BYTES,
      headers: { authorization: `Bearer ${crew}`, "content-type": "image/jpeg" }
    });
    const { photoKey } = upload.json() as ChatPhotoUploadResponse;
    await send(app, crew, roomId, { clientMessageId: "c1", text: "mine", photoKey });
    await send(app, owner, roomId, { clientMessageId: "o1", text: "theirs" });
    const result = await deleteChatDataForUser("crew-gone");
    assert.equal(result.messagesPurged, 1);
    const page = (await list(app, owner, roomId)).json() as ChatMessagePage;
    assert.deepEqual(page.messages.map((m) => m.text), ["theirs"]);
  });
});
