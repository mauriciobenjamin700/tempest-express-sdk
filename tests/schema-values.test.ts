import {
  AsyncApiRegistry,
  BaseModel,
  BaseRepository,
  BaseService,
  baseResponseSchema,
  column,
  createApp,
  createOpenApiRegistry,
  createTestDatabase,
  defineEnum,
  generateOpenApiDocument,
  getPaginationConditions,
  loadSettings,
  makePaginationFilterSchema,
  optionalLooseBoolean,
  paginationFilterSchema,
  syncFilterSchema,
  syncPaginationSchema,
  webSocketSettingsShape,
  z,
} from "@/index";
import { afterEach, describe, expect, it } from "vitest";

const RECORD = {
  id: "11111111-1111-4111-8111-111111111111",
  isActive: true,
  createdAt: "2026-07-06T12:00:00Z",
  updatedAt: new Date("2026-07-06T12:00:00Z"),
};

describe("the dates of the SDK schemas", () => {
  it("reads a date or its text", () => {
    const record = baseResponseSchema.parse(RECORD);
    expect(record.createdAt).toEqual(new Date("2026-07-06T12:00:00Z"));
    expect(record.updatedAt).toEqual(record.createdAt);
    expect(syncFilterSchema.parse({ since: "2026-07-06T12:00:00Z" }).since).toEqual(
      record.createdAt,
    );
    expect(syncFilterSchema.parse({}).since).toBeUndefined();
  });

  it.each([null, true, "yesterday", undefined])("does not read %s as 1970", (value) => {
    const parsed = baseResponseSchema.safeParse({ ...RECORD, createdAt: value });
    expect(parsed.error?.issues.map((issue) => issue.path)).toEqual([["createdAt"]]);
  });

  it("documents them as text that is never null", () => {
    const registry = createOpenApiRegistry();
    registry.register("Page", syncPaginationSchema(baseResponseSchema));
    registry.register("Filter", syncFilterSchema);
    const document = JSON.parse(
      JSON.stringify(
        generateOpenApiDocument(registry, { info: { title: "t", version: "1" } }),
      ),
    );
    const { Page, Filter } = document.components.schemas;
    const date = {
      type: "string",
      format: "date-time",
      description: expect.any(String),
    };
    expect(Page.properties.items.items.properties).toMatchObject({
      createdAt: date,
      updatedAt: date,
    });
    expect(Page.properties.items.items.required).toContain("createdAt");
    expect(Page.properties.serverTime).toEqual(date);
    expect(Page.required).toContain("serverTime");
    expect(Filter.properties.since).toEqual(date);
    expect(Filter.required ?? []).not.toContain("since");
  });
});

describe("optionalLooseBoolean", () => {
  const filter = paginationFilterSchema.extend({ isActive: optionalLooseBoolean() });

  it.each([
    ["false", false],
    ["0", false],
    ["true", true],
    ["", undefined],
    [undefined, undefined],
  ])("reads the filter %s as %s", (text, expected) => {
    expect(filter.parse({ isActive: text }).isActive).toBe(expected);
  });
});

describe("the largest page", () => {
  it("is 1000 items, and the document says so", () => {
    expect(paginationFilterSchema.parse({ pageSize: "1000" }).pageSize).toBe(1000);
    expect(paginationFilterSchema.parse({}).pageSize).toBe(20);
    const refused = paginationFilterSchema.safeParse({ pageSize: "1001" });
    expect(refused.error?.issues).toMatchObject([
      { code: "too_big", maximum: 1000, path: ["pageSize"] },
    ]);

    const registry = createOpenApiRegistry();
    registry.register("Filter", paginationFilterSchema);
    const document = generateOpenApiDocument(registry, {
      info: { title: "t", version: "1" },
    });
    expect(document).toMatchObject({
      components: {
        schemas: {
          Filter: {
            properties: {
              pageSize: { type: "integer", minimum: 1, maximum: 1000, default: 20 },
            },
          },
        },
      },
    });
  });

  it("is what the application chose", () => {
    const large = makePaginationFilterSchema({ maxPageSize: 5000 });
    expect(large.parse({ pageSize: "5000" }).pageSize).toBe(5000);
    expect(large.safeParse({ pageSize: "5001" }).success).toBe(false);
    const small = makePaginationFilterSchema({ maxPageSize: 10 });
    expect(small.parse({}).pageSize).toBe(10);
    const extended = large.extend({ name: z.string().optional() });
    expect(getPaginationConditions(extended.parse({ name: "Ana" }))).toEqual({
      page: 1,
      pageSize: 20,
      ascending: true,
    });
  });
});

