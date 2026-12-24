import {
  AdminModel,
  BaseModel,
  buildFormFields,
  column,
  formatFieldValue,
  parseFormBody,
} from "@/index";
import { sql } from "tempest-db-js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  type AdminClient,
  type AdminHarness,
  bootAdmin,
  controls,
  errorsOn,
} from "./support/admin";

class EventModel extends BaseModel {
  static override tablename = "event";
  title = column.varchar(80).notNull();
  startsAt = column.datetime();
  loggedAt = column.timestamp();
  day = column.date();
  hour = column.time();
  reviewed = column.boolean();
  notes = column.text();
  meta = column.json();
  badge = column.blob();
  priority = column.enum("low", "high").notNull().default("low");
  label = column.varchar(40).notNull().default("");
  openedAt = column.datetime().notNull().default(sql.now());
}

class TaggedModel extends BaseModel {
  static override tablename = "tagged";
  tags = column.array(column.varchar(20));
}

const FIELDS = {
  title: "Launch",
  startsAt: new Date("2026-03-01T10:20:45.123Z"),
  loggedAt: new Date("2026-03-01T23:59:59.999Z"),
  day: new Date("2026-03-01T00:00:00.000Z"),
  hour: "10:20:30",
  reviewed: null,
  notes: "\n  first\r\nsecond  ",
  meta: { a: [1, "x"] },
  badge: new Uint8Array([0, 1, 250]),
  priority: "high",
  label: "",
};

let panel: AdminHarness;
let root: AdminClient;

beforeAll(async () => {
  vi.stubEnv("TZ", "America/Sao_Paulo");
  panel = await bootAdmin({
    models: [EventModel],
    configure: (site) => {
      site.register(new AdminModel({ model: EventModel, canImport: true }));
    },
  });
  root = await panel.signIn();
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await panel.close();
});

describe("saving a form that was not touched", () => {
  it("runs where local time is not UTC", () => {
    expect(new Date("2026-03-01T00:00:00Z").getTimezoneOffset()).toBe(180);
  });

  it("changes nothing in the row, save after save", async () => {
    const events = panel.rows(EventModel);
    const { id } = await events.create(FIELDS);
    const before = await events.first({ id });
    for (let save = 0; save < 3; save += 1) {
      const response = await root.resubmit(`/admin/m/event/${id}/edit`);
      expect(response.headers.get("location")).toBe(`/admin/m/event/${id}?ok=updated`);
    }
    expect(await events.first({ id })).toEqual(before);
  });

  it("writes only the field that changed", async () => {
    const events = panel.rows(EventModel);
    const { id } = await events.create(FIELDS);
    const before = await events.first({ id });
    await root.resubmit(`/admin/m/event/${id}/edit`, { title: "Renamed" });
    expect(await events.first({ id })).toEqual({
      ...before,
      title: "Renamed",
      updatedAt: expect.any(Date),
    });
  });

  it("says the time is in UTC, and reads it back in UTC", async () => {
    const events = panel.rows(EventModel);
    const { id } = await events.create(FIELDS);
    const html = await root.page(`/admin/m/event/${id}/edit`);
    expect(html).toContain("<span>Starts At (UTC)</span>");
    expect(html).toContain("<span>Logged At (UTC)</span>");
    expect(html).toContain("<span>Day</span>");
    expect(controls(html).startsAt?.value).toBe("2026-03-01T10:20");

    await root.resubmit(`/admin/m/event/${id}/edit`, {
      startsAt: "2026-07-04T08:30",
      loggedAt: "2026-07-04T08:30:15",
      day: "2026-07-04",
      hour: "23:59",
    });
    const row = await events.first({ id });
    expect(row.startsAt.toISOString()).toBe("2026-07-04T08:30:00.000Z");
    expect(row.loggedAt.toISOString()).toBe("2026-07-04T08:30:15.000Z");
    expect(row.day.toISOString()).toBe("2026-07-04T00:00:00.000Z");
    expect(row.hour).toBe("23:59");
  });
});

