/**
 * CalDAV client wrapper around tsdav + ical.js.
 *
 * Discovers calendars on demand, lists events in a window, creates new
 * events, and computes free slots between existing busy intervals.
 *
 * v0.1 trade-off: we discover calendars on each call rather than caching,
 * because tsdav's discovery is cheap (one PROPFIND) and stale caches are
 * worse than a small extra request. v0.2 will introduce a short TTL cache.
 */

import { createDAVClient, DAVCalendar, DAVCalendarObject } from "tsdav";
import ICAL from "ical.js";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { createGuardedFetch, OutboundBlockedError, OutboundPolicy } from "./outbound.js";

// createDAVClient returns a logged-in client whose type omits the login
// methods. Capture that shape for our field types.
type AuthedDAVClient = Awaited<ReturnType<typeof createDAVClient>>;

export interface CalDavAuth {
  url: string;
  user: string;
  pass: string;
}

export interface CalendarSummary {
  url: string;
  displayName: string;
  description: string | null;
  ctag: string | null;
  timezone: string | null;
  components: string[];
}

export interface CalendarEvent {
  uid: string;
  url: string;
  summary: string | null;
  description: string | null;
  location: string | null;
  start: string; // ISO
  end: string; // ISO
  allDay: boolean;
  organizer: string | null;
  attendees: string[];
  status: string | null;
  recurrenceId: string | null;
}

export interface NewEventInput {
  calendarUrl: string;
  summary: string;
  description?: string;
  location?: string;
  start: string; // ISO 8601, with timezone offset
  end: string;
  allDay?: boolean;
  attendees?: string[];
}

export interface EventChanges {
  summary?: string;
  start?: string;
  end?: string;
  all_day?: boolean;
  description?: string | null;
  location?: string | null;
}

export interface FreeSlot {
  start: string;
  end: string;
}

export class CalDavClient {
  private client: AuthedDAVClient | null = null;
  private connecting: Promise<AuthedDAVClient> | null = null;
  private readonly auth: CalDavAuth;
  private readonly outbound?: OutboundPolicy;

  constructor(auth: CalDavAuth, opts: { outbound?: OutboundPolicy } = {}) {
    this.auth = auth;
    this.outbound = opts.outbound;
  }

