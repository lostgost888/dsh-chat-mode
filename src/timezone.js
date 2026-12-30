/**
 * Effective conversation time-zone resolution and zero-dependency IANA calendar-day math.
 */

const FORMATTER_CACHE = new Map()
const IANA_AREA_LOCATION = /^[A-Za-z][A-Za-z0-9_+.-]*(?:\/[A-Za-z0-9_+.-]+)+$/

export function normalizeIanaTimeZone(value) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed || trimmed.toLowerCase() === 'auto') return undefined
  if (trimmed !== 'UTC' && !IANA_AREA_LOCATION.test(trimmed)) return undefined
  try {
    const canonical = new Intl.DateTimeFormat('en-US', { timeZone: trimmed }).resolvedOptions().timeZone
    if (canonical !== 'UTC' && !IANA_AREA_LOCATION.test(canonical)) return undefined
    return canonical
  } catch {
    return undefined
  }
}

export function resolveSystemTimeZone() {
  try {
    const resolved = new Intl.DateTimeFormat('en-US').resolvedOptions().timeZone
    const normalized = normalizeIanaTimeZone(resolved)
    if (normalized) return normalized
  } catch {
    // Fall through to UTC when host ICU environment cannot report a canonical IANA zone.
  }
  return 'UTC'
}

export function resolveConfiguredTimeZone(rootCtx) {
  try {
    const service = typeof rootCtx?.get === 'function' ? rootCtx.get('timezoneSet') : undefined
    const raw = service?.get?.()?.timeZone
    return normalizeIanaTimeZone(raw)
  } catch {
    return undefined
  }
}

export function resolveSessionTurnTimeZone(agent, proposedMessages) {
  const session = agent?.session
  let events = []
  if (session) {
    try {
      const snap = typeof session.snapshotEvents === 'function'
        ? session.snapshotEvents(0)
        : (Array.isArray(session.events) ? session.events : [])
      if (Array.isArray(snap)) events = snap
    } catch {
      return undefined
    }
  }

  let startIdx = 0
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i]?.type === 'turn/start') {
      startIdx = i
      break
    }
  }

  const zones = new Set()
  const collectMessage = (msg) => {
    const source = msg?.source
    if (source?.kind !== 'user' || !('clientTimeZone' in source) || source.clientTimeZone === undefined) return true
    if (typeof source.clientTimeZone !== 'string') return false
    const normalized = normalizeIanaTimeZone(source.clientTimeZone)
    if (!normalized) return false
    zones.add(normalized)
    return zones.size <= 1
  }

  for (let i = startIdx; i < events.length; i += 1) {
    const ev = events[i]
    if (ev?.type !== 'user/message') continue
    if (!collectMessage(ev.data?.message ?? ev.data)) return undefined
  }

  if (Array.isArray(proposedMessages)) {
    for (const msg of proposedMessages) {
      if (!collectMessage(msg)) return undefined
    }
  }

  return zones.size === 1 ? [...zones][0] : undefined
}

export function resolveEffectiveTimeZone({ rootCtx, agent, proposedMessages, clientTimeZone, fallbackTimeZone } = {}) {
  const configured = resolveConfiguredTimeZone(rootCtx)
  if (configured) return configured
  if (agent) {
    return resolveSessionTurnTimeZone(agent, proposedMessages)
      ?? normalizeIanaTimeZone(fallbackTimeZone)
      ?? resolveSystemTimeZone()
  }
  return normalizeIanaTimeZone(clientTimeZone)
    ?? normalizeIanaTimeZone(fallbackTimeZone)
    ?? resolveSystemTimeZone()
}

function getZonedFormatter(timeZone) {
  let formatter = FORMATTER_CACHE.get(timeZone)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    })
    if (FORMATTER_CACHE.size >= 128) FORMATTER_CACHE.clear()
    FORMATTER_CACHE.set(timeZone, formatter)
  }
  return formatter
}

export function zonedParts(utcMs, timeZone) {
  const parts = getZonedFormatter(timeZone).formatToParts(new Date(utcMs))
  let year = 0, month = 0, day = 0, hour = 0, minute = 0, second = 0
  for (const part of parts) {
    switch (part.type) {
      case 'year': year = Number(part.value); break
      case 'month': month = Number(part.value); break
      case 'day': day = Number(part.value); break
      case 'hour': hour = Number(part.value) % 24; break
      case 'minute': minute = Number(part.value); break
      case 'second': second = Number(part.value); break
      default: break
    }
  }
  return { year, month, day, hour, minute, second }
}

