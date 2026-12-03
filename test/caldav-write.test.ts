import ICAL from "ical.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { CalDavClient } from "../src/caldav-client.js";

const origin = "https://calendar.example.test";
const calendarPath = "/home/work/";
const eventPath = calendarPath + "event.ics";
const calendarUrl = origin + calendarPath;
const eventUrl = origin + eventPath;
const uid = "fixture@example.test";
const etag = '"revision-1"';
const fixture = [
  "BEGIN:VCALENDAR",
  "VERSION:2.0",
  "PRODID:-//Calendar Fixture//EN",
  "BEGIN:VEVENT",
  `UID:${uid}`,
  "DTSTAMP:20261001T000000Z",
  "DTSTART:20261002T140000Z",
  "DTEND:20261002T150000Z",
  "SUMMARY:Original",
  "DESCRIPTION:Notes",
  "LOCATION:Room",
  "CATEGORIES:Work,Private",
  "X-FIXTURE:preserve me",
  "BEGIN:VALARM",
  "TRIGGER:-PT10M",
  "ACTION:DISPLAY",
  "DESCRIPTION:Reminder",
  "END:VALARM",
  "END:VEVENT",
  "END:VCALENDAR",
].join("\r\n");

function multistatus(path: string, properties: string) {
  return new Response(
    `<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
      <d:response><d:href>${path}</d:href><d:propstat><d:prop>${properties}</d:prop>
      <d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
    </d:multistatus>`,
    { status: 207, headers: { "content-type": "application/xml" } },
  );
}

