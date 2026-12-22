/**
 * Account deletion (#560, App Store 5.1.1(v), Google Play account deletion).
 *
 * Order matters:
 * 1. Rooms. Runner-owned rooms close for everyone (room, invites, runtime, track, chat messages
 *    and photos, finished effort, course-history record). In rooms someone else owns, only the membership and
 *    the user's invites go; their event-log entries are re-attributed to a placeholder.
 * 2. Per-user stores: activity history, pacing estimates, finished efforts, the chat messages the
 *    user sent in other rooms, chat push devices and prefs, Strava (deauthorize at Strava best
 *    effort, then delete tokens and OAuth state).
 *    Running bulk uploads stop first, so none of them saves a run after these deletes.
 *    Room removals are the exception: they are kept under a keyed hash of the user id
 *    (roomRemovalStore.ts), so a sign-in that comes back with the same id stays removed.
 * 3. Auth0 user last. If it fails the caller returns 502 and the client keeps the session, so a
 *    retry (every step above is idempotent) can finish the job.
 */
import { createHash } from "node:crypto";
import type { FastifyBaseLogger } from "fastify";
import type { AccountDeletionResult } from "@crewcue/contracts";
import { listRaceRoomsForAccount, removeMemberForAccountDeletion } from "../routes/raceRooms.js";
import { resolveStravaClientConfig } from "../routes/stravaRoutes.js";
import { deleteActivityHistoryForAthlete } from "./activityHistoryStore.js";
import { deletePacingEstimatesForAthlete } from "./pacingEstimateStore.js";
import { deleteFinishedEffortsForAthlete } from "./finishedEffortStore.js";
import { deleteChatDataForUser } from "./chatPersistence.js";
import { deleteRaceRoomAndData } from "./raceRoomDeletion.js";
import { hashRoomRemovalsForDeletedUser } from "./roomRemovalStore.js";
import { cancelUploadJobsFor } from "./uploadJobs.js";
import { raceOwnerOf } from "./planAuthority.js";
import {
  deleteOAuthPendingStatesForAthlete,
  deleteStravaConnection,
  getStravaConnection
} from "./stravaConnectionStore.js";
import { deauthorizeStravaAccess } from "./strava/stravaClient.js";
import { DELETED_ACCOUNT_ACTOR, forgetPlatformEventsForAccountDeletion } from "./platformEventLog.js";
import { anonymizePersistedPlatformEventActor } from "./roomPersistence.js";
import { anonymizeBillingForUser } from "./billingStore.js";
import {
  deleteAuth0User,
  isAuth0Subject,
  readAuth0ManagementConfig,
  type Auth0ManagementConfig,
  type FetchLike
} from "./auth0Management.js";

export type AccountDeletionDeps = {
  /** Defaults to env (`AUTH0_MGMT_*`). `null` forces "not configured". */
  auth0Config?: Auth0ManagementConfig | null;
  auth0Fetch?: FetchLike;
};

export class IdentityDeletionError extends Error {
  constructor(readonly cause: unknown) {
    super("identity provider deletion failed");
    this.name = "IdentityDeletionError";
  }
}

let depsOverrideForTests: AccountDeletionDeps | undefined;

export function setAccountDeletionDepsForTests(deps: AccountDeletionDeps | undefined): void {
  depsOverrideForTests = deps;
}

/** Log-safe stand-in for the subject (audit lines carry no PII). */
export function hashedSubject(sub: string): string {
  return createHash("sha256").update(sub, "utf8").digest("hex").slice(0, 16);
}

export async function deleteAccountData(
  identity: { sub: string; email?: string },
  log: FastifyBaseLogger,
  depsInput: AccountDeletionDeps = depsOverrideForTests ?? {}
): Promise<AccountDeletionResult> {
  const { sub } = identity;
  const subjectHash = hashedSubject(sub);

  // A bulk import still reading an export would save its runs after step 2 deleted them.
  await cancelUploadJobsFor(sub);

  // 1. Rooms.
  const rooms = await listRaceRoomsForAccount(sub);
  const ownedRoomIds: string[] = [];
  let membershipsRemoved = 0;
  for (const room of rooms) {
    // Owned: their own race, or one they created that has no athlete yet (they own it until then).
    // A room stored before #911 may name as `athleteId` someone who never joined; it is not theirs.
    if (raceOwnerOf(room) === sub) {
      // The same full delete the unpaid race sweeper uses (room, track, chat, effort, history).
      await deleteRaceRoomAndData(room.id);
      ownedRoomIds.push(room.id);
    } else if (await removeMemberForAccountDeletion(room.id, sub, identity.email, log)) {
      membershipsRemoved += 1;
    }
  }
  forgetPlatformEventsForAccountDeletion({ roomIds: ownedRoomIds, actorUserId: sub });
  await anonymizePersistedPlatformEventActor(sub, DELETED_ACCOUNT_ACTOR);
  // Purchases stay for refunds and store reconciliation; only the link to this user goes.
  await anonymizeBillingForUser(sub);

  // 2. Per-user stores.
  const activityHistoryDeleted = await deleteActivityHistoryForAthlete(sub);
  const pacingEstimatesDeleted = await deletePacingEstimatesForAthlete(sub);
  const finishedEffortsDeleted = await deleteFinishedEffortsForAthlete(sub);
  // Removals from other people's rooms stay in force, keyed by a hash of the id instead of the id.
  await hashRoomRemovalsForDeletedUser(sub);
  const chat = await deleteChatDataForUser(sub);

  const strava = await getStravaConnection(sub);
  const stravaConfig = resolveStravaClientConfig();
  if (strava && stravaConfig) {
    try {
      await deauthorizeStravaAccess(stravaConfig, strava);
    } catch (err) {
      log.warn({ err, subject: subjectHash }, "account_deletion_strava_deauthorize_failed");
    }
  }
  const stravaDisconnected = await deleteStravaConnection(sub);
  await deleteOAuthPendingStatesForAthlete(sub);

  // 3. Identity provider.
  let identityProvider: AccountDeletionResult["identityProvider"];
  const auth0Config = depsInput.auth0Config === undefined ? readAuth0ManagementConfig() : depsInput.auth0Config;
  if (!isAuth0Subject(sub)) {
    identityProvider = "not_applicable";
  } else if (!auth0Config) {
    identityProvider = "not_configured";
    log.warn({ subject: subjectHash }, "account_deletion_auth0_not_configured");
  } else {
    try {
      identityProvider = await deleteAuth0User(auth0Config, sub, depsInput.auth0Fetch);
    } catch (err) {
      log.error({ err, subject: subjectHash }, "account_deletion_auth0_failed");
      throw new IdentityDeletionError(err);
    }
  }

  const result: AccountDeletionResult = {
    deleted: true,
    roomsClosed: ownedRoomIds.length,
    membershipsRemoved,
    activityHistoryDeleted,
    pacingEstimatesDeleted,
    finishedEffortsDeleted,
    pushDevicesDeleted: chat.pushDevicesPurged,
    chatPrefsDeleted: chat.prefsPurged,
    stravaDisconnected,
    identityProvider
  };
  log.info({ accountDeletion: { subject: subjectHash, ...result } }, "account_deleted");
  return result;
}
