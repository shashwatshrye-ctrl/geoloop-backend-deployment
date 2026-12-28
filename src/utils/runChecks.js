import { settings } from '../config/settings.js'
import { AuthAppError } from './authErrors.js'

const EARTH_RADIUS_METRES = 6371000
// Allowance for GPS error, so very short runs aren't refused
const GPS_SLACK_METRES = 50

const toRadians = (degrees) => (degrees * Math.PI) / 180

function distanceBetween(a, b) {
  const h = Math.sin(toRadians(b.lat - a.lat) / 2) ** 2
    + Math.cos(toRadians(a.lat)) * Math.cos(toRadians(b.lat)) * Math.sin(toRadians(b.lng - a.lng) / 2) ** 2
  return 2 * EARTH_RADIUS_METRES * Math.asin(Math.min(1, Math.sqrt(h)))
}

function invalid(message) {
  return new AuthAppError(message, 400, 'VALIDATION_ERROR')
}

function optionalAmount(value, name) {
  if (value === undefined || value === null) return null
  if (!Number.isFinite(value) || value < 0) throw invalid(`${name} must be a non-negative number`)
  return value
}

function routeLength(points) {
  let total = 0
  let previous = null
  for (const point of points) {
    const lat = point?.latitude ?? point?.lat
    const lng = point?.longitude ?? point?.lng
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
      throw invalid('points must have a valid latitude and longitude')
    }
    const current = { lat, lng }
    if (previous) total += distanceBetween(previous, current)
    previous = current
  }
  return total
}

/**
 * Checks a finished run against its own route and timestamps. Throws if it is
 * malformed or impossibly fast; otherwise returns the distance and duration to
 * credit. The app's points have no timestamps, so speed is checked over the
 * whole run, pauses included.
 */
export function checkRun({ startedAt, endedAt, durationSeconds, distanceMetres, points }) {
  const { maxSpeedKmh, maxRunHours, distanceTolerance } = settings.tracking

  const elapsedSeconds = (new Date(endedAt) - new Date(startedAt)) / 1000
  if (!Number.isFinite(elapsedSeconds) || elapsedSeconds < 0) {
    throw invalid('startedAt and endedAt must be valid dates, with endedAt last')
  }
  const claimedDistance = optionalAmount(distanceMetres, 'distanceMetres')
  const claimedDuration = optionalAmount(durationSeconds, 'durationSeconds')
  const length = routeLength(points)

  if (elapsedSeconds > maxRunHours * 3600) {
    throw new AuthAppError(`Runs can't be longer than ${maxRunHours} hours.`, 422, 'RUN_TOO_LONG')
  }
  if (length > (maxSpeedKmh / 3.6) * elapsedSeconds + GPS_SLACK_METRES) {
    throw new AuthAppError('This run is too fast to have been on foot.', 422, 'RUN_TOO_FAST')
  }

  // The uploaded route is simplified, so it is a little shorter than the
  // distance the app measured
  const maxDistance = length * distanceTolerance + GPS_SLACK_METRES
  return {
    distanceMetres: Math.min(claimedDistance ?? length, maxDistance),
    durationSeconds: Math.round(Math.min(claimedDuration ?? elapsedSeconds, elapsedSeconds)),
  }
}
