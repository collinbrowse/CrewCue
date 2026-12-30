import type {
  RaceCourseBaselinePoint,
  RaceCourseBaselineTrack,
  RaceCourseCheckpoint,
  RaceCourseDerivedMetrics
} from "@crewcue/contracts";
import distance from "@turf/distance";
import length from "@turf/length";
import nearestPointOnLine from "@turf/nearest-point-on-line";
import { lineString, point } from "@turf/helpers";

export const COURSE_METRICS_VERSION = 1;

const METERS_PER_KILOMETER = 1000;
const DEFAULT_MAX_BASELINE_POINTS = 220;
const MIN_REFERENCE_STEP_SECONDS = 0.1;
/** Keeps checkpoint arc lengths strictly increasing for downstream projection (matches `EPS_M` in race projection). */
const CHECKPOINT_FORWARD_EPS_M = 0.05;
/** When first and last course checkpoints are this close (m), treat the course as a loop for finish anchoring. */
const LOOP_START_FINISH_MAX_SEPARATION_M = 150;
/**
 * Seconds added per meter of climb in the fallback plan baseline, equal to one hour per 1000 m of gain.
 *
 * This is the common trail-running rule of thumb. For comparison, Naismith's rule is 6 s/m and describes
 * hiking, so anything at or above that overstates climb time for a running plan. The previous default of
 * 8 s/m added 46 minutes to a nearly flat 50 km (348 m gain) and roughly 6.7 hours to a 3000 m 100k, and
 * was the dominant error in every schedule produced before a micro-model estimate could be attached.
 *
 * Note that the gain this multiplies is summed per vertex with no noise threshold, so on dense tracks it
 * runs slightly high. Rejecting that noise needs hysteresis over monotonic runs rather than a per-vertex
 * cutoff, and is deliberately left for a change that can measure its effect. See issue #478.
 */
const DEFAULT_GAIN_PENALTY_SECONDS_PER_METER = 3.6;

export type CourseMetricPoint = {
  latitude: number;
  longitude: number;
  elevationMeters?: number | null;
};

export type SmoothedElevationSample = {
  distanceMetersFromStart: number;
  elevationMeters: number;
};

export type ProjectedCoursePoint = {
  progressMeters: number;
  courseLengthMeters: number;
  distanceMetersFromRoute: number;
};

type BuildBaselineOptions = {
  maxPoints?: number;
  gainPenaltySecondsPerMeter?: number;
  descentCreditSecondsPerMeter?: number;
  maxDescentCreditRatio?: number;
};

function toLngLat(point: Pick<CourseMetricPoint, "latitude" | "longitude">): [number, number] {
  return [point.longitude, point.latitude];
}

function validPolyline(points: CourseMetricPoint[]): CourseMetricPoint[] {
  return points.filter(
    (p) =>
      Number.isFinite(p.latitude) &&
      Number.isFinite(p.longitude) &&
      p.latitude >= -90 &&
      p.latitude <= 90 &&
      p.longitude >= -180 &&
      p.longitude <= 180
  );
}

function downsampleBaselinePoints(points: RaceCourseBaselinePoint[], maxPoints: number): RaceCourseBaselinePoint[] {
  if (points.length <= maxPoints) {
    return points;
  }
  const sampled: RaceCourseBaselinePoint[] = [points[0]!];
  const interiorTarget = Math.max(0, maxPoints - 2);
  for (let i = 1; i <= interiorTarget; i += 1) {
    const index = Math.round((i * (points.length - 1)) / (interiorTarget + 1));
    sampled.push(points[index]!);
  }
  sampled.push(points[points.length - 1]!);
  return sampled;
}

export function geodesicDistanceMeters(
  a: Pick<CourseMetricPoint, "latitude" | "longitude">,
  b: Pick<CourseMetricPoint, "latitude" | "longitude">
): number {
  return distance(toLngLat(a), toLngLat(b), { units: "kilometers" }) * METERS_PER_KILOMETER;
}

