import type {
  CheckpointStoppageSummary,
  CheckpointVisit,
  CheckpointVisitAutoData,
  CheckpointVisitSource,
  ProjectionWeatherStub,
  RaceCourseBaselineTrack,
  RaceCourse,
  RaceCourseCheckpoint,
  RaceRoomProjectionCore,
  RaceCheckpointSplitRow,
  RemainingCheckpointEta
} from "@crewcue/contracts";
import {
  type CourseMetricPoint,
  geodesicDistanceMeters,
  geodesicPolylineLength,
  geodesicProjectPointToPolyline,
  geodesicProjectPointToPolylineNearProgress
} from "@crewcue/map-core";
import {
  isProjectionTunedConstantsEnabled,
  K_STOP,
  LIVE_BIAS_A,
  LIVE_BIAS_B,
  LIVE_BIAS_C,
  LIVE_RATIO_HALF_LIFE_METERS,
  LIVE_RATIO_MIN_PLAN_SECONDS,
  LIVE_TRUST_VARIANCE,
  PLAN_LOG_SIGMA,
  PLAN_LOG_SIGMA_DEFAULT
} from "./projectionTuning.js";
import { arrivalWindow } from "./arrivalWindows.js";

const EPS_M = 0.05;

export const DEFAULT_PLANNED_PACE_SECONDS_PER_KM = 480;

/** Default straight-line course (~2.2 km) used when activation omits `course`. */
export const DEFAULT_RACE_COURSE: RaceCourse = {
  checkpoints: [
    { id: "cp-start", latitude: 36.5, longitude: -118.5 },
    { id: "cp-mid", latitude: 36.51, longitude: -118.5 },
    { id: "cp-finish", latitude: 36.52, longitude: -118.5 }
  ]
};

type VisitAccumulator = {
  arrivalRecordedAt: string | null;
  departureRecordedAt: string | null;
  firstSlowedAt: string | null;
  accumulatedStopSeconds: number;
};

type ProjectionPreviousCheckpointVisit = {
  visitIndex: number;
  resolvedSource: CheckpointVisitSource;
  manualEntry?: CheckpointVisit["manualEntry"];
  note?: string;
};

/**
 * The index a checkpoint's next visit takes: one past the highest it has. A visit keeps its index
 * for as long as it exists (a client refers to it by checkpoint and index), so dropping one (an
 * auto visit pings that are pre-start now made) leaves a gap rather than renumbering the rest.
 */
export function nextVisitIndex(visits: ReadonlyArray<{ visitIndex: number }>): number {
  return visits.reduce((highest, visit) => Math.max(highest, visit.visitIndex), 0) + 1;
}

function checkpointsAsMetricPoints(checkpoints: RaceCourseCheckpoint[]): CourseMetricPoint[] {
  return checkpoints.map((p) => ({ latitude: p.latitude, longitude: p.longitude }));
}

/**
 * Cumulative arc length at each checkpoint along the canonical route (from `distanceMetersFromStart`
 * on each checkpoint, computed at course save). Chord-only fallback is not supported.
 */
export function cumulativeDistanceAtCheckpoints(checkpoints: RaceCourseCheckpoint[]): number[] {
  if (checkpoints.length === 0) {
    return [];
  }
  if (
    !checkpoints.every(
      (c) => typeof c.distanceMetersFromStart === "number" && Number.isFinite(c.distanceMetersFromStart)
    )
  ) {
    throw new Error("checkpoint_distance_meters_from_start_required");
  }
  return checkpoints.map((c) => c.distanceMetersFromStart!);
}

export function hasUsableBaselineTrack(
  baselineTrack: RaceCourseBaselineTrack | undefined,
  courseLengthMeters: number
): baselineTrack is RaceCourseBaselineTrack {
  if (!baselineTrack || baselineTrack.points.length < 2) {
    return false;
  }

  let prevDistance = -1;
  let prevElapsed = -1;
  for (const point of baselineTrack.points) {
    if (!Number.isFinite(point.distanceMetersFromStart) || !Number.isFinite(point.referenceElapsedSeconds)) {
      return false;
    }
    if (point.distanceMetersFromStart < 0 || point.referenceElapsedSeconds < 0) {
      return false;
    }
    if (prevDistance >= 0 && point.distanceMetersFromStart <= prevDistance + EPS_M) {
      return false;
    }
    if (prevElapsed >= 0 && point.referenceElapsedSeconds <= prevElapsed + 1e-9) {
      return false;
    }
    prevDistance = point.distanceMetersFromStart;
    prevElapsed = point.referenceElapsedSeconds;
  }

  const firstPoint = baselineTrack.points[0]!;
  const lastPoint = baselineTrack.points[baselineTrack.points.length - 1]!;
  return firstPoint.distanceMetersFromStart <= EPS_M && lastPoint.distanceMetersFromStart + EPS_M >= courseLengthMeters;
}

function interpolateReferenceElapsedSeconds(
  baselineTrack: RaceCourseBaselineTrack,
  distanceMetersFromStart: number
): number {
  const clampedDistance = Math.max(0, distanceMetersFromStart);
  const points = baselineTrack.points;

  if (clampedDistance <= points[0]!.distanceMetersFromStart) {
    return points[0]!.referenceElapsedSeconds;
  }

  for (let index = 1; index < points.length; index++) {
    const prev = points[index - 1]!;
    const next = points[index]!;
    if (clampedDistance <= next.distanceMetersFromStart) {
      const spanDistance = next.distanceMetersFromStart - prev.distanceMetersFromStart;
      const t =
        spanDistance <= EPS_M ? 0 : (clampedDistance - prev.distanceMetersFromStart) / spanDistance;
      return prev.referenceElapsedSeconds + t * (next.referenceElapsedSeconds - prev.referenceElapsedSeconds);
    }
  }

  return points[points.length - 1]!.referenceElapsedSeconds;
}