describe("CalDAV calendar writes over HTTP", () => {
  const intercept = vi.fn<typeof fetch>();
  let Client: typeof CalDavClient;
  let client: CalDavClient;
  let resource: string;
  let revision: string | undefined;
  let writeStatus: number;
  let writes: Request[];
  let reports: string[];

  beforeAll(async () => {
    vi.stubGlobal("fetch", intercept);
    // tsdav captures fetch when it is loaded.
    ({ CalDavClient: Client } = await import("../src/caldav-client.js"));
  });
  afterAll(() => vi.unstubAllGlobals());

  beforeEach(() => {
    client = new Client({ url: origin, user: "fixture", pass: "synthetic" });
    resource = fixture;
    revision = etag;
    writeStatus = 204;
    writes = [];
    reports = [];
    intercept.mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      expect(url.origin).toBe(origin);
      switch (`${request.method} ${url.pathname}`) {
        case "PROPFIND /.well-known/caldav":
        case "GET /.well-known/caldav":
          return new Response(null, { status: 404 });
        case "PROPFIND /":
          return multistatus(
            "/",
            "<d:current-user-principal><d:href>/principal/</d:href></d:current-user-principal>",
          );
        case "PROPFIND /principal/":
          return multistatus(
            "/principal/",
            "<c:calendar-home-set><d:href>/home/</d:href></c:calendar-home-set>",
          );
        case "PROPFIND /home/":
          return multistatus(calendarPath, "<d:resourcetype><c:calendar/></d:resourcetype>");
        case `PROPFIND ${calendarPath}`:
          return multistatus(calendarPath, "<d:supported-report-set/>");
        case `REPORT ${calendarPath}`:
          reports.push(await request.text());
          return multistatus(
            eventPath,
            (revision === undefined ? "" : `<d:getetag>${revision}</d:getetag>`) +
              `<c:calendar-data><![CDATA[${resource}]]></c:calendar-data>`,
          );
        case `PUT ${eventPath}`:
        case `DELETE ${eventPath}`:
          writes.push(request);
          return new Response(null, { status: writeStatus });
        default:
          throw new Error(`Unexpected fixture request: ${request.method} ${request.url}`);
      }
    });
  });

  describe("updateEvent", () => {
    it("patches the original calendar object and preserves untouched event data", async () => {
      await expect(
        client.updateEvent(calendarUrl, eventUrl, {
          summary: "Updated",
          start: "2026-10-02T15:30:00+02:00",
          description: null,
        }),
      ).resolves.toEqual({ url: eventUrl, uid });

      expect(reports).toHaveLength(1);
      expect(reports[0]).toContain("calendar-multiget");
      expect(reports[0]).toContain(`<d:href>${eventPath}</d:href>`);
      expect(reports[0]).not.toContain("expand");
      expect(writes).toHaveLength(1);
      const [put] = writes;
      expect(put.method).toBe("PUT");
      expect(put.headers.get("if-match")).toBe(etag);
      expect(put.headers.get("content-type")).toMatch(/^text\/calendar/);
      const submitted = new ICAL.Component(ICAL.parse(await put.text()));
      const original = new ICAL.Component(ICAL.parse(fixture));
      const event = new ICAL.Event(original.getFirstSubcomponent("vevent")!);
      event.summary = "Updated";
      event.startDate = ICAL.Time.fromDateTimeString("2026-10-02T13:30:00Z");
      event.component.removeAllProperties("description");
      expect(submitted.toJSON()).toEqual(original.toJSON());
    });

    it("converts to all-day dates with an exclusive end and clears location", async () => {
      await client.updateEvent(calendarUrl, eventUrl, {
        all_day: true,
        start: "2026-10-02",
        end: "2026-10-03",
        location: null,
      });
      const text = await writes[0].text();
      expect(text).toContain("DTSTART;VALUE=DATE:20261002");
      expect(text).toContain("DTEND;VALUE=DATE:20261003");
      expect(text).not.toContain("LOCATION");
    });

    it.each([
      [{}, /at least one/],
      [{ start: "2026-10-02T13:00:00" }, /timezone offset/],
      [{ start: "2026-10-02T15:00:00Z" }, /end must be after start/],
      [{ all_day: true, start: "2026-10-02" }, /both match/],
      [{ all_day: true, start: "2026-10-02", end: "2026-10-02" }, /end must be after/],
      [{ all_day: true, start: "2026-02-30", end: "2026-03-02" }, /YYYY-MM-DD/],
    ])("rejects invalid changes %j before PUT", async (changes, error) => {
      await expect(client.updateEvent(calendarUrl, eventUrl, changes)).rejects.toThrow(error);
      expect(writes).toHaveLength(0);
    });
  });

  describe("deleteEvent", () => {
    it("deletes the object using its fetched strong ETag", async () => {
      await expect(client.deleteEvent(calendarUrl, eventUrl)).resolves.toEqual({
        url: eventUrl,
        uid,
      });
      expect(reports).toHaveLength(1);
      expect(writes).toHaveLength(1);
      expect(writes[0].method).toBe("DELETE");
      expect(writes[0].headers.get("if-match")).toBe(etag);
    });
  });

  describe.each(["update", "delete"] as const)("%s failures", (operation) => {
    function call(url = eventUrl) {
      return operation === "update"
        ? client.updateEvent(calendarUrl, url, { summary: "Updated" })
        : client.deleteEvent(calendarUrl, url);
    }

    it.each([
      [400, /HTTP 400/],
      [500, /HTTP 500/],
      [412, /conflict.*Read it again/],
    ])("surfaces HTTP %i without retrying", async (status, error) => {
      writeStatus = status;
      await expect(call()).rejects.toThrow(error);
      expect(writes).toHaveLength(1);
    });

    it.each([
      "https://elsewhere.example.test/home/work/event.ics",
      origin + "/home/work-other/event.ics",
      origin + "/home/work/nested/event.ics",
      origin + "/home/work/..%2Fevent.ics",
      calendarUrl,
    ])("rejects out-of-collection URL %s before REPORT", async (url) => {
      await expect(call(url)).rejects.toThrow(/selected calendar collection/);
      expect(reports).toHaveLength(0);
      expect(writes).toHaveLength(0);
    });

    it.each([undefined, 'W/"revision-1"', "unquoted"])(
      "requires a strong ETag (%s)",
      async (tag) => {
        revision = tag;
        await expect(call()).rejects.toThrow(/strong ETag/);
        expect(writes).toHaveLength(0);
      },
    );

    it.each([
      ["RRULE:FREQ=DAILY", /Recurring events/],
      ["ATTENDEE:mailto:fixture@example.test", /scheduling metadata/],
      ["ORGANIZER:mailto:fixture@example.test", /scheduling metadata/],
    ])("rejects unsupported event property %s", async (property, error) => {
      resource = fixture.replace("SUMMARY:Original", `SUMMARY:Original\r\n${property}`);
      await expect(call()).rejects.toThrow(error);
      expect(writes).toHaveLength(0);
    });
  });
});