export function geodesicPolylineLength(points: CourseMetricPoint[]): number {
  const canonical = validPolyline(points);
  if (canonical.length < 2) {
    return 0;
  }
  return length(lineString(canonical.map(toLngLat)), { units: "kilometers" }) * METERS_PER_KILOMETER;
}

export function geodesicCumulativeAtVertices(points: CourseMetricPoint[]): number[] {
  const canonical = validPolyline(points);
  if (canonical.length === 0) {
    return [];
  }
  const cumulative = [0];
  for (let index = 1; index < canonical.length; index += 1) {
    cumulative.push(cumulative[index - 1]! + geodesicDistanceMeters(canonical[index - 1]!, canonical[index]!));
  }
  return cumulative;
}

export function geodesicProjectPointToPolyline(
  points: CourseMetricPoint[],
  target: Pick<CourseMetricPoint, "latitude" | "longitude">
): ProjectedCoursePoint {
  const canonical = validPolyline(points);
  const courseLengthMeters = geodesicPolylineLength(canonical);
  if (canonical.length < 2) {
    return { progressMeters: 0, courseLengthMeters, distanceMetersFromRoute: 0 };
  }

  const projected = nearestPointOnLine(lineString(canonical.map(toLngLat)), point(toLngLat(target)), {
    units: "kilometers"
  }) as unknown as { properties?: { location?: number; dist?: number } };
  const progressMeters = Math.min(
    courseLengthMeters,
    Math.max(0, (projected.properties?.location ?? 0) * METERS_PER_KILOMETER)
  );
  const distanceMetersFromRoute = Math.max(0, (projected.properties?.dist ?? 0) * METERS_PER_KILOMETER);
  return { progressMeters, courseLengthMeters, distanceMetersFromRoute };
}

/**
 * Two stretches of the route count as the same ground when the fix is at most this much farther
 * from one than from the other. That holds for a trail run out and back, or a loop's shared
 * start and finish, where the two lines are a few metres apart. It does not hold for switchback
 * legs or parallel trails 25 m or more apart, which keep the plain nearest point.
 */
const SAME_GROUND_TOLERANCE_METERS = 12;
/** Along the route, points this close to each other are one stretch, not two. */
const SAME_STRETCH_METERS = 100;

/**
 * Like {@link geodesicProjectPointToPolyline}, for a route that passes the same ground more than
 * once (a loop that finishes at its start, an out-and-back, a lollipop). Where the fix is on
 * ground the route covers more than once, take the stretch whose arc length is closest to
 * `expectedProgressMeters`, the runner's last progress plus what they have likely covered since.
 * Any other fix gets the plain nearest point, whatever was expected. `sameGroundMeters` widens
 * what counts as the same ground, for a caller that knows the plain nearest point is wrong.
 */