describe("reading a moment", () => {
  /** Parse one text as the `startsAt` of a new event. */
  function moment(text: string): unknown {
    const parsed = parseFormBody(new AdminModel({ model: EventModel }), {
      title: "x",
      startsAt: text,
    });
    return parsed.errors.startsAt ?? (parsed.data.startsAt as Date).toISOString();
  }

  it("takes a text with no zone as UTC, and respects one that has it", () => {
    expect(moment("2026-03-01")).toBe("2026-03-01T00:00:00.000Z");
    expect(moment("2026-03-01 10:20")).toBe("2026-03-01T10:20:00.000Z");
    expect(moment("2026-03-01T10:20:45.123")).toBe("2026-03-01T10:20:45.123Z");
    expect(moment("3/1/2026 10:20")).toBe("2026-03-01T10:20:00.000Z");
    expect(moment("2026-03-01T10:20:00Z")).toBe("2026-03-01T10:20:00.000Z");
    expect(moment("2026-03-01T10:20:00-03:00")).toBe("2026-03-01T13:20:00.000Z");
    expect(moment("2026-03-01 10:20:45+00")).toBe("2026-03-01T10:20:45.000Z");
    expect(moment("Sun, 01 Mar 2026 10:20:00 GMT")).toBe("2026-03-01T10:20:00.000Z");
  });

  it("refuses what is not a date, a day that does not exist included", () => {
    expect(moment("soon")).toBe("Enter a valid date.");
    expect(moment("2026-02-31")).toBe("Enter a valid date.");
    expect(moment("2026-02-31T10:00")).toBe("Enter a valid date.");
  });

  it("does not break on a stored value that is not a date", () => {
    expect(formatFieldValue("datetime", new Date(Number.NaN))).toBe("");
  });
});

describe("a form sent back with an error", () => {
  it("keeps an unticked checkbox unticked", async () => {
    const path = "/admin/m/event/new";
    const rejected = await root.resubmit(path, {
      title: "x",
      meta: "{bad",
      isActive: null,
      reviewed: "true",
    });
    expect(rejected.status).toBe(400);
    const again = controls(await rejected.text());
    expect(again.isActive?.attributes).not.toHaveProperty("checked");
    expect(again.reviewed?.attributes).toHaveProperty("checked");
  });

  it("shows what was typed, character by character", async () => {
    const events = panel.rows(EventModel);
    const { id } = await events.create(FIELDS);
    const typed = { title: "x", meta: '{"a": ', startsAt: "tomorrow", notes: "<b> & co" };
    const rejected = await root.resubmit(`/admin/m/event/${id}/edit`, typed);
    expect(rejected.status).toBe(400);
    const html = await rejected.text();
    const again = controls(html);
    for (const [name, value] of Object.entries(typed)) {
      expect(again[name]?.value, name).toBe(value);
    }
    expect(errorsOn(html)).toEqual([
      "Please fix the highlighted fields.",
      "Enter a valid date.",
      "Enter valid JSON.",
    ]);
  });
});