/**
 * Moving-time elapsed (seconds) to a distance along the course — baseline track when usable,
 * otherwise distance × planned pace. Does not include planned stoppage or delay overrides.
 */
export function plannedElapsedSecondsForDistance(input: {
  distanceMetersFromStart: number;
  plannedPaceSecondsPerKm: number;
  baselineTrack?: RaceCourseBaselineTrack;
  courseLengthMeters: number;
}): number {
  const { distanceMetersFromStart, plannedPaceSecondsPerKm, baselineTrack, courseLengthMeters } = input;
  if (hasUsableBaselineTrack(baselineTrack, courseLengthMeters)) {
    return interpolateReferenceElapsedSeconds(baselineTrack, distanceMetersFromStart);
  }
  return (distanceMetersFromStart / 1000) * plannedPaceSecondsPerKm;
}

function checkpointRadiusMeters(checkpoint: RaceCourseCheckpoint): number {
  return checkpoint.stoppageRadiusMeters ?? 150;
}

function checkpointPlannedStopSeconds(checkpoint: RaceCourseCheckpoint): number {
  return Math.max(0, checkpoint.plannedStopSeconds ?? 0);
}

/** How far a length may be from the course length and still be read as it (`withinCourseLength`). */
export const COURSE_LENGTH_TOLERANCE_METERS = 100;
export const COURSE_LENGTH_TOLERANCE_RATIO = 0.01;

/**
 * Whether `meters` is the course length `courseLengthMeters`: within 1% of it or 100 m,
 * whichever is larger.
 */
export function withinCourseLength(meters: number, courseLengthMeters: number): boolean {
  const tolerance = Math.max(COURSE_LENGTH_TOLERANCE_METERS, courseLengthMeters * COURSE_LENGTH_TOLERANCE_RATIO);
  return Math.abs(meters - courseLengthMeters) <= tolerance;
}

/**
 * Whether a checkpoint `distanceMeters` from the start is at the course's end (the finish line):
 * at or past the course length, or short of it by no more than the tolerance. A course file with
 * no finish waypoint has its farthest checkpoint (its last aid station) well short of the end.
 */
export function isAtCourseEnd(distanceMeters: number, courseLengthMeters: number): boolean {
  return distanceMeters >= courseLengthMeters || withinCourseLength(distanceMeters, courseLengthMeters);
}

/**
 * Whether a projection at `progressMeters` is the runner's first at the route's end (`isAtCourseEnd`):
 * the previous one's progress (`previousProgressMeters`, undefined with none) was not there yet.
 * The finish of a course with no finish checkpoint.
 */
export function reachesRouteEnd(
  previousProgressMeters: number | undefined,
  progressMeters: number,
  courseLengthMeters: number
): boolean {
  const atEnd = (meters: number) => isAtCourseEnd(meters, courseLengthMeters);
  return atEnd(progressMeters) && !(previousProgressMeters !== undefined && atEnd(previousProgressMeters));
}

/** What the finish rule reads of a checkpoint (`finishCheckpointIndex`). */
export type FinishCandidate = Pick<RaceCourseCheckpoint, "id" | "title" | "tags" | "distanceMetersFromStart">;

/** Whether a checkpoint is marked as the finish: `finish`, in any case, as its id, title or a tag. */
export function isMarkedFinish(checkpoint: FinishCandidate): boolean {
  const isFinish = (value: string | undefined) => value?.trim().toLowerCase() === "finish";
  return isFinish(checkpoint.id) || isFinish(checkpoint.title) || (checkpoint.tags ?? []).some((tag) => isFinish(tag));
}

/**
 * Index of the finish checkpoint, the one rule the projection, the schedule and the unpaid teaser
 * read the finish line with: the farthest checkpoint along the course, ties keeping the later
 * row, when it is at the course's end (`isAtCourseEnd`) or marked as the finish
 * (`isMarkedFinish`: a finish waypoint a little more than 1% short of where the route ends is
 * still the finish). The finish ETA is the arrival there, so it never adds this checkpoint's own
 * planned stop. -1 when there is no finish checkpoint: a course of fewer than two checkpoints (no
 * finish apart from the start), one whose checkpoints stop short of the route's end with no
 * finish among them (no finish waypoint), where the finish is read at the route's end and every
 * checkpoint's stop is on the way there, or one with a checkpoint whose distance is unknown.
 */
export function finishCheckpointIndex(checkpoints: readonly FinishCandidate[], courseLengthMeters: number): number {
  if (checkpoints.length < 2) {
    return -1;
  }
  let best = -1;
  let bestDistance = -Infinity;
  for (const [index, checkpoint] of checkpoints.entries()) {
    const distance = checkpoint.distanceMetersFromStart;
    if (typeof distance !== "number" || !Number.isFinite(distance)) {
      return -1;
    }
    if (distance >= bestDistance) {
      best = index;
      bestDistance = distance;
    }
  }
  return isAtCourseEnd(bestDistance, courseLengthMeters) || isMarkedFinish(checkpoints[best]!) ? best : -1;
}

/**
 * The `checkpointId` of the schedule's route-end finish row (`routeEndFinishRowId`): `finish`, or,
 * when a checkpoint already has that id in any case, `route-finish` (then numbered) so the row
 * never names one.
 */
const ROUTE_END_FINISH_ROW_IDS = ["finish", "route-finish"];