export function geodesicProjectPointToPolylineNearProgress(
  points: CourseMetricPoint[],
  target: Pick<CourseMetricPoint, "latitude" | "longitude">,
  expectedProgressMeters: number,
  sameGroundMeters: number = SAME_GROUND_TOLERANCE_METERS
): ProjectedCoursePoint {
  const nearest = geodesicProjectPointToPolyline(points, target);
  const canonical = validPolyline(points);
  if (canonical.length < 3 || !Number.isFinite(expectedProgressMeters)) {
    return nearest;
  }

  // Flat metres around the fix: exact enough near it, and far stretches only need to rank as far.
  const metersPerDegreeLatitude = 111_320;
  const metersPerDegreeLongitude = metersPerDegreeLatitude * Math.cos((target.latitude * Math.PI) / 180);
  const xs = canonical.map((p) => (p.longitude - target.longitude) * metersPerDegreeLongitude);
  const ys = canonical.map((p) => (p.latitude - target.latitude) * metersPerDegreeLatitude);
  const cumulative = geodesicCumulativeAtVertices(canonical);

  // Closest point to the fix on each segment.
  const closest: Array<{ segment: number; ratio: number; progressMeters: number; distanceMeters: number }> = [];
  for (let i = 0; i < canonical.length - 1; i += 1) {
    const segmentMeters = cumulative[i + 1]! - cumulative[i]!;
    const dx = xs[i + 1]! - xs[i]!;
    const dy = ys[i + 1]! - ys[i]!;
    const squared = dx * dx + dy * dy;
    if (segmentMeters < 1e-6 || squared <= 0) {
      continue;
    }
    const ratio = Math.max(0, Math.min(1, -(xs[i]! * dx + ys[i]! * dy) / squared));
    closest.push({
      segment: i,
      ratio,
      progressMeters: cumulative[i]! + ratio * segmentMeters,
      distanceMeters: Math.hypot(xs[i]! + ratio * dx, ys[i]! + ratio * dy)
    });
  }
  if (closest.length === 0) {
    return nearest;
  }

  // A stretch of the route that passes the fix shows up as a dip in distance along the line.
  let nearestMeters = Number.POSITIVE_INFINITY;
  for (const c of closest) {
    nearestMeters = Math.min(nearestMeters, c.distanceMeters);
  }
  const passes = closest.filter((c, index) => {
    const before = closest[index - 1]?.distanceMeters ?? Number.POSITIVE_INFINITY;
    const after = closest[index + 1]?.distanceMeters ?? Number.POSITIVE_INFINITY;
    return (
      c.distanceMeters <= before &&
      c.distanceMeters <= after &&
      c.distanceMeters <= nearestMeters + sameGroundMeters
    );
  });
  const offExpected = (c: { progressMeters: number }) => Math.abs(c.progressMeters - expectedProgressMeters);
  const expectedPass = passes.reduce((best, c) => (offExpected(c) < offExpected(best) ? c : best), passes[0]!);

  // Same stretch as the plain nearest point: keep that answer.
  if (Math.abs(expectedPass.progressMeters - nearest.progressMeters) <= SAME_STRETCH_METERS) {
    return nearest;
  }
  // Another stretch: the nearest point on it.
  const chosen = closest
    .filter((c) => Math.abs(c.progressMeters - expectedPass.progressMeters) <= SAME_STRETCH_METERS)
    .reduce((best, c) => (c.distanceMeters < best.distanceMeters ? c : best), expectedPass);
  const from = canonical[chosen.segment]!;
  const to = canonical[chosen.segment + 1]!;
  const onRoute = {
    latitude: from.latitude + chosen.ratio * (to.latitude - from.latitude),
    longitude: from.longitude + chosen.ratio * (to.longitude - from.longitude)
  };
  return {
    progressMeters: Math.min(nearest.courseLengthMeters, Math.max(0, chosen.progressMeters)),
    courseLengthMeters: nearest.courseLengthMeters,
    distanceMetersFromRoute: geodesicDistanceMeters(onRoute, target)
  };
}

function projectionRatioOnSegment(
  start: Pick<CourseMetricPoint, "latitude" | "longitude">,
  end: Pick<CourseMetricPoint, "latitude" | "longitude">,
  point: Pick<CourseMetricPoint, "latitude" | "longitude">
): number {
  const ax = start.longitude;
  const ay = start.latitude;
  const bx = end.longitude;
  const by = end.latitude;
  const px = point.longitude;
  const py = point.latitude;
  const abx = bx - ax;
  const aby = by - ay;
  const apx = px - ax;
  const apy = py - ay;
  const denom = abx * abx + aby * aby;
  if (denom <= 0) {
    return 0;
  }
  const t = (apx * abx + apy * aby) / denom;
  return Math.max(0, Math.min(1, t));
}

/**
 * Closest point on the polyline at arc length ≥ `minProgressMeters` (forward-only),
 * so repeated visits to the same coordinates resolve to distinct race-mile positions.
 */
