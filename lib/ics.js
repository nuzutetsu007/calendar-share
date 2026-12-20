'use strict';

const ICAL = require('ical.js');
const { DateTime } = require('luxon');
const { createHash } = require('node:crypto');

const WINDOW_BEFORE_DAYS = 30;
const WINDOW_AFTER_DAYS = 180;
const MAX_RECURRENCE_ITERATIONS = 20000;

function isValidIANAZone(zone) {
  if (typeof zone !== 'string' || zone.length === 0) return false;
  if (zone === 'floating') return false;
  return DateTime.now().setZone(zone).isValid;
}

function getPropertyTzid(component, propName) {
  if (!component) return null;
  const prop = component.getFirstProperty(propName);
  if (!prop) return null;
  const tzid = prop.getParameter('tzid');
  if (typeof tzid !== 'string' || tzid.length === 0) return null;
  return tzid.replace(/^"(.*)"$/, '$1');
}

function resolveZone(time, tzid) {
  if (time.utc || (time.zone && time.zone.tzid === 'UTC')) return 'UTC';
  if (tzid && isValidIANAZone(tzid)) return tzid;
  if (time.zone && isValidIANAZone(time.zone.tzid)) return time.zone.tzid;
  return 'UTC';
}

/**
 * Convert an ICAL.Time to a Luxon DateTime in UTC (for absolute instants)
 * or at UTC midnight (for DATE values). Unknown IANA TZIDs are applied from
 * the wall-clock fields so DST transitions are handled by Luxon.
 */
function icalTimeToLuxon(time, tzid) {
  if (time.isDate) {
    return DateTime.fromObject(
      { year: time.year, month: time.month, day: time.day },
      { zone: 'utc' },
    );
  }

  const zone = resolveZone(time, tzid);
  const hasCustomTimezone = Boolean(
    time.zone &&
    time.zone.tzid &&
    time.zone.tzid !== 'floating' &&
    time.zone.tzid !== 'UTC' &&
    !isValidIANAZone(time.zone.tzid) &&
    time.zone.component,
  );

  if (hasCustomTimezone) {
    try {
      const fromDate = DateTime.fromJSDate(time.toJSDate(), { zone: 'utc' });
      if (fromDate.isValid) return fromDate;
    } catch {
      // Fall through to wall-clock conversion.
    }
  }

  return DateTime.fromObject(
    {
      year: time.year,
      month: time.month,
      day: time.day,
      hour: time.hour,
      minute: time.minute,
      second: time.second,
    },
    { zone },
  );
}

function formatIso(dt) {
  return dt.toUTC().toISO();
}

function formatDate(dt) {
  return dt.toISODate();
}

function makeOccurrenceId(uid, startDt, allDay) {
  if (allDay) return `${uid}#${formatDate(startDt)}`;
  return `${uid}#${startDt.toUTC().toFormat("yyyyMMdd'T'HHmmss'Z'")}`;
}