/**
 * The id of the finish row a schedule adds at the end of the route on a course with no finish
 * checkpoint (`finishCheckpointIndex` is -1 with every checkpoint's distance known: a course file
 * with no finish waypoint, whose checkpoints stop at its last aid station), paid and unpaid alike.
 * The row is the finish line, so a timeline's last row (its TARGET) is the race's finish, not
 * the last aid's ETA. It names no checkpoint of the course. Undefined when a checkpoint is the
 * finish, or the course has fewer than two checkpoints or one of unknown distance.
 */
export function routeEndFinishRowId(checkpoints: readonly FinishCandidate[], courseLengthMeters: number): string | undefined {
  if (checkpoints.length < 2 || finishCheckpointIndex(checkpoints, courseLengthMeters) >= 0) {
    return undefined;
  }
  if (!checkpoints.every((checkpoint) => typeof checkpoint.distanceMetersFromStart === "number" && Number.isFinite(checkpoint.distanceMetersFromStart))) {
    return undefined;
  }
  // Compared as the finish rule reads ids (`isMarkedFinish`): trimmed, in any case.
  const taken = new Set(checkpoints.map((checkpoint) => checkpoint.id.trim().toLowerCase()));
  for (const id of ROUTE_END_FINISH_ROW_IDS) {
    if (!taken.has(id)) return id;
  }
  let n = 2;
  while (taken.has(`route-finish-${n}`)) n += 1;
  return `route-finish-${n}`;
}

function checkpointSlowdownThresholdRatio(checkpoint: RaceCourseCheckpoint): number {
  return checkpoint.slowdownThresholdRatio ?? 0.5;
}

function pingDistanceMeters(_origin: RaceCourseCheckpoint, a: ProjectionPing, b: ProjectionPing): number {
  return geodesicDistanceMeters(
    { latitude: a.latitude, longitude: a.longitude },
    { latitude: b.latitude, longitude: b.longitude }
  );
}

function pingToCheckpointDistanceMeters(
  _origin: RaceCourseCheckpoint,
  ping: ProjectionPing,
  checkpoint: RaceCourseCheckpoint
): number {
  return geodesicDistanceMeters(
    { latitude: ping.latitude, longitude: ping.longitude },
    { latitude: checkpoint.latitude, longitude: checkpoint.longitude }
  );
}

function isPingInsideRadius(
  origin: RaceCourseCheckpoint,
  ping: ProjectionPing,
  checkpoint: RaceCourseCheckpoint
): boolean {
  return pingToCheckpointDistanceMeters(origin, ping, checkpoint) <= checkpointRadiusMeters(checkpoint);
}

/**
 * Closest point on the checkpoint geodesic polyline and distance along the path to that point.
 */
export function polylineCourseLengthAndProgress(
  checkpoints: RaceCourseCheckpoint[],
  pingLat: number,
  pingLon: number
): { courseLengthMeters: number; progressMeters: number } {
  const projected = geodesicProjectPointToPolyline(checkpointsAsMetricPoints(checkpoints), {
    latitude: pingLat,
    longitude: pingLon
  });
  return {
    courseLengthMeters: projected.courseLengthMeters,
    progressMeters: projected.progressMeters
  };
}

export type ProjectionPing = {
  pingId: string;
  latitude: number;
  longitude: number;
  recordedAt: string;
};

/**
 * Recency-weighted actual vs planned time over the course covered so far (tuned live projection).
 * Both sums decay by half every LIVE_RATIO_HALF_LIFE_METERS of new progress, so ratio = num / den
 * leans on the recent stretch without forgetting the rest. Time spent stopped at a checkpoint with a
 * crew-planned stop is left out (the ETA adds planned stops separately); other stops stay in.
 */
export type LiveRatioAccumulator = {
  actualSeconds: number;
  plannedSeconds: number;
  /** Furthest progress folded in (monotone, so GPS jitter backwards never subtracts plan time). */
  progressMeters: number;
  /** Ping time the sums are folded up to. */
  asOfMs: number;
};

export type ProjectionPreviousState = {
  lastProgressMeters: number;
  splitCrossedAt: Record<string, string>;
  visitStates: Record<string, VisitAccumulator[]>;
  visitMeta: Record<string, ProjectionPreviousCheckpointVisit[]>;
  rollingMovingSpeedMps: number;
  liveRatio?: LiveRatioAccumulator;
};

function plannedStopSecondsSoFar(
  checkpoints: RaceCourseCheckpoint[],
  visitStates: Record<string, VisitAccumulator[]>
): number {
  let total = 0;
  for (const cp of checkpoints) {
    if (checkpointPlannedStopSeconds(cp) <= 0) {
      continue;
    }
    for (const visit of visitStates[cp.id] ?? []) {
      total += visit.accumulatedStopSeconds;
    }
  }
  return total;
}

/** Fold the time and course since the last fold into the live ratio. Pure; returns the next sums. */
export function advanceLiveRatio(input: {
  previous: LiveRatioAccumulator | undefined;
  activatedAtMs: number;
  recordedAtMs: number;
  progressMeters: number;
  hasPreviousPing: boolean;
  /** Seconds stopped at crew-planned-stop checkpoints during this interval. */
  plannedStopSecondsInInterval: number;
  plannedElapsedAt: (distanceMeters: number) => number;
}): LiveRatioAccumulator | undefined {
  const prev = input.previous;
  const asOfMs = prev?.asOfMs ?? input.activatedAtMs;
  const fromProgress = prev?.progressMeters ?? 0;
  const advance = Math.max(0, input.progressMeters - fromProgress);
  // Skip pre-start samples, replays of the same ping, and the synthetic pre-race bootstrap (no
  // previous ping and no progress), so race time is counted exactly once.
  if (input.recordedAtMs <= asOfMs || (!input.hasPreviousPing && advance === 0)) {
    return prev;
  }
  const actual = Math.max(0, (input.recordedAtMs - asOfMs) / 1000 - input.plannedStopSecondsInInterval);
  const planned =
    advance > 0 ? Math.max(0, input.plannedElapsedAt(fromProgress + advance) - input.plannedElapsedAt(fromProgress)) : 0;
  const decay = Math.pow(0.5, advance / LIVE_RATIO_HALF_LIFE_METERS);
  return {
    actualSeconds: (prev?.actualSeconds ?? 0) * decay + actual,
    plannedSeconds: (prev?.plannedSeconds ?? 0) * decay + planned,
    progressMeters: fromProgress + advance,
    asOfMs: input.recordedAtMs
  };
}