function geodesicProjectPointToPolylineWithMinProgress(
  canonical: CourseMetricPoint[],
  cumulative: number[],
  courseLengthMeters: number,
  target: Pick<CourseMetricPoint, "latitude" | "longitude">,
  minProgressMeters: number
): number {
  let bestDist = Number.POSITIVE_INFINITY;
  let bestProgress = Math.min(courseLengthMeters, Math.max(0, minProgressMeters));

  for (let i = 0; i < canonical.length - 1; i += 1) {
    const prev = canonical[i]!;
    const curr = canonical[i + 1]!;
    const cumA = cumulative[i] ?? 0;
    const segLen = geodesicDistanceMeters(prev, curr);
    if (segLen < 1e-6) {
      continue;
    }

    const tRaw = projectionRatioOnSegment(prev, curr, target);
    const tMinRaw = (minProgressMeters - cumA) / segLen;
    if (tMinRaw > 1 + 1e-9) {
      continue;
    }
    const tMin = Math.max(0, tMinRaw);
    const tStar = Math.max(tMin, Math.min(1, tRaw));
    const lat = prev.latitude + tStar * (curr.latitude - prev.latitude);
    const lon = prev.longitude + tStar * (curr.longitude - prev.longitude);
    const progress = Math.min(courseLengthMeters, cumA + tStar * segLen);
    const dist = geodesicDistanceMeters({ latitude: lat, longitude: lon }, target);

    if (dist < bestDist - 1e-6 || (Math.abs(dist - bestDist) <= 1e-6 && progress < bestProgress)) {
      bestDist = dist;
      bestProgress = progress;
    }
  }

  if (!Number.isFinite(bestDist) || bestDist === Number.POSITIVE_INFINITY) {
    const global = geodesicProjectPointToPolyline(canonical, target);
    const gProg = Math.min(courseLengthMeters, Math.max(0, global.progressMeters));
    if (gProg + CHECKPOINT_FORWARD_EPS_M >= minProgressMeters) {
      return gProg;
    }
    return Math.min(courseLengthMeters, Math.max(minProgressMeters, gProg));
  }

  return Math.min(courseLengthMeters, Math.max(minProgressMeters, bestProgress));
}

export function smoothElevations(
  points: CourseMetricPoint[],
  options: { windowSize?: number } = {}
): SmoothedElevationSample[] {
  const canonical = validPolyline(points);
  const raw = canonical.map((p) =>
    typeof p.elevationMeters === "number" && Number.isFinite(p.elevationMeters) ? p.elevationMeters : null
  );
  if (canonical.length < 2 || raw.filter((v): v is number => v !== null).length < 2) {
    return [];
  }

  const windowSize = Math.max(1, Math.floor(options.windowSize ?? 5));
  const radius = Math.floor(windowSize / 2);
  const cumulative = geodesicCumulativeAtVertices(canonical);

  return canonical.map((_, index) => {
    const values: number[] = [];
    for (let cursor = Math.max(0, index - radius); cursor <= Math.min(raw.length - 1, index + radius); cursor += 1) {
      const value = raw[cursor];
      if (value !== null) {
        values.push(value);
      }
    }
    const fallback =
      raw[index] ??
      raw.slice(0, index).reverse().find((value): value is number => value !== null) ??
      raw.slice(index + 1).find((value): value is number => value !== null) ??
      0;
    const elevationMeters = values.length > 0 ? values.reduce((sum, value) => sum + value, 0) / values.length : fallback;
    return { distanceMetersFromStart: cumulative[index] ?? 0, elevationMeters };
  });
}

export function gainLossFromSmoothed(
  samples: SmoothedElevationSample[],
  options: { minimumDeltaMeters?: number } = {}
): { elevationGainMeters: number; elevationLossMeters: number } {
  const minimumDeltaMeters = Math.max(0, options.minimumDeltaMeters ?? 3);
  let gain = 0;
  let loss = 0;
  for (let index = 1; index < samples.length; index += 1) {
    const delta = samples[index]!.elevationMeters - samples[index - 1]!.elevationMeters;
    if (delta >= minimumDeltaMeters) {
      gain += delta;
    } else if (delta <= -minimumDeltaMeters) {
      loss += -delta;
    }
  }
  return { elevationGainMeters: gain, elevationLossMeters: loss };
}

