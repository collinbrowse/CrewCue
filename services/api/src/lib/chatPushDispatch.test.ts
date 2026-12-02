import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import {
  CHAT_PUSH_PREVIEW_MAX_CHARS,
  GENERIC_CHAT_PUSH_BODY,
  chatPushBody,
  devicesToTargets,
  dispatchChatPush,
  resetChatPushTransport,
  setChatPushTransport,
  transportFromEnv,
  type ChatPushDispatchInput
} from "./chatPushDispatch.js";
import {
  _resetChatPersistenceForTests,
  listChatPushDevicesForUsers,
  upsertChatPushDevice
} from "./chatPersistence.js";
import { fcmTransport, type FcmFetch } from "./chatPushTransports.js";

test("dispatchChatPush falls back to generic copy for an empty body", async () => {
  const captured: ChatPushDispatchInput[] = [];
  setChatPushTransport(async (input) => {
    captured.push(input);
    return { delivered: input.targets.length, attempts: input.targets.length, failures: [], invalidDeviceIds: [] };
  });
  try {
    await dispatchChatPush({
      roomId: "room-1",
      title: "Leadville 100",
      body: "  ",
      targets: [{ platform: "ios", token: "t", userId: "u", deviceId: "d" }]
    });
    assert.equal(captured[0]?.body, GENERIC_CHAT_PUSH_BODY);
    assert.equal(captured[0]?.kind, "chat");
  } finally {
    resetChatPushTransport();
  }
});

test("dispatchChatPush skips the transport when there are no targets", async () => {
  let called = false;
  setChatPushTransport(async () => {
    called = true;
    return { delivered: 0, attempts: 0, failures: [], invalidDeviceIds: [] };
  });
  try {
    const result = await dispatchChatPush({ roomId: "r", title: "t", body: "b", targets: [] });
    assert.equal(called, false);
    assert.equal(result.attempts, 0);
  } finally {
    resetChatPushTransport();
  }
});

test("dispatchChatPush prunes devices the provider rejected", async () => {
  _resetChatPersistenceForTests();
  const now = new Date().toISOString();
  await upsertChatPushDevice({ deviceId: "dead", userId: "u1", platform: "android", token: "old", registeredAt: now });
  await upsertChatPushDevice({ deviceId: "alive", userId: "u1", platform: "ios", token: "new", registeredAt: now });
  setChatPushTransport(async () => ({
    delivered: 1,
    attempts: 2,
    failures: [{ deviceId: "dead", reason: "UNREGISTERED" }],
    invalidDeviceIds: ["dead"]
  }));
  try {
    const devices = await listChatPushDevicesForUsers(["u1"]);
    await dispatchChatPush({
      roomId: "r",
      title: "t",
      body: "b",
      targets: devices.map((d) => ({ platform: d.platform, token: d.token, userId: d.userId, deviceId: d.deviceId }))
    });
    const left = await listChatPushDevicesForUsers(["u1"]);
    assert.deepEqual(left.map((d) => d.deviceId), ["alive"]);
  } finally {
    resetChatPushTransport();
  }
});