describe("JSON, array and binary fields", () => {
  const admin = new AdminModel({ model: EventModel });

  it("shows a stored JSON string quoted, so the next save reads the same string", () => {
    const field = buildFormFields(admin, { values: { meta: "hello" } }).find(
      ({ name }) => name === "meta",
    );
    expect(field?.value).toBe('"hello"');
    expect(parseFormBody(admin, { title: "x", meta: '"hello"' }).data.meta).toBe("hello");
  });

  it("reads every JSON value back after saving it", async () => {
    const events = panel.rows(EventModel);
    for (const typed of ['"hello"', '"123"', "123", "true", '{"a": "b"}', "[1, null]"]) {
      const { id } = await events.create({ ...FIELDS, meta: null });
      const path = `/admin/m/event/${id}/edit`;
      expect((await root.resubmit(path, { meta: typed })).status, typed).toBe(302);
      expect((await events.getById(id)).meta, typed).toEqual(JSON.parse(typed));
    }
  });

  it("edits a list as JSON and refuses what is not one", () => {
    const tagged = new AdminModel({ model: TaggedModel });
    const stored = { tags: ["a,b", "c"] };
    const field = buildFormFields(tagged, { values: stored, editing: true }).find(
      ({ name }) => name === "tags",
    );
    expect(field).toMatchObject({ name: "tags", widget: "json" });
    expect(JSON.parse(field?.value ?? "")).toEqual(["a,b", "c"]);
    expect(
      parseFormBody(tagged, { tags: field?.value }, { current: stored }).data,
    ).not.toHaveProperty("tags");
    expect(parseFormBody(tagged, { tags: '["d"]' }).data.tags).toEqual(["d"]);
    for (const text of ["d, e", '"d"', "{}"]) {
      expect(parseFormBody(tagged, { tags: text }).errors, text).toHaveProperty("tags");
    }
  });

  it("edits bytes as base64", async () => {
    const events = panel.rows(EventModel);
    const { id } = await events.create(FIELDS);
    const path = `/admin/m/event/${id}/edit`;
    expect(controls(await root.page(path)).badge?.value).toBe("AAH6");
    expect((await root.resubmit(path, { badge: "not base64!" })).status).toBe(400);
    await root.resubmit(path, { badge: "/w==" });
    expect([...(await events.first({ id })).badge]).toEqual([255]);
  });
});

describe("an empty field on a column that cannot be NULL", () => {
  it("lets the database fill in a default the form could not show", async () => {
    const response = await root.resubmit("/admin/m/event/new", { title: "Blank" });
    expect(response.status).toBe(302);
    const row = await panel.rows(EventModel).first({ title: "Blank" });
    expect(row).toMatchObject({ priority: "low", label: "", isActive: true });
    expect(row.openedAt).toBeInstanceOf(Date);
  });

  it("asks for a value when a shown default, or a stored value, was cleared", async () => {
    const create = await root.resubmit("/admin/m/event/new", {
      title: "Cleared",
      priority: "",
    });
    expect(create.status).toBe(400);
    expect(errorsOn(await create.text())).toContain("This field is required.");

    const events = panel.rows(EventModel);
    const { id } = await events.create({ ...FIELDS, label: "tag" });
    const path = `/admin/m/event/${id}/edit`;
    const edit = await root.resubmit(path, { openedAt: "" });
    expect(edit.status).toBe(400);
    expect(errorsOn(await edit.text())).toContain("This field is required.");
    expect((await root.resubmit(path, { label: "" })).status).toBe(302);
    expect((await events.first({ id })).label).toBe("");
  });
});

describe("importing a file that lacks a column, or leaves it blank", () => {
  /** Import a CSV document and return the result page. */
  async function load(csv: string): Promise<string> {
    const response = await root.upload("/admin/m/event/import", {
      file: new File([csv], "events.csv", { type: "text/csv" }),
    });
    return response.text();
  }

  it("keeps the defaults instead of writing false over them", async () => {
    await load("title,isActive,priority,openedAt\nWithout,,,\n");
    await load("title\nBare\n");
    for (const title of ["Without", "Bare"]) {
      expect(await panel.rows(EventModel).first({ title })).toMatchObject({
        isActive: true,
        reviewed: null,
        priority: "low",
        label: "",
        openedAt: expect.any(Date),
      });
    }
  });

  it("reads yes and no, and refuses a word that is neither", async () => {
    const page = await load("title,isActive,reviewed\nYes,no,YES\nNo,talvez,1\n");
    expect(await panel.rows(EventModel).first({ title: "Yes" })).toMatchObject({
      isActive: false,
      reviewed: true,
    });
    expect(await panel.rows(EventModel).first({ title: "No" })).toBeNull();
    expect(page).toContain("isActive: Enter true or false.");
  });

  it("reads a date without a zone as UTC", async () => {
    await load("title,startsAt\nDated,2026-03-01 10:20\n");
    const row = await panel.rows(EventModel).first({ title: "Dated" });
    expect(row.startsAt.toISOString()).toBe("2026-03-01T10:20:00.000Z");
  });
});
