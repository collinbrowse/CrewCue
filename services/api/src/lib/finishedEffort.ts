/**
 * Builds the finished-effort record for a room the moment its runner crosses the finish
 * (plan PR 6): plan accuracy, the runner's measured slowdown, and each stop.
 */
import type { RaceCourse, RaceRoomProjectionCore } from "@crewcue/contracts";
import type { CourseMetricPoint } from "@crewcue/map-core";
import type { FinishedEffort, FinishedStop } from "./finishedEffortStore.js";
import { sunElevationDegrees } from "./pacingEstimate/microModel/sun.js";
import { NIGHT_SUN_ELEVATION_DEGREES } from "./projectionTuning.js";
import {
  finishCheckpointIndex,
  hasUsableBaselineTrack,
  isAtCourseEnd,
  plannedElapsedSecondsForDistance,
  reachesRouteEnd,
  routeEndFinishRowId
} from "./raceProjection.js";
import { measureSlowdownSlope, unfadedPlanCurve, type TimedSection } from "./runnerSlowdown.js";

/**
 * Where the race's finish line is, by the one finish rule (`finishCheckpointIndex`): a checkpoint
 * (`index` ≥ 0), or, on a course whose checkpoints stop short of the route's end (no finish
 * waypoint), the route's end (`index` -1). Null when the course has no finish to read.
 */
function finishOf(course: RaceCourse, courseLengthMeters: number): { index: number } | null {
  if (course.checkpoints.length < 2) return null;
  const index = finishCheckpointIndex(course.checkpoints, courseLengthMeters);
  if (index >= 0) return { index };
  return routeEndFinishRowId(course.checkpoints, courseLengthMeters) !== undefined ? { index: -1 } : null;
}

/**
 * True when this projection is the first to show the runner at the finish: the finish checkpoint
 * crossed, or, with no finish checkpoint, the route's end reached (`reachesRouteEnd`, or
 * `reachedRouteEndAt` when the caller folded several samples and one of them reached it). The last
 * aid station of a course with no finish waypoint is not the finish.
 */
export function justFinished(
  previous: { splitCrossedAt: Record<string, string>; lastProgressMeters: number } | undefined,
  core: RaceRoomProjectionCore,
  course: RaceCourse,
  reachedRouteEndAt?: string
): boolean {
  const finish = finishOf(course, core.courseLengthMeters);
  if (!finish) return false;
  if (finish.index >= 0) {
    const id = course.checkpoints[finish.index]!.id;
    const row = core.checkpointSplits.find((r) => r.checkpointId === id);
    return Boolean(row?.crossedAtRecordedAt) && !previous?.splitCrossedAt[id];
  }
  return (
    reachedRouteEndAt !== undefined ||
    reachesRouteEnd(previous?.lastProgressMeters, core.progressMeters, core.courseLengthMeters)
  );
}

