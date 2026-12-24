import { exportRows } from "@/admin/exportRows";
import { AdminModel, BaseModel, Model, adminInline, column } from "@/index";
import { type AsyncDriver, BaseRepository } from "tempest-db-js";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { type AdminClient, type AdminHarness, bootAdmin, decode } from "./support/admin";

class PlaceModel extends BaseModel {
  static override tablename = "place";
  name = column.varchar(40).notNull();
}

class VisitModel extends BaseModel {
  static override tablename = "visit";
  placeId = column.uuid().references("place.id");
  backupId = column.uuid().references("place.id");
  note = column.varchar(40).notNull();
  score = column.integer();
}

class TagModel extends Model {
  static override tablename = "tag";
  code = column.varchar(40).primaryKey();
}

const PLACES = 1005;
const VISITS = 1203;

let panel: AdminHarness;
let root: AdminClient;
let first: string;
let reads: number[] = [];

/** A number as text that sorts the way the number does. */
const padded = (value: number): string => String(value).padStart(4, "0");

beforeAll(async () => {
  panel = await bootAdmin({
    models: [PlaceModel, VisitModel, TagModel],
    options: { exportMaxRows: 1100 },
    configure: (site) => {
      site.register(
        new AdminModel({
          model: PlaceModel,
          searchFields: ["name"],
          inlines: [
            adminInline({ model: VisitModel, fkField: "placeId", label: "Table" }),
            adminInline({
              model: VisitModel,
              fkField: "placeId",
              label: "Formset",
              editable: true,
            }),
          ],
        }),
      );
      site.register(
        new AdminModel({
          model: VisitModel,
          listDisplay: ["note", "score"],
          listFilter: ["placeId"],
          autocompleteFields: ["backupId"],
        }),
      );
      site.register(new AdminModel({ model: TagModel, identityField: "code" }));
    },
  });
  root = await panel.signIn();
  const places = await panel.rows(PlaceModel).createMany(
    Array.from({ length: PLACES }, (_, index) => ({
      name: `place ${padded(PLACES - index)}`,
    })),
  );
  first = String(places.at(-1)?.id);
  await panel.rows(VisitModel).createMany(
    Array.from({ length: VISITS }, (_, index) => ({
      placeId: first,
      note: `note ${padded(index)}`,
      score: index % 3 === 0 ? null : index % 4,
      createdAt: new Date(Date.UTC(2026, 0, 1) + index),
    })),
  );
});

afterAll(() => panel.close());

beforeEach(() => {
  reads = [];
  const driver = Reflect.get(panel.engine, "driver") as AsyncDriver;
  const execute = driver.execute.bind(driver);
  vi.spyOn(driver, "execute").mockImplementation(async (sql, params) => {
    const result = await execute(sql, params);
    reads.push(result.rows.length);
    return result;
  });
});

afterEach(() => vi.restoreAllMocks());

/** The labels of the options of a dropdown. */
function optionsOf(html: string, name: string): string[] {
  const start = html.indexOf(`<select name="${name}"`);
  const select = html.slice(start, html.indexOf("</select>", start));
  return [...select.matchAll(/<option[^>]*>([^<]*)</g)].map((match) =>
    decode(match[1] as string),
  );
}

/** The largest number of rows one statement brought into the process. */
const largestRead = (): number => Math.max(...reads);

describe("a dropdown of related rows", () => {
  const more = "Only the first 1000 are listed.";

  it("asks the database for its rows in order, and says when there are more", async () => {
    for (const [path, name] of [
      ["/admin/m/visit/new", "placeId"],
      ["/admin/m/visit", "filter_placeId"],
    ] as const) {
      reads = [];
      const html = await root.page(path);
      const options = optionsOf(html, name);
      expect(options.slice(1, 4), path).toEqual([
        "place 0001",
        "place 0002",
        "place 0003",
      ]);
      expect(options.at(-2), path).toBe("place 1000");
      expect(options.at(-1), path).toBe(more);
      expect(html, path).toContain(`disabled>${more}<`);
      expect(largestRead(), path).toBeLessThanOrEqual(1001);
    }
  });

  it("keeps a filter whose row is not among the listed ones", async () => {
    const last = await panel.rows(PlaceModel).first({ name: "place 1005" });
    const html = await root.page(`/admin/m/visit?filter_placeId=${last?.id}`);
    expect(html).toContain(`<option value="${last?.id}" selected>`);
  });
});

describe("an autocomplete search", () => {
  it("brings only the rows it answers with, in order", async () => {
    const answer = await root.page("/admin/m/visit/autocomplete/backupId?q=place");
    const { options } = JSON.parse(answer) as { options: { label: string }[] };
    expect(options.slice(0, 2).map(({ label }) => label)).toEqual([
      "place 0001",
      "place 0002",
    ]);
    expect(largestRead()).toBeLessThanOrEqual(options.length + 1);
  });
});