/**
 * How far to scale the plan's remaining moving time, from the live ratio and how trustworthy the
 * plan is. `seen` = fraction of course covered; `planLogSigma` = the plan's expected log-error.
 */
export function liveRemainingScale(input: { ratio: number; seen: number; planLogSigma: number }): number {
  const seen = Math.min(1, Math.max(0, input.seen));
  const trust = LIVE_TRUST_VARIANCE / (input.planLogSigma * input.planLogSigma);
  const w = seen / (seen + trust);
  const r = 1 + w * (input.ratio - 1);
  const lnRatio = Math.min(1, Math.max(-1, Math.log(input.ratio)));
  return r * Math.exp(LIVE_BIAS_A + LIVE_BIAS_B * seen + LIVE_BIAS_C * lnRatio * (1 - w));
}

/** Runner's stop habit vs crew plans, shrunk toward 1 until a few planned stops have been passed. */
export function stopHabitRatio(passed: Array<{ actualSeconds: number; plannedSeconds: number }>): number {
  const usable = passed.filter((p) => p.plannedSeconds > 0 && Number.isFinite(p.actualSeconds));
  const sum = usable.reduce((acc, p) => acc + Math.max(0, p.actualSeconds) / p.plannedSeconds, 0);
  return (K_STOP + sum) / (K_STOP + usable.length);
}

/** Deterministic headwind assumption by course progress (placeholder until a weather provider exists). */
export function buildProjectionWeatherStub(input: {
  progressMeters: number;
  courseLengthMeters: number;
}): ProjectionWeatherStub {
  const ratio =
    input.courseLengthMeters > 0 ? input.progressMeters / input.courseLengthMeters : 0;
  const segment =
    ratio < 1 / 3 ? "early_course" : ratio < 2 / 3 ? "mid_course" : "late_course";
  const assumedHeadwindMps =
    segment === "early_course" ? 2.0 : segment === "mid_course" ? 1.2 : 0.6;
  return {
    source: "stub",
    summary: `Synthetic baseline (${segment.replace("_", " ")}); replace with a weather provider when available.`,
    assumedHeadwindMps
  };
}

function resolveCanonicalCourseLengthMeters(input: {
  course: RaceCourse;
  routeMetricPoints: CourseMetricPoint[];
  canonicalCourseLengthMeters?: number;
}): number {
  const routeLen = geodesicPolylineLength(input.routeMetricPoints);
  const derived = input.course.derivedMetrics?.canonicalDistanceMeters;
  const fromRoom =
    typeof input.canonicalCourseLengthMeters === "number" &&
    Number.isFinite(input.canonicalCourseLengthMeters) &&
    input.canonicalCourseLengthMeters > 0
      ? input.canonicalCourseLengthMeters
      : undefined;
  const canonical =
    typeof derived === "number" && Number.isFinite(derived) && derived > 0
      ? derived
      : fromRoom ?? routeLen;
  if (!Number.isFinite(canonical) || canonical <= 0) {
    throw new Error("canonical_course_length_unresolved");
  }
  return canonical;
}