export function buildFinishedEffort(input: {
  roomId: string;
  athleteUserId: string;
  course: RaceCourse;
  core: RaceRoomProjectionCore;
  routeMetricPoints: CourseMetricPoint[];
  raceAnchorIso: string;
  plannedPaceSecondsPerKm: number;
  /**
   * With no finish checkpoint: when the runner first reached the route's end. A backlog upload
   * folds many samples into one projection, and its newest one may be after the finish.
   * Defaults to the projection's own sample (`asOfRecordedAt`).
   */
  reachedRouteEndAt?: string;
}): FinishedEffort | null {
  const { course, core } = input;
  const splits = core.checkpointSplits;
  const length = core.courseLengthMeters;
  const finish = finishOf(course, length);
  if (!finish) return null;
  const startMs = Date.parse(input.raceAnchorIso);
  // At a finish checkpoint, its crossing. At the route's end, the first sample there.
  let actualFinishSeconds: number;
  if (finish.index >= 0) {
    const row = splits[finish.index];
    if (!row?.crossedAtRecordedAt || row.actualElapsedSecondsAtCross == null) return null;
    actualFinishSeconds = row.actualElapsedSecondsAtCross;
  } else {
    if (input.reachedRouteEndAt === undefined && !isAtCourseEnd(core.progressMeters, length)) return null;
    actualFinishSeconds = (Date.parse(input.reachedRouteEndAt ?? core.asOfRecordedAt) - startMs) / 1000;
    if (!Number.isFinite(actualFinishSeconds) || actualFinishSeconds <= 0) return null;
  }

  // Plan accuracy: the plan's moving finish plus its planned stops.
  let plannedFinishSeconds: number | undefined;
  if (hasUsableBaselineTrack(course.baselineTrack, length)) {
    const plannedStops = splits.reduce((sum, row) => sum + row.plannedStopSeconds, 0);
    plannedFinishSeconds =
      plannedElapsedSecondsForDistance({
        distanceMetersFromStart: length,
        plannedPaceSecondsPerKm: input.plannedPaceSecondsPerKm,
        baselineTrack: course.baselineTrack,
        courseLengthMeters: length
      }) + plannedStops;
  }

  // Slowdown: moving time between consecutive crossings vs the unfaded cold-start shape. With no
  // finish checkpoint, the last section runs from the last crossing to the route's end.
  const plan = unfadedPlanCurve(input.routeMetricPoints);
  const scale = plan.lengthMeters > 0 ? plan.lengthMeters / length : 1;
  const sections: TimedSection[] = [];
  const stopAt = (i: number) =>
    splits[i]!.visits.reduce((sum, visit) => sum + (visit.activeActualStopSeconds ?? 0), 0);
  const timed = splits.map((row, i) => ({
    i,
    meters: row.distanceMetersFromStart,
    seconds: row.actualElapsedSecondsAtCross
  }));
  if (finish.index < 0) {
    timed.push({ i: -1, meters: length, seconds: actualFinishSeconds });
  }
  for (let n = 1; n < timed.length; n += 1) {
    const a = timed[n - 1]!;
    const b = timed[n]!;
    if (a.seconds == null || b.seconds == null) continue;
    const actualSeconds = b.seconds - a.seconds - stopAt(a.i);
    const plannedSeconds = plan.plannedAt(b.meters * scale) - plan.plannedAt(a.meters * scale);
    sections.push({ startMeters: a.meters, endMeters: b.meters, actualSeconds, plannedSeconds });
  }
  const slowdownSlope = measureSlowdownSlope(sections, length);

  const stops: FinishedStop[] = [];
  splits.forEach((row, i) => {
    // The start's and the finish checkpoint's stops are not on the way; every aid's is.
    if (i === 0 || i === finish.index || row.totalActualStopSeconds == null) return;
    const checkpoint = course.checkpoints.find((cp) => cp.id === row.checkpointId);
    const arrivedMs = row.crossedAtRecordedAt ? Date.parse(row.crossedAtRecordedAt) : Number.NaN;
    const dark =
      checkpoint && !Number.isNaN(arrivedMs)
        ? sunElevationDegrees(arrivedMs, checkpoint.latitude, checkpoint.longitude) < NIGHT_SUN_ELEVATION_DEGREES
        : false;
    stops.push({
      checkpointId: row.checkpointId,
      tags: checkpoint?.tags ?? [],
      plannedStopSeconds: row.plannedStopSeconds,
      actualStopSeconds: row.totalActualStopSeconds,
      progress: length > 0 ? row.distanceMetersFromStart / length : 0,
      dark
    });
  });

  return {
    roomId: input.roomId,
    athleteUserId: input.athleteUserId,
    finishedAt: new Date(startMs + actualFinishSeconds * 1000).toISOString(),
    courseLengthMeters: length,
    actualFinishSeconds,
    ...(plannedFinishSeconds !== undefined && plannedFinishSeconds > 0
      ? { plannedFinishSeconds, planLogError: Math.log(actualFinishSeconds / plannedFinishSeconds) }
      : {}),
    ...(course.baselineTrack?.planProfileBranch ? { planBranch: course.baselineTrack.planProfileBranch } : {}),
    ...(slowdownSlope !== null ? { slowdownSlope } : {}),
    stops
  };
}