export function parseStrictYmd(ymdStr, rawOriginal = ymdStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymdStr)
  if (!m) return null
  const year = Number(m[1])
  const month = Number(m[2])
  const day = Number(m[3])
  const check = new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0))
  if (
    Number.isNaN(check.getTime())
    || check.getUTCFullYear() !== year
    || check.getUTCMonth() !== month - 1
    || check.getUTCDate() !== day
  ) {
    throw Object.assign(new Error(`非法日历日期 "${rawOriginal}"（不存在该公历日）`), { code: 'EBADOP' })
  }
  const next = new Date(Date.UTC(year, month - 1, day + 1, 0, 0, 0, 0))
  return {
    year,
    month,
    day,
    nextYear: next.getUTCFullYear(),
    nextMonth: next.getUTCMonth() + 1,
    nextDay: next.getUTCDate(),
  }
}

function wallMsFromParts(p) {
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second, 0)
}

function dayKeyFromParts(p) {
  return p.year * 10000 + p.month * 100 + p.day
}

export function zonedStartOfDayUtcMs(year, month, day, timeZone) {
  const tz = normalizeIanaTimeZone(timeZone) ?? resolveSystemTimeZone()
  const targetWallMs = Date.UTC(year, month - 1, day, 0, 0, 0, 0)
  const targetDayKey = year * 10000 + month * 100 + day

  // Fast path: if the UTC offset is unchanged across ±6h around estimated midnight, no transition occurred.
  const p0 = zonedParts(targetWallMs, tz)
  const center = targetWallMs - (wallMsFromParts(p0) - targetWallMs)
  const early = center - 6 * 3600_000
  const late = center + 6 * 3600_000
  const pEarly = zonedParts(early, tz)
  const pLate = zonedParts(late, tz)
  const offsetEarly = wallMsFromParts(pEarly) - early
  const offsetLate = wallMsFromParts(pLate) - late
  if (offsetEarly === offsetLate && dayKeyFromParts(pEarly) < targetDayKey && dayKeyFromParts(pLate) >= targetDayKey) {
    return targetWallMs - offsetEarly
  }

  // Transition slow path: locate the earliest 5-minute interval entering `dayKey >= targetDayKey`,
  // expanding by ±30h if a rare international date-line jump shifted the calendar date, then binary-search to 1 ms.
  let scanStart = early
  let scanEnd = late
  if (dayKeyFromParts(pEarly) >= targetDayKey) scanStart -= 30 * 3600_000
  if (dayKeyFromParts(pLate) < targetDayKey) scanEnd += 30 * 3600_000

  const candEarly = targetWallMs - offsetEarly
  if (candEarly > scanStart && candEarly <= scanEnd) {
    const pBefore = zonedParts(candEarly - 1, tz)
    const pAt = zonedParts(candEarly, tz)
    if (
      wallMsFromParts(pBefore) - (candEarly - 1) === offsetEarly - 999
      && dayKeyFromParts(pBefore) < targetDayKey
      && dayKeyFromParts(pAt) >= targetDayKey
    ) {
      return candEarly
    }
  }

  const STEP_MS = 5 * 60_000
  let lo = scanStart
  let hi = scanEnd
  for (let t = scanStart + STEP_MS; t <= scanEnd; t += STEP_MS) {
    if (dayKeyFromParts(zonedParts(t, tz)) >= targetDayKey) {
      lo = t - STEP_MS
      hi = t
      break
    }
  }

  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2)
    if (dayKeyFromParts(zonedParts(mid, tz)) >= targetDayKey) {
      hi = mid
    } else {
      lo = mid
    }
  }
  return dayKeyFromParts(zonedParts(lo, tz)) >= targetDayKey ? lo : hi
}

export function zonedStartOfDayUtcIso(year, month, day, timeZone) {
  return new Date(zonedStartOfDayUtcMs(year, month, day, timeZone)).toISOString()
}