  private async ensureClient(signal?: AbortSignal): Promise<AuthedDAVClient> {
    if (this.client) return this.client;
    if (this.connecting) return this.connecting;
    this.connecting = (async (): Promise<AuthedDAVClient> => {
      // tsdav replaces a failed discovery with a generic error, so keep the guard's refusal.
      let refusal: OutboundBlockedError | undefined;
      const client = await createDAVClient({
        serverUrl: this.auth.url,
        credentials: {
          username: this.auth.user,
          password: this.auth.pass,
        },
        authMethod: "Basic",
        defaultAccountType: "caldav",
        ...(signal ? { fetchOptions: { signal } } : {}),
        ...(this.outbound
          ? {
              fetch: createGuardedFetch(this.outbound, {
                allowedOrigin: new URL(this.auth.url).origin,
                onRefusal: (err) => {
                  refusal = err;
                },
              }),
            }
          : {}),
      }).catch((err: unknown) => {
        throw refusal ?? err;
      });
      if (!signal) this.client = client;
      return client;
    })().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  /** Verify principal and calendar-home discovery without reading calendar contents. */
  async verify(signal: AbortSignal): Promise<void> {
    await this.ensureClient(signal);
  }

  async listCalendars(): Promise<CalendarSummary[]> {
    const client = await this.ensureClient();
    const calendars: DAVCalendar[] = await client.fetchCalendars();
    return calendars.map((cal) => ({
      url: cal.url,
      displayName:
        typeof cal.displayName === "string"
          ? cal.displayName
          : (cal.url.split("/").filter(Boolean).pop() ?? cal.url),
      description: (cal as { description?: string }).description ?? null,
      ctag: cal.ctag ?? null,
      timezone: typeof cal.timezone === "string" ? cal.timezone : null,
      components: Array.isArray(cal.components) ? cal.components.map(String) : [],
    }));
  }

  async listEvents(
    calendarUrl: string,
    rangeStart: string,
    rangeEnd: string,
  ): Promise<CalendarEvent[]> {
    const calendar = await this.findCalendar(calendarUrl);
    const client = await this.ensureClient();
    const objects: DAVCalendarObject[] = await client.fetchCalendarObjects({
      calendar,
      timeRange: {
        start: rangeStart,
        end: rangeEnd,
      },
      expand: true,
    });
    const events: CalendarEvent[] = [];
    for (const obj of objects) {
      if (!obj.data) continue;
      const parsed = parseICalEvents(obj.data, obj.url);
      events.push(...parsed);
    }
    events.sort((a, b) => a.start.localeCompare(b.start));
    return events;
  }

  async createEvent(input: NewEventInput): Promise<{ url: string; uid: string }> {
    const calendar = await this.findCalendar(input.calendarUrl);
    const client = await this.ensureClient();
    const uid = `${randomUUID()}@claude-mail-mcp`;
    const ics = buildIcs({ ...input, uid });
    const filename = `${uid}.ics`;
    await client.createCalendarObject({
      calendar,
      filename,
      iCalString: ics,
    });
    const base = calendar.url.endsWith("/") ? calendar.url : `${calendar.url}/`;
    return { url: `${base}${filename}`, uid };
  }

  async updateEvent(calendarUrl: string, eventUrl: string, changes: EventChanges) {
    if (!Object.values(changes).some((value) => value !== undefined)) {
      throw new Error("Provide at least one event change.");
    }
    const { client, object, vcal, event, uid } = await this.fetchWritableEvent(
      calendarUrl,
      eventUrl,
    );
    patchEvent(event, changes);
    const response = await client.updateCalendarObject({
      calendarObject: { ...object, data: vcal.toString() },
      fetchOptions: { redirect: "manual" },
    });
    checkWriteResponse(response, "update");
    return { url: object.url, uid };
  }

  async deleteEvent(calendarUrl: string, eventUrl: string) {
    const { client, object, uid } = await this.fetchWritableEvent(calendarUrl, eventUrl);
    const response = await client.deleteCalendarObject({
      calendarObject: object,
      fetchOptions: { redirect: "manual" },
    });
    checkWriteResponse(response, "delete");
    return { url: object.url, uid };
  }

  private async fetchWritableEvent(calendarUrl: string, eventUrl: string) {
    const calendar = await this.findCalendar(calendarUrl);
    const url = validateEventUrl(calendar.url, eventUrl);
    const client = await this.ensureClient();
    const objects = await client.fetchCalendarObjects({
      calendar,
      objectUrls: [url],
      urlFilter: () => true,
    });
    const [object] = objects;
    if (objects.length !== 1 || !object?.data || object.url !== url) {
      throw new Error("CalDAV did not return the requested event.");
    }
    if (typeof object.etag !== "string" || !/^"[\x21\x23-\x7e\x80-\xff]*"$/.test(object.etag)) {
      throw new Error("CalDAV did not return a strong ETag for the event.");
    }

    const vcal = new ICAL.Component(ICAL.parse(object.data));
    const events = vcal.getAllSubcomponents("vevent");
    if (
      vcal.name !== "vcalendar" ||
      events.length !== 1 ||
      vcal
        .getAllSubcomponents()
        .some((component) => !["vevent", "vtimezone"].includes(component.name))
    ) {
      throw new Error("Only single, non-recurring VEVENT resources can be changed.");
    }
    const event = new ICAL.Event(events[0]);
    if (
      ["rrule", "rdate", "exrule", "exdate", "recurrence-id"].some((name) =>
        event.component.hasProperty(name),
      )
    ) {
      throw new Error("Recurring events cannot be updated or deleted.");
    }
    if (
      vcal.hasProperty("method") ||
      event.component
        .getAllProperties()
        .some(
          (property) =>
            ["attendee", "organizer", "request-status"].includes(property.name) ||
            property.name.startsWith("schedule-") ||
            ["schedule-agent", "schedule-status", "schedule-force-send"].some(
              (name) => property.getParameter(name) !== undefined,
            ),
        )
    ) {
      throw new Error("Events with attendees or scheduling metadata cannot be updated or deleted.");
    }
    const uid = event.uid;
    if (!uid) throw new Error("CalDAV event is missing a UID.");
    return { client, object, vcal, event, uid };
  }

  async findFreeSlots(
    calendarUrls: string[],
    rangeStart: string,
    rangeEnd: string,
    durationMinutes: number,
    workingHours?: { startHour: number; endHour: number },
  ): Promise<FreeSlot[]> {
    const busy: Array<{ start: number; end: number }> = [];
    for (const url of calendarUrls) {
      const events = await this.listEvents(url, rangeStart, rangeEnd);
      for (const e of events) {
        busy.push({
          start: new Date(e.start).getTime(),
          end: new Date(e.end).getTime(),
        });
      }
    }
    busy.sort((a, b) => a.start - b.start);
    const merged: Array<{ start: number; end: number }> = [];
    for (const slot of busy) {
      const last = merged[merged.length - 1];
      if (last && slot.start <= last.end) {
        last.end = Math.max(last.end, slot.end);
      } else {
        merged.push({ ...slot });
      }
    }

    const rangeStartMs = new Date(rangeStart).getTime();
    const rangeEndMs = new Date(rangeEnd).getTime();
    const durationMs = durationMinutes * 60 * 1000;
    const free: FreeSlot[] = [];
    let cursor = rangeStartMs;

    const clampToWork = (start: number, end: number): { s: number; e: number } | null => {
      if (!workingHours) return { s: start, e: end };
      // Anchor to the day of `start` in UTC; users pass ISO with offset, so
      // working hours are interpreted in UTC. v0.2 will accept a timezone.
      const d = new Date(start);
      const dayStart = Date.UTC(
        d.getUTCFullYear(),
        d.getUTCMonth(),
        d.getUTCDate(),
        workingHours.startHour,
      );
      const dayEnd = Date.UTC(
        d.getUTCFullYear(),
        d.getUTCMonth(),
        d.getUTCDate(),
        workingHours.endHour,
      );
      const s = Math.max(start, dayStart);
      const e = Math.min(end, dayEnd);
      if (e - s < durationMs) return null;
      return { s, e };
    };

    for (const slot of merged) {
      if (cursor + durationMs <= slot.start) {
        const clamped = clampToWork(cursor, slot.start);
        if (clamped) {
          free.push({
            start: new Date(clamped.s).toISOString(),
            end: new Date(clamped.e).toISOString(),
          });
        }
      }
      cursor = Math.max(cursor, slot.end);
    }
    if (cursor + durationMs <= rangeEndMs) {
      const clamped = clampToWork(cursor, rangeEndMs);
      if (clamped) {
        free.push({
          start: new Date(clamped.s).toISOString(),
          end: new Date(clamped.e).toISOString(),
        });
      }
    }
    return free;
  }

  private async findCalendar(url: string): Promise<DAVCalendar> {
    const calendars = await (await this.ensureClient()).fetchCalendars();
    const match = calendars.find(
      (c) => c.url === url || c.url.replace(/\/$/, "") === url.replace(/\/$/, ""),
    );
    if (!match) {
      throw new Error(`Calendar not found: ${url}. Use list_calendars to discover available URLs.`);
    }
    return match;
  }
}

function validateEventUrl(calendarUrl: string, eventUrl: string): string {
  const collection = new URL(calendarUrl);
  const event = new URL(eventUrl);
  const prefix = collection.pathname.replace(/\/$/, "") + "/";
  const member = event.pathname.slice(prefix.length);
  if (
    !["https:", "http:"].includes(event.protocol) ||
    event.origin !== collection.origin ||
    event.username ||
    event.password ||
    event.search ||
    event.hash ||
    !event.pathname.startsWith(prefix) ||
    !member ||
    /[/\\]|%(?:2f|5c|25)/i.test(member)
  ) {
    throw new Error("Event URL must identify a resource in the selected calendar collection.");
  }
  return event.href;
}

function checkWriteResponse(response: Response, operation: string) {
  if (response.status === 412) {
    throw new Error("CalDAV conflict: the event changed. Read it again before retrying.");
  }
  if (!response.ok || response.status === 207) {
    throw new Error(`CalDAV ${operation} failed (HTTP ${response.status}).`);
  }
}

const dateOnly = z.iso.date();
const offsetDateTime = z.iso.datetime({ offset: true });

function parseEventTime(value: string, allDay: boolean) {
  if (allDay && dateOnly.safeParse(value).success) return ICAL.Time.fromDateString(value);
  if (!allDay && offsetDateTime.safeParse(value).success) {
    return ICAL.Time.fromJSDate(new Date(value), true);
  }
  throw new Error(
    allDay
      ? "All-day events require YYYY-MM-DD dates with an exclusive end."
      : "Timed events require ISO 8601 timestamps with a timezone offset or Z.",
  );
}

function patchEvent(event: ICAL.Event, changes: EventChanges) {
  const originalStart = event.startDate;
  const allDay = changes.all_day ?? originalStart?.isDate ?? false;
  const start = changes.start === undefined ? originalStart : parseEventTime(changes.start, allDay);
  const end = changes.end === undefined ? event.endDate : parseEventTime(changes.end, allDay);
  if (!start || !end || start.isDate !== allDay || end.isDate !== allDay) {
    throw new Error("Start and end must both match the event's all_day setting.");
  }
  if (!allDay && [start, end].some((time) => time.zone === ICAL.Timezone.localTimezone)) {
    throw new Error("Timed events require a resolved timezone for both start and end.");
  }
  if (end.compare(start) <= 0) throw new Error("Event end must be after start.");

  if (changes.start !== undefined) event.startDate = start;
  if (
    changes.end !== undefined ||
    (changes.start !== undefined && !event.component.hasProperty("dtend"))
  ) {
    event.endDate = end;
  }
  if (changes.summary !== undefined) event.summary = changes.summary;
  for (const field of ["description", "location"] as const) {
    if (changes[field] === null) event.component.removeAllProperties(field);
    else if (changes[field] !== undefined) event[field] = changes[field];
  }
}

function parseICalEvents(icsData: string, objectUrl: string): CalendarEvent[] {
  const jcal = ICAL.parse(icsData);
  const vcal = new ICAL.Component(jcal);
  const vevents = vcal.getAllSubcomponents("vevent");
  return vevents.map((ve) => {
    const event = new ICAL.Event(ve);
    const start = event.startDate;
    const end = event.endDate;
    const attendeeProps = ve.getAllProperties("attendee");
    const organizerProp = ve.getFirstProperty("organizer");
    return {
      uid: event.uid ?? "",
      url: objectUrl,
      summary: event.summary ?? null,
      description: event.description ?? null,
      location: event.location ?? null,
      start: start.toJSDate().toISOString(),
      end: end.toJSDate().toISOString(),
      allDay: Boolean(start.isDate),
      organizer: organizerProp ? String(organizerProp.getFirstValue()) : null,
      attendees: attendeeProps.map((p) => String(p.getFirstValue())),
      status: (ve.getFirstPropertyValue("status") as string | null) ?? null,
      recurrenceId: event.recurrenceId ? event.recurrenceId.toJSDate().toISOString() : null,
    };
  });
}

function buildIcs(input: NewEventInput & { uid: string }): string {
  const cal = new ICAL.Component(["vcalendar", [], []]);
  cal.updatePropertyWithValue("prodid", "-//claude-mail-mcp//EN");
  cal.updatePropertyWithValue("version", "2.0");

  const vevent = new ICAL.Component("vevent");
  vevent.updatePropertyWithValue("uid", input.uid);
  vevent.updatePropertyWithValue("dtstamp", ICAL.Time.fromJSDate(new Date(), true));
  if (input.allDay) {
    const startDate = ICAL.Time.fromDateString(input.start.slice(0, 10));
    const endDate = ICAL.Time.fromDateString(input.end.slice(0, 10));
    vevent.updatePropertyWithValue("dtstart", startDate);
    vevent.updatePropertyWithValue("dtend", endDate);
  } else {
    vevent.updatePropertyWithValue("dtstart", ICAL.Time.fromJSDate(new Date(input.start), true));
    vevent.updatePropertyWithValue("dtend", ICAL.Time.fromJSDate(new Date(input.end), true));
  }
  vevent.updatePropertyWithValue("summary", input.summary);
  if (input.description) {
    vevent.updatePropertyWithValue("description", input.description);
  }
  if (input.location) {
    vevent.updatePropertyWithValue("location", input.location);
  }
  for (const a of input.attendees ?? []) {
    const prop = new ICAL.Property("attendee");
    prop.setValue(a.startsWith("mailto:") ? a : `mailto:${a}`);
    vevent.addProperty(prop);
  }
  cal.addSubcomponent(vevent);
  return cal.toString();
}