describe("ordering by a column that does not exist", () => {
  class CityModel extends BaseModel {
    static override tablename = "city";
    name = column.text().notNull();
  }
  const db = createTestDatabase([CityModel]);
  const service = new BaseService(
    new BaseRepository(CityModel, db.session()),
    (city) => city.name,
  );
  const closing: Array<() => void> = [];
  afterEach(() => {
    for (const close of closing.splice(0)) close();
  });

  it.each(["nope", "constructor", "", "name; DROP TABLE city"])(
    "is a mistake of the client: %s",
    async (orderBy) => {
      const app = await createApp({
        configure: (router) => {
          router.get("/cities", async (_req, res) => {
            res.json(await service.paginate({ orderBy: orderBy as "name" }));
          });
        },
      });
      const server = app.listen(0, "127.0.0.1");
      closing.push(() => server.close());
      await new Promise((resolve) => server.once("listening", resolve));
      const { port } = server.address() as { port: number };
      const response = await fetch(`http://127.0.0.1:${port}/cities`);
      expect(response.status).toBe(422);
      expect(await response.json()).toMatchObject({
        code: "VALIDATION_ERROR",
        details: { issues: [{ path: ["orderBy"] }] },
      });
    },
  );

  it("is up to a repository with orderings of its own", async () => {
    class RankedRepository extends BaseRepository<typeof CityModel> {
      override async paginate(
        filter: Parameters<BaseRepository<typeof CityModel>["paginate"]>[0] = {},
      ) {
        const { orderBy, ...rest } = filter;
        return super.paginate({ ...rest, orderBy: orderBy === "id" ? "id" : "name" });
      }
    }
    const ranked = new BaseService(
      new RankedRepository(CityModel, db.session()),
      (city) => city.name,
    );
    const page = await ranked.paginate({ orderBy: "popularity" as "name" });
    expect(page.items).toBeInstanceOf(Array);
  });

  it("still orders by the ones that do", async () => {
    await service.create({ name: "Recife" });
    await service.create({ name: "Belém" });
    const page = await service.paginate({ orderBy: "name", ascending: true });
    expect(page.items).toEqual(["Belém", "Recife"]);
    expect((await service.paginate()).total).toBe(2);
    expect((await service.paginate({ orderBy: "createdAt" })).total).toBe(2);
  });
});

describe("defineEnum", () => {
  it("does not take what every object has for a member", () => {
    const Color = defineEnum({ RED: "red" });
    for (const name of ["constructor", "toString", "__proto__"]) {
      expect(Color.hasKey(name)).toBe(false);
      expect(Color.from(name)).toBeUndefined();
      expect(Color.from(name, "red")).toBe("red");
    }
    expect(Color.from("RED")).toBe("red");
  });
});

describe("AsyncApiRegistry", () => {
  it("escapes the names inside a reference", () => {
    const registry = new AsyncApiRegistry();
    registry.registerChannel({ name: "chat/room~1", address: "/ws" });
    registry.registerMessage({
      name: "message/new",
      schema: z.object({ id: z.string() }),
    });
    registry.registerOperation({
      name: "receive",
      channel: "chat/room~1",
      direction: "serverToClient",
      messages: ["message/new"],
    });
    const document = JSON.parse(
      JSON.stringify(registry.generate({ info: { title: "t", version: "1" } })),
    );

    const resolve = (ref: string): unknown =>
      ref
        .slice(2)
        .split("/")
        .map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~"))
        .reduce((node, part) => node?.[part], document);
    const refs = [...JSON.stringify(document).matchAll(/"\$ref":"([^"]+)"/g)];
    expect(refs.length).toBeGreaterThan(3);
    for (const [, ref] of refs) expect(resolve(ref ?? ""), ref).toBeDefined();
  });
});

describe("WS_HEARTBEAT_SECONDS", () => {
  it("accepts the 0 that turns the heartbeat off", () => {
    const settings = loadSettings(z.object(webSocketSettingsShape), {
      WS_HEARTBEAT_SECONDS: "0",
    });
    expect(settings.WS_HEARTBEAT_SECONDS).toBe(0);
  });
});