test("dispatchChatPush keeps another account's live token on the same phone when FCM rejects a dead one", async () => {
  // Android's device id is the phone's ANDROID_ID, shared by every account signed in on it, and
  // sign-out deletes the FCM token. An offline sign-out leaves the old account's row on a dead
  // token; the next account on the phone registers a fresh token under the same device id.
  _resetChatPersistenceForTests();
  const now = new Date().toISOString();
  await upsertChatPushDevice({
    deviceId: "pixel",
    userId: "shared-phone-signed-out",
    platform: "android",
    token: "fcm-dead-old-account",
    registeredAt: now
  });
  await upsertChatPushDevice({
    deviceId: "pixel",
    userId: "shared-phone-crew",
    platform: "android",
    token: "fcm-live-new-account",
    registeredAt: now
  });
  const rsaKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
    type: "pkcs8",
    format: "pem"
  }) as string;
  const fetchImpl: FcmFetch = async (url, init) => {
    if (url === "https://oauth2.googleapis.com/token") {
      return { status: 200, text: async () => JSON.stringify({ access_token: "at", expires_in: 3600 }) };
    }
    const token = (JSON.parse(init.body) as { message: { token: string } }).message.token;
    if (token === "fcm-dead-old-account") {
      return {
        status: 404,
        text: async () => JSON.stringify({ error: { status: "NOT_FOUND", details: [{ errorCode: "UNREGISTERED" }] } })
      };
    }
    return { status: 200, text: async () => "{}" };
  };
  setChatPushTransport(
    fcmTransport(
      { project_id: "crewcue-test", client_email: "push@crewcue-test.iam.gserviceaccount.com", private_key: rsaKey },
      fetchImpl,
      { sleep: async () => undefined }
    )
  );
  try {
    const devices = await listChatPushDevicesForUsers(["shared-phone-signed-out", "shared-phone-crew"]);
    const result = await dispatchChatPush({ roomId: "r", title: "t", body: "b", targets: devicesToTargets(devices) });
    assert.equal(result.delivered, 1);
    const left = await listChatPushDevicesForUsers(["shared-phone-signed-out", "shared-phone-crew"]);
    assert.deepEqual(
      left.map((d) => `${d.userId}:${d.token}`),
      ["shared-phone-crew:fcm-live-new-account"]
    );
  } finally {
    resetChatPushTransport();
    _resetChatPersistenceForTests();
  }
});

test("chatPushBody names the sender and trims long previews", () => {
  assert.equal(chatPushBody("Ada", "on my way", false), "Ada: on my way");
  assert.equal(chatPushBody("Ada", "", true), "Ada sent a photo");
  const long = chatPushBody("Ada", "x".repeat(500), false);
  assert.equal(long.length, "Ada: ".length + CHAT_PUSH_PREVIEW_MAX_CHARS);
  assert.ok(long.endsWith("…"));
});

test("transportFromEnv logs only when APNs and FCM are unconfigured", async () => {
  const transport = transportFromEnv({});
  const result = await transport({
    roomId: "r",
    title: "t",
    body: "b",
    targets: [{ platform: "ios", token: "t", userId: "u", deviceId: "d" }]
  });
  assert.equal(result.delivered, 0);
  assert.deepEqual(result.invalidDeviceIds, []);
});

test("dispatchChatPush keeps a device that re-registered a fresh token while its old token was being rejected", async () => {
  _resetChatPersistenceForTests();
  const now = new Date().toISOString();
  await upsertChatPushDevice({ deviceId: "pixel", userId: "crew-1", platform: "android", token: "old", registeredAt: now });
  const targets = devicesToTargets(await listChatPushDevicesForUsers(["crew-1"]));
  let releaseSend: () => void = () => undefined;
  let sendStarted: () => void = () => undefined;
  const started = new Promise<void>((resolve) => {
    sendStarted = resolve;
  });
  // The provider holds the send (retries, a slow peer target), then says the old token is dead.
  setChatPushTransport(
    (input) =>
      new Promise((resolve) => {
        sendStarted();
        releaseSend = () =>
          resolve({
            delivered: 0,
            attempts: 1,
            failures: [{ deviceId: "pixel", reason: "UNREGISTERED" }],
            invalidDeviceIds: input.targets.map((t) => t.deviceId)
          });
      })
  );
  try {
    const sending = dispatchChatPush({ roomId: "room-1", title: "Race", body: "Ada: at mile 40", targets });
    await started;
    // Meanwhile FCM rotated the token and the phone re-registered it (onNewToken).
    await upsertChatPushDevice({ deviceId: "pixel", userId: "crew-1", platform: "android", token: "fresh", registeredAt: now });
    releaseSend();
    await sending;
    const devices = await listChatPushDevicesForUsers(["crew-1"]);
    assert.deepEqual(
      devices.map((d) => [d.deviceId, d.token]),
      [["pixel", "fresh"]],
      "the fresh token must survive the old token's rejection"
    );
  } finally {
    resetChatPushTransport();
    _resetChatPersistenceForTests();
  }
});