function hashId(value) {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

function overlapsWindow(startDt, endDt, windowStart, windowEnd) {
  const startMs = startDt.toMillis();
  let endMs = endDt.toMillis();
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return false;
  if (endMs < startMs) endMs = startMs;
  return startMs <= windowEnd.toMillis() && endMs >= windowStart.toMillis();
}

/**
 * Parse an ICS document and expand its events inside the window
 * [now - 30 days, now + 180 days].
 */
function expandICS(icsText, options = {}) {
  if (typeof icsText !== 'string' || icsText.trim().length === 0) {
    throw new Error('empty ICS document');
  }
  const nowInput = options.now instanceof Date ? options.now : new Date(options.now || Date.now());
  if (Number.isNaN(nowInput.getTime())) {
    throw new Error('invalid now value');
  }

  const root = new ICAL.Component(ICAL.parse(icsText));
  const compName = root.getFirstPropertyValue('x-wr-calname');
  const fallbackName = typeof options.calendar === 'string' && options.calendar
    ? options.calendar
    : 'calendar';
  const calendarName = typeof compName === 'string' && compName.trim()
    ? compName.trim()
    : fallbackName;

  const nowDt = DateTime.fromJSDate(nowInput, { zone: 'utc' });
  const windowStart = nowDt.minus({ days: WINDOW_BEFORE_DAYS });
  const windowEnd = nowDt.plus({ days: WINDOW_AFTER_DAYS });

  const vevents = root.getAllSubcomponents('vevent');
  const parsed = vevents.map((vevent) => new ICAL.Event(vevent));
  const masterUids = new Set(
    parsed.filter((event) => !event.isRecurrenceException()).map((event) => event.uid),
  );

  const output = [];
  const usedIds = new Map();

  function finalizeEvent({
    idBase,
    title,
    startDt,
    endDt,
    allDay,
    location,
    description,
  }) {
    let id = idBase;
    if (usedIds.has(id)) {
      const count = usedIds.get(id) + 1;
      usedIds.set(id, count);
      id = `${idBase}~${count}`;
    } else {
      usedIds.set(id, 0);
    }

    const event = {
      id,
      title: title || '',
      start: allDay ? formatDate(startDt) : formatIso(startDt),
      end: allDay ? formatDate(endDt) : formatIso(endDt),
      allDay: Boolean(allDay),
      location: location || '',
      description: description || '',
      calendar: calendarName,
    };
    output.push({ event, startMs: startDt.toMillis() });
  }

  function detailsToCandidate(details, master, uid) {
    const item = details.item || master;
    const component = item.component;
    const masterStartTzid = getPropertyTzid(master.component, 'dtstart');
    const startTzid = getPropertyTzid(component, 'dtstart') || masterStartTzid;
    const endTzid = getPropertyTzid(component, 'dtend') || startTzid;

    const startTime = details.startDate;
    const endTime = details.endDate;
    const allDay = Boolean(startTime.isDate);
    let startDt = icalTimeToLuxon(startTime, startTzid);
    let endDt = icalTimeToLuxon(endTime, endTzid);

    if (allDay && endDt.toMillis() <= startDt.toMillis()) {
      endDt = startDt.plus({ days: 1 });
    }
    if (!startDt.isValid || !endDt.isValid) return null;

    const title = item.summary || master.summary || '';
    const location = item.location || master.location || '';
    const description = item.description || master.description || '';
    const recurring = !master.isRecurrenceException() && master.isRecurring();
    const idBase = recurring
      ? makeOccurrenceId(uid, startDt, allDay)
      : uid || hashId(`${calendarName}:${title}:${startDt.toMillis()}`);

    return {
      idBase,
      title,
      startDt,
      endDt,
      allDay,
      location,
      description,
    };
  }

  for (let index = 0; index < parsed.length; index += 1) {
    const event = parsed[index];
    if (event.isRecurrenceException() && masterUids.has(event.uid)) {
      // Emitted when its master expands the occurrence.
      continue;
    }

    const uid = event.uid || hashId(`${calendarName}:${index}:${event.summary || ''}`);
    const isRecurring = !event.isRecurrenceException() && event.isRecurring();

    if (!isRecurring) {
      const candidate = detailsToCandidate(
        { startDate: event.startDate, endDate: event.endDate, item: event },
        event,
        uid,
      );
      if (!candidate) continue;
      if (overlapsWindow(candidate.startDt, candidate.endDt, windowStart, windowEnd)) {
        finalizeEvent(candidate);
      }
      continue;
    }

    let iterations = 0;
    let iterator;
    try {
      iterator = event.iterator();
    } catch {
      continue;
    }

    while (iterations < MAX_RECURRENCE_ITERATIONS) {
      iterations += 1;
      let occurrence;
      try {
        occurrence = iterator.next();
      } catch {
        break;
      }
      if (!occurrence) break;

      let details;
      try {
        details = event.getOccurrenceDetails(occurrence);
      } catch {
        continue;
      }

      const candidate = detailsToCandidate(details, event, uid);
      if (!candidate) break;

      const isOverride = details.item && details.item !== event;
      if (candidate.startDt.toMillis() > windowEnd.toMillis()) {
        if (!isOverride) break;
        continue;
      }

      const masterStartTzid = getPropertyTzid(event.component, 'dtstart');
      const occurrenceStart = icalTimeToLuxon(occurrence, masterStartTzid);
      if (!isOverride && occurrenceStart.toMillis() > windowEnd.toMillis()) break;

      if (overlapsWindow(candidate.startDt, candidate.endDt, windowStart, windowEnd)) {
        finalizeEvent(candidate);
      }
    }
  }

  output.sort((a, b) => {
    if (a.startMs !== b.startMs) return a.startMs - b.startMs;
    const titleCompare = a.event.title.localeCompare(b.event.title);
    if (titleCompare !== 0) return titleCompare;
    return a.event.id.localeCompare(b.event.id);
  });

  return output.map((entry) => entry.event);
}

module.exports = {
  WINDOW_BEFORE_DAYS,
  WINDOW_AFTER_DAYS,
  expandICS,
};
