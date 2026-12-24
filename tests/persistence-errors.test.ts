/**
 * How the API answers what a repository throws because of the request: a record that is
 * not there, and a cursor no page issued.
 */

import {
  BaseUserModel,
  PasswordUtils,
  TenantScopedRepository,
  UserModelAuthBackend,
  createApp,
  cursorPaginationFilterSchema,
  decodeCursor,
  encodeCursor,
} from "@/index";
import { type TestDatabase, createTestDatabase } from "@/testing";
import { BaseRepository, Model, column } from "tempest-db-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Client, serve } from "./support/auth";

class ArticleModel extends Model {
  static override tablename = "articles";
  id = column.integer().primaryKey();
  tenantId = column.text().notNull();
  title = column.text().notNull();
}

class OperatorModel extends BaseUserModel {
  static override tablename = "operators";
}

let db: TestDatabase;
let client: Client;

beforeEach(async () => {
  db = createTestDatabase([ArticleModel, OperatorModel]);
  const articles = new BaseRepository(ArticleModel, db.session());
  await articles.createMany(
    [1, 2, 3].map((id) => ({ id, tenantId: "a", title: `t${id}` })),
  );
  const scoped = new TenantScopedRepository(ArticleModel, db.session(), "b");
  const app = await createApp({
    health: false,
    errorHandling: { logger: { log: () => undefined } },
    configure: (a) => {
      a.get("/articles/:id", async (req, res) => {
        res.json(await articles.getById(Number(req.params.id)));
      });
      a.get("/scoped/:id", async (req, res) => {
        res.json(await scoped.getById(Number(req.params.id)));
      });
      a.get("/articles", async (req, res) => {
        const { cursor, limit } = cursorPaginationFilterSchema.parse(req.query);
        res.json(await articles.cursorPaginate({ cursor: cursor ?? null, limit }));
      });
      a.get("/feed", (req, res) => {
        res.json(decodeCursor(String(req.query.cursor)));
      });
    },
  });
  client = await serve(app);
});

afterEach(async () => {
  await client.close();
  await db.close();
});

/** GET a path and read the status and the JSON body. */
async function get(path: string): Promise<{ status: number; body: unknown }> {
  const response = await fetch(`${client.base}${path}`);
  return { status: response.status, body: await response.json() };
}

describe("a record that is not there", () => {
  it.each(["/articles/99", "/scoped/1"])("answers 404 for %s", async (path) => {
    expect(await get(path)).toEqual({
      status: 404,
      body: { detail: "Resource not found", code: "NOT_FOUND", details: {} },
    });
  });

  it("still returns the ones that are", async () => {
    expect(await get("/articles/1")).toMatchObject({ status: 200, body: { id: 1 } });
  });
});

describe("a cursor that no page issued", () => {
  const refusal = {
    status: 422,
    body: {
      detail: "Invalid cursor",
      code: "VALIDATION_ERROR",
      details: { field: "cursor" },
    },
  };

  it.each(["nonsense", encodeCursor({ id: 1 }), "%00"])(
    "answers 422 for %s through a repository",
    async (cursor) => {
      expect(await get(`/articles?cursor=${cursor}`)).toEqual(refusal);
    },
  );

  it.each(["nonsense", Buffer.from("[1]").toString("base64url")])(
    "answers 422 for %s through decodeCursor",
    async (cursor) => {
      expect(await get(`/feed?cursor=${cursor}`)).toEqual(refusal);
    },
  );

  it("follows the ones it issued", async () => {
    const first = await get("/articles?limit=2");
    const { nextCursor } = first.body as { nextCursor: string };
    expect(await get(`/articles?limit=2&cursor=${nextCursor}`)).toMatchObject({
      status: 200,
      body: { items: [{ id: 1 }], nextCursor: null },
    });
  });
});

describe("UserModelAuthBackend.authenticate", () => {
  it("compares a password whether or not the account may enter", async () => {
    const passwords = new PasswordUtils(4);
    const compared = vi.spyOn(passwords, "verify");
    const operators = new BaseRepository(OperatorModel, db.session());
    const hashedPassword = await passwords.hash("hunter2hunter2");
    const row = { hashedPassword, lastLoginAt: null };
    await operators.create({ ...row, email: "root@x.com", isAdmin: true });
    await operators.create({ ...row, email: "user@x.com", isAdmin: false });
    const backend = new UserModelAuthBackend(OperatorModel, { passwords });
    const enter = async (email: string, password: string): Promise<boolean> =>
      (await backend.authenticate(db.session(), email, password)) !== null;

    expect(await enter("root@x.com", "hunter2hunter2")).toBe(true);
    expect(await enter("root@x.com", "wrong-password")).toBe(false);
    expect(await enter("nobody@x.com", "hunter2hunter2")).toBe(false);
    expect(await enter("user@x.com", "hunter2hunter2")).toBe(false);
    expect(compared).toHaveBeenCalledTimes(4);
  });
});