export function buildPlanBaselineFromModel(
  points: CourseMetricPoint[],
  plannedPaceSecondsPerKm: number,
  options: BuildBaselineOptions = {}
): RaceCourseBaselineTrack | undefined {
  const canonical = validPolyline(points);
  if (canonical.length < 2 || !Number.isFinite(plannedPaceSecondsPerKm) || plannedPaceSecondsPerKm <= 0) {
    return undefined;
  }

  const cumulative = geodesicCumulativeAtVertices(canonical);
  const smoothed = smoothElevations(canonical);
  const elevationByIndex = new Map(smoothed.map((sample, index) => [index, sample.elevationMeters]));
  const gainPenaltySecondsPerMeter = options.gainPenaltySecondsPerMeter ?? DEFAULT_GAIN_PENALTY_SECONDS_PER_METER;
  const descentCreditSecondsPerMeter = options.descentCreditSecondsPerMeter ?? 1.5;
  const maxDescentCreditRatio = Math.max(0, Math.min(0.8, options.maxDescentCreditRatio ?? 0.35));
  let elapsedSeconds = 0;

  const baseline: RaceCourseBaselinePoint[] = canonical.map((p, index) => {
    if (index > 0) {
      const segmentMeters = Math.max(0, (cumulative[index] ?? 0) - (cumulative[index - 1] ?? 0));
      const horizontalSeconds = (segmentMeters / METERS_PER_KILOMETER) * plannedPaceSecondsPerKm;
      const prevElevation = elevationByIndex.get(index - 1);
      const nextElevation = elevationByIndex.get(index);
      const elevationDelta =
        prevElevation !== undefined && nextElevation !== undefined ? nextElevation - prevElevation : 0;
      const gainSeconds = Math.max(0, elevationDelta) * gainPenaltySecondsPerMeter;
      const descentCredit = Math.min(
        horizontalSeconds * maxDescentCreditRatio,
        Math.max(0, -elevationDelta) * descentCreditSecondsPerMeter
      );
      elapsedSeconds += Math.max(MIN_REFERENCE_STEP_SECONDS, horizontalSeconds + gainSeconds - descentCredit);
    }

    const elevationMeters = elevationByIndex.get(index);
    return {
      distanceMetersFromStart: cumulative[index] ?? 0,
      referenceElapsedSeconds: elapsedSeconds,
      ...(elevationMeters !== undefined ? { elevationMeters } : {})
    };
  });

  return { points: downsampleBaselinePoints(baseline, options.maxPoints ?? DEFAULT_MAX_BASELINE_POINTS) };
}

export function buildDerivedMetricsFromPolyline(points: CourseMetricPoint[]): RaceCourseDerivedMetrics {
  const smoothed = smoothElevations(points);
  const vertical = smoothed.length >= 2 ? gainLossFromSmoothed(smoothed) : { elevationGainMeters: 0, elevationLossMeters: 0 };
  return {
    canonicalDistanceMeters: geodesicPolylineLength(points),
    elevationGainMeters: vertical.elevationGainMeters,
    elevationLossMeters: vertical.elevationLossMeters,
    elevationSource: smoothed.length >= 2 ? "gpx_smoothed" : "none",
    metricsVersion: COURSE_METRICS_VERSION
  };
}

/** When GPX import stored {@link RaceCourseCheckpoint.distanceMetersFromStart} from encounter sort, widen search this much (haversine vs geodesic). */
const ENCOUNTER_HINT_SLACK_METERS = 400;
/** When import left {@link RaceCourseCheckpoint.distanceMetersFromStart}, trust it over geodesic snap if they disagree by this much (m). */
const ENCOUNTER_HINT_TRUST_DIVERGENCE_METERS = 2000;