describe("the children of a row", () => {
  it("are cut by the database, and still counted", async () => {
    const html = await root.page(`/admin/m/place/${first}`);
    expect(html.match(new RegExp(`\\(${VISITS}\\)`, "g"))).toHaveLength(2);
    expect(html).toContain("note 0049");
    expect(html).not.toContain("note 0050");
    expect(largestRead()).toBeLessThanOrEqual(51);
  });
});

describe("an export", () => {
  /** The notes of a CSV export, in file order. */
  async function notes(query: string): Promise<string[]> {
    const csv = await root.page(`/admin/m/visit/export.csv?${query}`);
    return csv
      .trimEnd()
      .split("\r\n")
      .slice(1)
      .map((line) => line.split(",")[0] as string);
  }

  it("goes out page by page, each row once and in order, up to the cap", async () => {
    const ascending = await notes("sort=note&dir=asc");
    expect(ascending).toEqual(
      Array.from({ length: 1100 }, (_, index) => `note ${padded(index)}`),
    );
    expect(largestRead()).toBeLessThanOrEqual(501);

    const response = await root.get("/admin/m/visit/export.json?sort=note&dir=desc");
    expect(response.headers.get("content-type")).toContain("application/json");
    const rows = (await response.json()) as { note: string }[];
    expect(rows).toHaveLength(1100);
    expect(rows[0]).toEqual({ note: "note 1202", score: 2 });
  });

  it("keeps the rows with no value in the sorted column, where the list has them", async () => {
    for (const dir of ["asc", "desc"]) {
      reads = [];
      const exported = await notes(`sort=score&dir=${dir}&q=`);
      expect(new Set(exported).size, dir).toBe(1100);
      expect(largestRead(), dir).toBeLessThanOrEqual(501);
      const list = await root.page(`/admin/m/visit?sort=score&dir=${dir}`);
      const scores = await root.page(`/admin/m/visit/export.csv?sort=score&dir=${dir}`);
      const top = scores.split("\r\n")[1]?.split(",")[1];
      expect(list, dir).toContain(`<td>${top}</td>`);
      const column = scores
        .trimEnd()
        .split("\r\n")
        .slice(1)
        .map((line) => line.split(",")[1] as string);
      const sorted = [...column].sort();
      expect(column, dir).toEqual(dir === "asc" ? sorted : sorted.reverse());
    }
  });

  it("follows how each database places and compares the sorted values", async () => {
    class ReadingModel extends BaseModel {
      static override tablename = "reading";
      level = column.integer();
      ratio = column.real().notNull();
    }

    /** What an export asks a database for: page sizes, and which nulls first. */
    async function asked(dialectName: string, orderBy: string): Promise<unknown[]> {
      const calls: unknown[] = [];
      const admin = new AdminModel({ model: ReadingModel });
      vi.spyOn(admin, "repository").mockReturnValue({
        cursorPaginate: async (filter: { limit: number; orderBy?: string }) => {
          calls.push([filter.limit, filter.orderBy ?? "nulls"]);
          return { items: [], nextCursor: null };
        },
      } as never);
      const query = { where: undefined, orderBy, ascending: true };
      for await (const rows of exportRows(admin, { dialectName } as never, query, 5000)) {
        calls.push(rows);
      }
      return calls;
    }

    expect(await asked("sqlite", "level")).toEqual([
      [500, "nulls"],
      [500, "level"],
    ]);
    expect(await asked("mysql", "level")).toEqual([
      [500, "nulls"],
      [500, "level"],
    ]);
    expect(await asked("postgresql", "level")).toEqual([
      [500, "level"],
      [500, "nulls"],
    ]);
    expect(await asked("postgresql", "ratio")).toEqual([[500, "ratio"]]);
    expect(await asked("mysql", "ratio")).toEqual([[5000, "ratio"]]);
  });

  it("is still a document when there is nothing in it", async () => {
    expect(await root.page("/admin/m/tag/export.csv")).toBe("code\r\n");
    expect(await root.page("/admin/m/tag/export.json")).toBe("[]");
  });

  it("does not pass for complete when a page fails", async () => {
    const paginate = BaseRepository.prototype.cursorPaginate;
    let calls = 0;
    vi.spyOn(BaseRepository.prototype, "cursorPaginate").mockImplementation(function (
      this: BaseRepository<typeof VisitModel>,
      filter,
    ) {
      calls += 1;
      if (calls > 1) return Promise.reject(new Error("the database went away"));
      return paginate.call(this, filter);
    } as typeof paginate);
    const download = async (): Promise<string> =>
      (await root.get("/admin/m/visit/export.csv?sort=note")).text();
    await expect(download()).rejects.toThrow();

    vi.spyOn(BaseRepository.prototype, "cursorPaginate").mockRejectedValue(
      new Error("the database is away"),
    );
    expect((await root.get("/admin/m/visit/export.csv?sort=note")).status).toBe(500);
  });
});
