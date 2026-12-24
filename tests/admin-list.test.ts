import { AdminModel, BaseModel, adminLens, column } from "@/index";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type AdminClient,
  type AdminHarness,
  bootAdmin,
  controls,
  decode,
} from "./support/admin";

class TicketModel extends BaseModel {
  static override tablename = "ticket";
  title = column.varchar(40).notNull();
  status = column.enum("open", "closed").notNull();
  dueAt = column.datetime();
  meta = column.json();
  hashedPassword = column.varchar(40);
}

let panel: AdminHarness;
let root: AdminClient;
const LIST = "/admin/m/ticket";

beforeAll(async () => {
  panel = await bootAdmin({
    models: [TicketModel],
    configure: (site) => {
      site.register(
        new AdminModel({
          model: TicketModel,
          searchFields: ["title"],
          listFilter: ["dueAt", "status"],
          ordering: "title",
          lenses: [adminLens({ name: "Open", filters: { status: "open" } })],
        }),
      );
    },
  });
  root = await panel.signIn();
  for (const [title, status, hashedPassword] of [
    ["printer a", "open", "z"],
    ["printer b", "closed", "y"],
    ["screen c", "open", "x"],
  ]) {
    await panel.rows(TicketModel).create({
      title,
      status,
      hashedPassword,
      dueAt: new Date("2026-03-01T12:00:00Z"),
    });
  }
});

afterAll(() => panel.close());

/** The titles a list page shows, in order. */
function titles(html: string): string[] {
  return [...html.matchAll(/<td>((?:printer|screen) \w)<\/td>/g)].map(
    (match) => match[1] as string,
  );
}

/** Submit the filter form of a page the way a browser does. */
async function apply(path: string, changes: Record<string, string>): Promise<string> {
  const html = await root.page(path);
  const start = html.indexOf('<form method="get"');
  const form = html.slice(start, html.indexOf("</form>", start));
  const fields = Object.entries(controls(form)).map(
    ([name, control]) => [name, control.value] as [string, string],
  );
  return root.page(
    `${LIST}?${new URLSearchParams({ ...Object.fromEntries(fields), ...changes })}`,
  );
}

describe("the list's query string", () => {
  it("keeps the lens and the ordering when a search is applied", async () => {
    const html = await apply(`${LIST}?lens=open&sort=title&dir=desc`, { q: "r" });
    expect(titles(html)).toEqual(["screen c", "printer a"]);
    expect(html).toMatch(/tempest-admin-lens--active"[^>]*>Open</);
    expect(titles(await apply(LIST, { q: "printer" }))).toEqual([
      "printer a",
      "printer b",
    ]);
  });

  it("ignores a sort that is not a column, or that the list hides", async () => {
    for (const sort of ["constructor", "__proto__", "nope", "hashedPassword"]) {
      const response = await root.get(`${LIST}?sort=${sort}`);
      expect(response.status, sort).toBe(200);
      expect(titles(await response.text()), sort).toEqual([
        "printer a",
        "printer b",
        "screen c",
      ]);
    }
  });

  it("offers no ordering for a JSON column, which PostgreSQL cannot compare", async () => {
    const html = decode(await root.page(LIST));
    expect(html).toContain("sort=title");
    expect(html).not.toContain("sort=meta");
    expect((await root.get(`${LIST}?sort=meta`)).status).toBe(200);
  });

  it("ignores a date that is not one, and shows the field empty", async () => {
    const response = await root.get(
      `${LIST}?filter_dueAt_from=abc&filter_dueAt_to=2026-02-31`,
    );
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(titles(html)).toHaveLength(3);
    expect(controls(html).filter_dueAt_from?.value).toBe("");
    const exported = await root.get(`${LIST}/export.json?filter_dueAt_from=abc`);
    expect(await exported.json()).toHaveLength(3);
  });

  it("filters a day from its first to its last moment, in UTC", async () => {
    const on = (day: string): Promise<string> =>
      root.page(`${LIST}?filter_dueAt_from=${day}&filter_dueAt_to=${day}`);
    expect(titles(await on("2026-03-01"))).toHaveLength(3);
    expect(titles(await on("2026-03-02"))).toHaveLength(0);
  });

  it("answers a page number far beyond the last one", async () => {
    for (const page of ["99999999999999999999", "1e9", "-5", "x"]) {
      expect((await root.get(`${LIST}?page=${page}`)).status, page).toBe(200);
    }
  });

  it("shows no banner for an outcome code it does not know", async () => {
    const html = await root.page(`${LIST}?ok=constructor`);
    expect(html).not.toContain("tempest-admin-message");
  });
});