function isCheckpointAtRouteStart(canonical: CourseMetricPoint[], checkpoint: RaceCourseCheckpoint): boolean {
  const routeStart = canonical[0];
  return routeStart ? geodesicDistanceMeters(routeStart, checkpoint) <= LOOP_START_FINISH_MAX_SEPARATION_M : false;
}

export function checkpointsWithProjectedDistances(
  checkpoints: RaceCourseCheckpoint[],
  routePoints: CourseMetricPoint[]
): RaceCourseCheckpoint[] {
  const canonical = validPolyline(routePoints);
  if (canonical.length < 2 || checkpoints.length === 0) {
    return checkpoints.map((checkpoint) => ({
      ...checkpoint,
      distanceMetersFromStart: geodesicProjectPointToPolyline(routePoints, checkpoint).progressMeters
    }));
  }

  const cumulative = geodesicCumulativeAtVertices(canonical);
  const courseLengthMeters = cumulative[cumulative.length - 1] ?? 0;
  const routeStart = canonical[0]!;
  const routeEnd = canonical[canonical.length - 1]!;
  const firstCheckpointAnchorsStart = isCheckpointAtRouteStart(canonical, checkpoints[0]!);
  let minProgressMeters = 0;
  let firstCheckpointAnchoredAtRouteStart = false;
  const result: RaceCourseCheckpoint[] = [];

  for (let index = 0; index < checkpoints.length; index += 1) {
    const checkpoint = checkpoints[index]!;
    let clamped: number;
    if (index === 0 && isCheckpointAtRouteStart(canonical, checkpoint)) {
      /** Pace and race clocks anchor at mile 0 at the official start, even when the polyline also closes there. */
      clamped = 0;
      firstCheckpointAnchoredAtRouteStart = true;
    } else {
      const hintMeters = checkpoint.distanceMetersFromStart;
      const hintFloor =
        typeof hintMeters === "number" && Number.isFinite(hintMeters)
          ? Math.max(0, hintMeters - ENCOUNTER_HINT_SLACK_METERS)
          : undefined;
      const searchMin = hintFloor !== undefined ? Math.max(minProgressMeters, hintFloor) : minProgressMeters;
      const progress = geodesicProjectPointToPolylineWithMinProgress(
        canonical,
        cumulative,
        courseLengthMeters,
        checkpoint,
        searchMin
      );
      clamped = Math.min(courseLengthMeters, Math.max(minProgressMeters, progress));
      if (
        typeof hintMeters === "number" &&
        Number.isFinite(hintMeters) &&
        Math.abs(clamped - hintMeters) > ENCOUNTER_HINT_TRUST_DIVERGENCE_METERS
      ) {
        clamped = Math.min(courseLengthMeters, Math.max(minProgressMeters, hintMeters));
      }
    }
    result.push({ ...checkpoint, distanceMetersFromStart: clamped });
    minProgressMeters = clamped + CHECKPOINT_FORWARD_EPS_M;
  }

  for (let index = 1; index < result.length; index += 1) {
    const prevD = result[index - 1]!.distanceMetersFromStart!;
    const row = result[index]!;
    const repaired = Math.min(
      courseLengthMeters,
      Math.max(prevD + CHECKPOINT_FORWARD_EPS_M, row.distanceMetersFromStart ?? 0)
    );
    result[index] = { ...row, distanceMetersFromStart: repaired };
  }

  if (result.length >= 2 && firstCheckpointAnchoredAtRouteStart) {
    const firstCp = checkpoints[0]!;
    const lastCp = checkpoints[checkpoints.length - 1]!;
    if (
      firstCheckpointAnchorsStart &&
      geodesicDistanceMeters(firstCp, lastCp) <= LOOP_START_FINISH_MAX_SEPARATION_M &&
      geodesicDistanceMeters(lastCp, routeEnd) <= LOOP_START_FINISH_MAX_SEPARATION_M
    ) {
      const lastIx = result.length - 1;
      result[lastIx] = {
        ...result[lastIx]!,
        distanceMetersFromStart: courseLengthMeters
      };
    }
  }

  return result;
}