export function zonedCalendarDayIntervals(fromParsed, toParsed, timeZone) {
  if (!fromParsed && !toParsed) return []
  const tz = normalizeIanaTimeZone(timeZone) ?? resolveSystemTimeZone()
  const fromKey = fromParsed ? fromParsed.year * 10000 + fromParsed.month * 100 + fromParsed.day : null
  const toKey = toParsed ? toParsed.year * 10000 + toParsed.month * 100 + toParsed.day : null
  if (fromKey !== null && toKey !== null && fromKey > toKey) {
    return [{ startUtc: '9999-12-31T23:59:59.999Z', endExclusiveUtc: '9999-12-31T23:59:59.999Z' }]
  }

  const probeBoundary = (y, m, d, thresholdKey) => {
    const base = Date.UTC(y, m - 1, d, 0, 0, 0, 0)
    const p0 = zonedParts(base, tz)
    const center = base - (wallMsFromParts(p0) - base)
    let early = center - 6 * 3600_000
    let late = center + 6 * 3600_000
    const pEarly = zonedParts(early, tz)
    const pLate = zonedParts(late, tz)
    const offEarly = wallMsFromParts(pEarly) - early
    const offLate = wallMsFromParts(pLate) - late
    if (offEarly === offLate && dayKeyFromParts(pEarly) < thresholdKey && dayKeyFromParts(pLate) >= thresholdKey) {
      return { fast: true, edgeMs: base - offEarly }
    }
    if (dayKeyFromParts(pEarly) >= thresholdKey) early -= 30 * 3600_000
    if (dayKeyFromParts(pLate) < thresholdKey) late += 30 * 3600_000
    return { fast: false, start: early, end: late }
  }

  const lower = fromParsed ? probeBoundary(fromParsed.year, fromParsed.month, fromParsed.day, fromKey) : null
  const toNextKey = toParsed ? toParsed.nextYear * 10000 + toParsed.nextMonth * 100 + toParsed.nextDay : null
  const upper = toParsed ? probeBoundary(toParsed.nextYear, toParsed.nextMonth, toParsed.nextDay, toNextKey) : null

  if ((!lower || lower.fast) && (!upper || upper.fast)) {
    const startMs = lower ? lower.edgeMs : undefined
    const endMs = upper ? upper.edgeMs : undefined
    if (startMs !== undefined && endMs !== undefined && startMs >= endMs) {
      const iso = new Date(startMs).toISOString()
      return [{ startUtc: iso, endExclusiveUtc: iso }]
    }
    return [{
      ...(startMs !== undefined ? { startUtc: new Date(startMs).toISOString() } : {}),
      ...(endMs !== undefined ? { endExclusiveUtc: new Date(endMs).toISOString() } : {}),
    }]
  }

  const inDaySet = (ms) => {
    const dk = dayKeyFromParts(zonedParts(ms, tz))
    if (fromKey !== null && dk < fromKey) return false
    if (toKey !== null && dk > toKey) return false
    return true
  }

  const windows = []
  const flipSet = new Set()
  if (lower) {
    if (lower.fast) flipSet.add(lower.edgeMs)
    else windows.push([lower.start, lower.end])
  }
  if (upper) {
    if (upper.fast) flipSet.add(upper.edgeMs)
    else windows.push([upper.start, upper.end])
  }
  windows.sort((a, b) => a[0] - b[0])
  const merged = []
  for (const [s, e] of windows) {
    if (merged.length > 0 && s <= merged[merged.length - 1][1]) {
      merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], e)
    } else {
      merged.push([s, e])
    }
  }

  const STEP_MS = 60_000
  for (const [s, e] of merged) {
    let prev = inDaySet(s)
    for (let t = s + STEP_MS; ; t = Math.min(e, t + STEP_MS)) {
      const cur = inDaySet(t)
      if (cur !== prev) {
        let lo = Math.max(s, t - STEP_MS)
        let hi = t
        while (hi - lo > 1) {
          const mid = Math.floor((lo + hi) / 2)
          if (inDaySet(mid) === prev) lo = mid
          else hi = mid
        }
        flipSet.add(hi)
        prev = cur
      }
      if (t >= e) break
    }
  }

  const flips = [...flipSet].sort((a, b) => a - b).filter(ms => inDaySet(ms - 1) !== inDaySet(ms))
  const startsInside = fromKey === null
  const intervals = []
  let activeStart = startsInside ? null : undefined
  let inside = startsInside
  for (const ms of flips) {
    const iso = new Date(ms).toISOString()
    if (!inside) {
      activeStart = iso
      inside = true
    } else {
      intervals.push({
        ...(activeStart ? { startUtc: activeStart } : {}),
        endExclusiveUtc: iso,
      })
      activeStart = undefined
      inside = false
    }
  }
  if (inside) {
    intervals.push({ ...(activeStart ? { startUtc: activeStart } : {}) })
  }
  if (intervals.length === 0) {
    return [{ startUtc: '9999-12-31T23:59:59.999Z', endExclusiveUtc: '9999-12-31T23:59:59.999Z' }]
  }
  return intervals
}

export function formatDateTimeInZone(isoString, includeTime = true, timeZone) {
  const raw = String(isoString ?? '').trim()
  if (!raw) return ''
  const dt = new Date(raw)
  if (Number.isNaN(dt.getTime())) {
    return includeTime ? raw.slice(0, 16).replace('T', ' ') : raw.slice(0, 10)
  }
  const pad = n => String(n).padStart(2, '0')
  const tz = normalizeIanaTimeZone(timeZone)
  if (tz) {
    const p = zonedParts(dt.getTime(), tz)
    const datePart = `${String(p.year).padStart(4, '0')}-${pad(p.month)}-${pad(p.day)}`
    return includeTime ? `${datePart} ${pad(p.hour)}:${pad(p.minute)}` : datePart
  }
  const datePart = `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`
  if (!includeTime) return datePart
  return `${datePart} ${pad(dt.getHours())}:${pad(dt.getMinutes())}`
}