export function recomputeRaceProjection(params: {
  roomId: string;
  activatedAt: string;
  course: RaceCourse;
  plannedPaceSecondsPerKm: number;
  ping: ProjectionPing;
  previousPing?: ProjectionPing | null;
  previous: ProjectionPreviousState | null;
  /** Dense route polyline (GPX / workspace); required for along-track progress. */
  routeMetricPoints: CourseMetricPoint[];
  /** Denormalized room distance when `derivedMetrics` is absent (tests / transitional payloads). */
  canonicalCourseLengthMeters?: number;
  /** `ping` is the race's first: the runner's last progress is not known, only the time since the start. */
  isFirstRacePing?: boolean;
}): { projection: RaceRoomProjectionCore; state: ProjectionPreviousState } {
  const {
    roomId,
    activatedAt,
    course,
    plannedPaceSecondsPerKm,
    ping,
    previous,
    previousPing,
    routeMetricPoints,
    canonicalCourseLengthMeters,
    isFirstRacePing
  } = params;
  const activatedAtMs = Date.parse(activatedAt);
  const recordedAtMs = Date.parse(ping.recordedAt);
  if (Number.isNaN(activatedAtMs) || Number.isNaN(recordedAtMs)) {
    throw new Error("Invalid ISO timestamps for projection");
  }
  if (!Array.isArray(routeMetricPoints) || routeMetricPoints.length < 2) {
    throw new Error("route_metric_points_required");
  }

  const courseLengthMeters = resolveCanonicalCourseLengthMeters({
    course,
    routeMetricPoints,
    canonicalCourseLengthMeters
  });
  // A loop or out-and-back passes the same ground twice. Follow the stretch the runner is on:
  // their last progress plus the ground they have likely covered since the previous ping. That
  // is never less than plan pace: the rolling speed drops towards zero at a long stop, and with
  // no forward lean a runner leaving a turnaround could be followed back down the outbound leg.
  // The race's first ping has no last progress. A runner who turned tracking on late may be past
  // the turnaround, so expect plan pace since the start. One still at the start line is starting,
  // however late the gun went: the finish is often the same ground.
  const isLateFirstPing = isFirstRacePing === true && !isPingInsideRadius(course.checkpoints[0]!, ping, course.checkpoints[0]!);
  const secondsSincePreviousPing =
    previousPing !== null && previousPing !== undefined
      ? Math.max(0, (recordedAtMs - Date.parse(previousPing.recordedAt)) / 1000)
      : isLateFirstPing
        ? Math.max(0, (recordedAtMs - activatedAtMs) / 1000)
        : 0;
  const expectedProgressMeters =
    (previous?.lastProgressMeters ?? 0) +
    (Number.isFinite(secondsSincePreviousPing) ? secondsSincePreviousPing : 0) *
      Math.max(previous?.rollingMovingSpeedMps ?? 0, 1000 / plannedPaceSecondsPerKm);
  const expectedOnCourseMeters = Math.min(courseLengthMeters, Math.max(0, expectedProgressMeters));
  const pingPoint = { latitude: ping.latitude, longitude: ping.longitude };
  let alongRoute = geodesicProjectPointToPolylineNearProgress(routeMetricPoints, pingPoint, expectedOnCourseMeters);
  // Around the start line of a course that finishes there, the first and last stretches can both be
  // tens of metres from the runner, and the nearest one may be the wrong end of the race: the
  // corral is on the finishing straight, and a finisher walks on up the first one. When the
  // nearest point is at the other end from the runner, follow the stretch they are on instead.
  const startCheckpoint = course.checkpoints[0]!;
  if (isPingInsideRadius(startCheckpoint, ping, startCheckpoint)) {
    const halfway = courseLengthMeters / 2;
    const jumpsToFinish = alongRoute.progressMeters > halfway && expectedOnCourseMeters < halfway;
    // Judged on where the runner was, not on the time since: a long hold at the start is not a race run.
    // Nor is a late runner walking in along the finishing straight, who reads as nearly done minutes
    // into the race: nobody is past halfway sooner than twice plan pace would get them there.
    const secondsSinceStart = (recordedAtMs - activatedAtMs) / 1000;
    const canBePastHalfway = secondsSinceStart * 2 * (1000 / plannedPaceSecondsPerKm) >= halfway;
    const fallsBackToStart =
      canBePastHalfway && alongRoute.progressMeters < halfway && (previous?.lastProgressMeters ?? 0) > halfway;
    if (jumpsToFinish || fallsBackToStart) {
      alongRoute = geodesicProjectPointToPolylineNearProgress(
        routeMetricPoints,
        pingPoint,
        expectedOnCourseMeters,
        checkpointRadiusMeters(startCheckpoint)
      );
    }
  }
  const progressMeters = Math.min(
    courseLengthMeters,
    Math.max(0, Math.min(alongRoute.progressMeters, alongRoute.courseLengthMeters))
  );

  const cumAt = cumulativeDistanceAtCheckpoints(course.checkpoints);
  const splitCrossedAt: Record<string, string> = { ...previous?.splitCrossedAt };
  const visitStates: Record<string, VisitAccumulator[]> = Object.fromEntries(
    Object.entries(previous?.visitStates ?? {}).map(([checkpointId, visits]) => [
      checkpointId,
      visits.map((visit) => ({ ...visit }))
    ])
  );
  const visitMeta: Record<string, ProjectionPreviousCheckpointVisit[]> = Object.fromEntries(
    Object.entries(previous?.visitMeta ?? {}).map(([checkpointId, visits]) => [
      checkpointId,
      visits.map((visit) => ({ ...visit }))
    ])
  );

  if (previous === null) {
    splitCrossedAt[course.checkpoints[0].id] = activatedAt;
  }

  const prevProgress = previous?.lastProgressMeters ?? -1;
  for (let k = 1; k < course.checkpoints.length; k++) {
    const at = cumAt[k];
    const crossed = progressMeters + EPS_M >= at && prevProgress < at - EPS_M;
    if (crossed && !splitCrossedAt[course.checkpoints[k].id]) {
      splitCrossedAt[course.checkpoints[k].id] = ping.recordedAt;
    }
  }

  const origin = course.checkpoints[0]!;
  const currentIsInsideAny = course.checkpoints.some((cp) => isPingInsideRadius(origin, ping, cp));
  let rollingMovingSpeedMps = previous?.rollingMovingSpeedMps ?? 1000 / plannedPaceSecondsPerKm;
  const intervalSeconds =
    previousPing !== null && previousPing !== undefined
      ? (recordedAtMs - Date.parse(previousPing.recordedAt)) / 1000
      : 0;
  const intervalDistanceMeters =
    previousPing !== null && previousPing !== undefined
      ? pingDistanceMeters(origin, previousPing, ping)
      : 0;
  const pingSpeedMps = intervalDistanceMeters / Math.max(intervalSeconds, 0.001);
  if (
    previousPing !== null &&
    previousPing !== undefined &&
    intervalSeconds > 0 &&
    Number.isFinite(pingSpeedMps) &&
    !currentIsInsideAny
  ) {
    rollingMovingSpeedMps = 0.3 * pingSpeedMps + 0.7 * rollingMovingSpeedMps;
  }

  if (previousPing !== null && previousPing !== undefined && intervalSeconds > 0) {
    for (const [checkpointIndex, cp] of course.checkpoints.entries()) {
      const checkpointId = cp.id;
      const visits = visitStates[checkpointId] ?? [];
      const metadata = visitMeta[checkpointId] ?? [];
      const checkpointDistanceMeters = cumAt[checkpointIndex] ?? 0;
      // Repeated ground puts two checkpoints at one spot (an out-and-back aid station passed both
      // ways, a finish line at the start). The runner is inside both radii on each pass, so a
      // checkpoint's first visit opens only while their progress along the course is within reach
      // of it: not miles before it (the way-back twin), and not miles after it (the start line
      // when the runner crosses the finish).
      const reachMeters = 2 * checkpointRadiusMeters(cp);
      const isWithinReach = (meters: number) => Math.abs(meters - checkpointDistanceMeters) <= reachMeters;
      const reachedNow = isWithinReach(progressMeters);
      const reachedBefore = isWithinReach(prevProgress);
      const prevInRadius = isPingInsideRadius(origin, previousPing, cp);
      const currInRadius = isPingInsideRadius(origin, ping, cp);
      let currentVisit = visits.length > 0 ? visits[visits.length - 1] : undefined;

      if (!currentVisit && currInRadius && reachedNow && !(prevInRadius && reachedBefore)) {
        currentVisit = {
          arrivalRecordedAt: ping.recordedAt,
          departureRecordedAt: null,
          firstSlowedAt: null,
          accumulatedStopSeconds: 0
        };
        visits.push(currentVisit);
        metadata.push({
          visitIndex: Math.max(nextVisitIndex(metadata), visits.length),
          resolvedSource: "auto"
        });
      } else if (!prevInRadius && currInRadius) {
        let shouldPushVisit = false;
        if (currentVisit?.departureRecordedAt) {
          const isBackwardReturn = progressMeters <= checkpointDistanceMeters + EPS_M;
          shouldPushVisit = isBackwardReturn;
        }
        if (shouldPushVisit) {
          currentVisit = {
            arrivalRecordedAt: ping.recordedAt,
            departureRecordedAt: null,
            firstSlowedAt: null,
            accumulatedStopSeconds: 0
          };
          visits.push(currentVisit);
          metadata.push({
            visitIndex: Math.max(nextVisitIndex(metadata), visits.length),
            resolvedSource: "auto"
          });
        }
      } else if (prevInRadius && !currInRadius && currentVisit && !currentVisit.departureRecordedAt) {
        currentVisit.departureRecordedAt = ping.recordedAt;
      } else if (prevInRadius && currInRadius && currentVisit && !currentVisit.departureRecordedAt) {
        const threshold = rollingMovingSpeedMps * checkpointSlowdownThresholdRatio(cp);
        if (pingSpeedMps < threshold) {
          currentVisit.accumulatedStopSeconds += intervalSeconds;
          if (!currentVisit.firstSlowedAt) {
            currentVisit.firstSlowedAt = previousPing.recordedAt;
          }
        }
      }

      if (visits.length > 0) {
        visitStates[checkpointId] = visits;
      }
      if (metadata.length > 0) {
        visitMeta[checkpointId] = metadata;
      }
    }
  }

  const checkpointSplits: RaceCheckpointSplitRow[] = course.checkpoints.map((cp, k) => {
    const at = cumAt[k];
    const crossedAt = splitCrossedAt[cp.id] ?? null;
    const plannedElapsedSecondsAtCross = plannedElapsedSecondsForDistance({
      distanceMetersFromStart: at,
      plannedPaceSecondsPerKm,
      baselineTrack: course.baselineTrack,
      courseLengthMeters
    });
    let actualElapsedSecondsAtCross: number | null = null;
    let deltaSecondsAtCross: number | null = null;
    if (crossedAt) {
      const crossMs = Date.parse(crossedAt);
      if (!Number.isNaN(crossMs)) {
        actualElapsedSecondsAtCross = (crossMs - activatedAtMs) / 1000;
        deltaSecondsAtCross = actualElapsedSecondsAtCross - plannedElapsedSecondsAtCross;
      }
    }
    const visits = (visitStates[cp.id] ?? []).map((visit, index): CheckpointVisit => {
      const metadata = visitMeta[cp.id]?.[index];
      const autoDetected: CheckpointVisitAutoData = {
        arrivalRecordedAt: visit.arrivalRecordedAt,
        departureRecordedAt: visit.departureRecordedAt,
        firstSlowedAt: visit.firstSlowedAt,
        actualStopSeconds: visit.accumulatedStopSeconds > 0 ? visit.accumulatedStopSeconds : null
      };
      const resolvedSource = metadata?.resolvedSource ?? "auto";
      const activeActualStopSeconds =
        resolvedSource === "manual_crew"
          ? (metadata?.manualEntry?.actualStopSeconds ?? null)
          : autoDetected.actualStopSeconds;
      return {
        visitIndex: metadata?.visitIndex ?? index + 1,
        resolvedSource,
        autoDetected,
        ...(metadata?.manualEntry ? { manualEntry: metadata.manualEntry } : {}),
        activeActualStopSeconds,
        ...(metadata?.note ? { note: metadata.note } : {})
      };
    });
    const totalActualStopSeconds = visits.reduce<number | null>((acc, visit) => {
      if (visit.activeActualStopSeconds === null) {
        return acc;
      }
      return (acc ?? 0) + visit.activeActualStopSeconds;
    }, null);
    const plannedStopSeconds = checkpointPlannedStopSeconds(cp);
    const deltaStopSeconds =
      totalActualStopSeconds === null ? null : totalActualStopSeconds - plannedStopSeconds;

    return {
      checkpointId: cp.id,
      distanceMetersFromStart: at,
      crossedAtRecordedAt: crossedAt,
      plannedElapsedSecondsAtCross,
      actualElapsedSecondsAtCross,
      deltaSecondsAtCross,
      plannedStopSeconds,
      visits,
      totalActualStopSeconds,
      deltaStopSeconds
    };
  });

  const finishReferenceElapsedSeconds = plannedElapsedSecondsForDistance({
    distanceMetersFromStart: courseLengthMeters,
    plannedPaceSecondsPerKm,
    baselineTrack: course.baselineTrack,
    courseLengthMeters
  });

  const remainingPlannedStopSecondsAhead = checkpointSplits.reduce((sum, row) => {
    const reached = row.visits.length > 0;
    return sum + (reached ? 0 : row.plannedStopSeconds);
  }, 0);

  // The finish ETA is the arrival at the finish line, as the schedule's finish row reads it: the
  // planned stops on the way there, never the finish checkpoint's own. Checkpoints that stop
  // short of the route's end have no finish among them, so every one of their stops counts.
  // A stop is behind the runner once they reached it (a visit) or are past its radius along the
  // course: pings minutes apart can skip over an aid station without one landing inside it.
  const finishIndex = finishCheckpointIndex(course.checkpoints, courseLengthMeters);
  const plannedStopSecondsBeforeFinish = checkpointSplits.reduce((sum, row, index) => {
    const passed = progressMeters > row.distanceMetersFromStart + checkpointRadiusMeters(course.checkpoints[index]!);
    const reached = row.visits.length > 0 || passed;
    return sum + (reached || index === finishIndex ? 0 : row.plannedStopSeconds);
  }, 0);

  const currentCheckpointRemainingStop = checkpointSplits.reduce((remaining, row, index) => {
    if (index === finishIndex) {
      // Stopped at the finish is finished: its planned stop is after the finish line.
      return remaining;
    }
    const lastVisit = row.visits[row.visits.length - 1];
    if (!lastVisit || !lastVisit.autoDetected) {
      return remaining;
    }
    const inProgress = lastVisit.autoDetected.firstSlowedAt !== null && lastVisit.autoDetected.departureRecordedAt === null;
    if (!inProgress) {
      return remaining;
    }
    return Math.max(remaining, Math.max(0, row.plannedStopSeconds - (lastVisit.autoDetected.actualStopSeconds ?? 0)));
  }, 0);

  const tuned = isProjectionTunedConstantsEnabled();
  const plannedElapsedAt = (distanceMeters: number) =>
    plannedElapsedSecondsForDistance({
      distanceMetersFromStart: distanceMeters,
      plannedPaceSecondsPerKm,
      baselineTrack: course.baselineTrack,
      courseLengthMeters
    });
  const liveRatio = tuned
    ? advanceLiveRatio({
        previous: previous?.liveRatio,
        activatedAtMs,
        recordedAtMs,
        progressMeters,
        hasPreviousPing: previousPing !== null && previousPing !== undefined,
        plannedStopSecondsInInterval: Math.max(
          0,
          plannedStopSecondsSoFar(course.checkpoints, visitStates) -
            plannedStopSecondsSoFar(course.checkpoints, previous?.visitStates ?? {})
        ),
        plannedElapsedAt
      })
    : previous?.liveRatio;

  const etaFinishMs = hasUsableBaselineTrack(course.baselineTrack, courseLengthMeters)
    ? (() => {
        const anchor =
          [...checkpointSplits]
            .reverse()
            .find((row) => row.actualElapsedSecondsAtCross !== null) ?? checkpointSplits[0]!;
        const anchorActualElapsedSeconds = anchor.actualElapsedSecondsAtCross ?? 0;
        const anchoredFinishElapsedSeconds =
          anchorActualElapsedSeconds +
          Math.max(0, finishReferenceElapsedSeconds - anchor.plannedElapsedSecondsAtCross);
        return Math.max(
          recordedAtMs,
          activatedAtMs +
            (anchoredFinishElapsedSeconds + plannedStopSecondsBeforeFinish + currentCheckpointRemainingStop) *
              1000
        );
      })()
    : (() => {
        const remainingM = Math.max(0, courseLengthMeters - progressMeters);
        const remainingSec = (remainingM / 1000) * plannedPaceSecondsPerKm;
        // The rest of the course runs from now, or from the start when the projection is taken
        // before it (the pre-race bootstrap): the pre-race finish is the start plus the plan.
        const remainingFromMs = Math.max(recordedAtMs, activatedAtMs);
        return (
          remainingFromMs +
          (remainingSec + plannedStopSecondsBeforeFinish + currentCheckpointRemainingStop) * 1000
        );
      })();
  let etaFinishPlanIso = new Date(etaFinishMs).toISOString();
  let remainingCheckpointEtas: RemainingCheckpointEta[] | undefined;
  let etaFinishWindow: { earliestIso: string; latestIso: string } | undefined;

  if (tuned) {
    // ETA_j = elapsedNow + r_rem·(plan_j − plan_now) + stopRatio·(planned stops before j).
    const ratio =
      liveRatio && liveRatio.plannedSeconds >= LIVE_RATIO_MIN_PLAN_SECONDS
        ? liveRatio.actualSeconds / liveRatio.plannedSeconds
        : 1;
    const covered = liveRatio?.progressMeters ?? progressMeters;
    const planLogSigma = hasUsableBaselineTrack(course.baselineTrack, courseLengthMeters)
      ? (course.baselineTrack.planLogSigma ?? PLAN_LOG_SIGMA_DEFAULT)
      : PLAN_LOG_SIGMA.coldStart;
    const scale = liveRemainingScale({ ratio, seen: covered / courseLengthMeters, planLogSigma });
    const stopRatio = stopHabitRatio(
      checkpointSplits
        .filter((row) => row.plannedStopSeconds > 0 && row.totalActualStopSeconds !== null)
        .filter((row) => row.visits.some((v) => v.autoDetected?.departureRecordedAt || v.manualEntry))
        .map((row) => ({ actualSeconds: row.totalActualStopSeconds!, plannedSeconds: row.plannedStopSeconds }))
    );
    const elapsedNow = Math.max(0, (recordedAtMs - activatedAtMs) / 1000);
    const planNow = plannedElapsedAt(covered);
    const ahead = checkpointSplits
      .filter((row) => row.visits.length === 0 && row.distanceMetersFromStart > covered + 0.5)
      .sort((a, b) => a.distanceMetersFromStart - b.distanceMetersFromStart);
    const seen = covered / courseLengthMeters;
    // Course history (PR 4) is not linked yet, so every course uses the no-history bands.
    const windowInput = { elapsedNow, seen, planLogSigma, hasHistory: false };
    const nextPlan = ahead[0]?.plannedElapsedSecondsAtCross ?? finishReferenceElapsedSeconds;
    const towardFinish = (plan: number) =>
      finishReferenceElapsedSeconds > nextPlan ? (plan - nextPlan) / (finishReferenceElapsedSeconds - nextPlan) : 0;
    let stopsBefore = 0;
    remainingCheckpointEtas = ahead.map((row) => {
      const liveProjectedElapsedSeconds = Math.round(
        elapsedNow +
          scale * Math.max(0, row.plannedElapsedSecondsAtCross - planNow) +
          stopRatio * stopsBefore +
          currentCheckpointRemainingStop
      );
      stopsBefore += row.plannedStopSeconds;
      const frozenPlanElapsedSeconds = Math.round(row.plannedElapsedSecondsAtCross);
      const window = arrivalWindow({
        ...windowInput,
        etaElapsed: liveProjectedElapsedSeconds,
        towardFinish: towardFinish(row.plannedElapsedSecondsAtCross)
      });
      return {
        checkpointId: row.checkpointId,
        liveProjectedElapsedSeconds,
        frozenPlanElapsedSeconds,
        deltaSecondsVsFrozenPlan: liveProjectedElapsedSeconds - frozenPlanElapsedSeconds,
        ...(window ? { window } : {})
      };
    });
    const finishElapsed =
      elapsedNow +
      scale * Math.max(0, finishReferenceElapsedSeconds - planNow) +
      stopRatio * plannedStopSecondsBeforeFinish +
      currentCheckpointRemainingStop;
    etaFinishPlanIso = new Date(Math.max(recordedAtMs, activatedAtMs + finishElapsed * 1000)).toISOString();
    const finishWindow = arrivalWindow({ ...windowInput, etaElapsed: finishElapsed, towardFinish: 1 });
    if (finishWindow) {
      etaFinishWindow = {
        earliestIso: new Date(activatedAtMs + finishWindow.earliestElapsedSeconds * 1000).toISOString(),
        latestIso: new Date(activatedAtMs + finishWindow.latestElapsedSeconds * 1000).toISOString()
      };
    }
  }

  const completedRows = checkpointSplits.filter((row) =>
    row.visits.some((visit) => {
      if (visit.resolvedSource === "manual_crew") {
        return visit.manualEntry !== undefined;
      }
      return visit.autoDetected?.departureRecordedAt !== null && visit.autoDetected?.departureRecordedAt !== undefined;
    })
  );
  const totalPlannedStopSeconds = checkpointSplits.reduce((sum, row) => sum + row.plannedStopSeconds, 0);
  const totalActualStopSeconds = completedRows.reduce((sum, row) => {
    return (
      sum +
      row.visits.reduce((visitSum, visit) => visitSum + (visit.activeActualStopSeconds ?? 0), 0)
    );
  }, 0);
  const completedPlannedStopSeconds = completedRows.reduce((sum, row) => sum + row.plannedStopSeconds, 0);
  const raceElapsedSeconds = Math.max(0, (recordedAtMs - activatedAtMs) / 1000);
  const stoppageSummary: CheckpointStoppageSummary = {
    totalPlannedStopSeconds,
    totalActualStopSeconds,
    totalDeltaStopSeconds:
      completedRows.length > 0 ? totalActualStopSeconds - completedPlannedStopSeconds : null,
    stoppageTimePercent:
      completedRows.length > 0 && raceElapsedSeconds > 0
        ? (totalActualStopSeconds / raceElapsedSeconds) * 100
        : null,
    remainingPlannedStopSeconds: remainingPlannedStopSecondsAhead
  };

  // The finish by the one finish rule: the finish checkpoint's crossing, or, on a course whose
  // checkpoints stop short of the route's end (no finish waypoint), the runner at the route's end.
  // The last checkpoint of such a course is an aid station, so clients never read it as the finish.
  const finishRow = finishIndex >= 0 ? checkpointSplits[finishIndex] : undefined;
  const finishCrossed = finishRow
    ? finishRow.crossedAtRecordedAt !== null
    : course.checkpoints.length >= 2 && isAtCourseEnd(progressMeters, courseLengthMeters);

  const projection: RaceRoomProjectionCore = {
    roomId,
    asOfPingId: ping.pingId,
    asOfRecordedAt: ping.recordedAt,
    progressMeters,
    courseLengthMeters,
    plannedPaceSecondsPerKm,
    etaFinishPlanIso,
    checkpointSplits,
    stoppageSummary,
    weatherStub: buildProjectionWeatherStub({ progressMeters, courseLengthMeters }),
    ...(remainingCheckpointEtas ? { remainingCheckpointEtas } : {}),
    ...(etaFinishWindow ? { etaFinishWindow } : {}),
    ...(finishRow ? { finishCheckpointId: finishRow.checkpointId } : {}),
    finishCrossed
  };

  return {
    projection,
    state: {
      lastProgressMeters: progressMeters,
      splitCrossedAt,
      visitStates,
      visitMeta,
      rollingMovingSpeedMps,
      ...(liveRatio ? { liveRatio } : {})
    }
  };
}
