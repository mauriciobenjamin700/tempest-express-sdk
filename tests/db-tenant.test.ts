/**
 * Tenant isolation of every repository method, and a guard for the ones to come.
 */

import { RecordNotFound, TenantScopedRepository } from "@/index";
import {
  BaseRepository,
  Model,
  type WhereInput,
  column,
  createEngine,
  not,
  or,
} from "tempest-db-js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

class NoteModel extends Model {
  static override tablename = "notes";
  id = column.integer().primaryKey();
  tenantId = column.text().notNull();
  body = column.text().notNull();
  updatedAt = column.timestamp().notNull();
  deletedAt = column.timestamp();
}

type Notes = TenantScopedRepository<typeof NoteModel>;

/** Rows 1 and 3 belong to `mine`; 2 and 4 to somebody else. */
const EVERYTHING = or<WhereInput<never>>({ id: { gt: 0 } } as never) as never;

describe("TenantScopedRepository isolation", () => {
  let engine: ReturnType<typeof createEngine>;
  let mine: Notes;
  let unscoped: BaseRepository<typeof NoteModel>;
  const at = new Date("2026-01-15T12:00:00Z");

  beforeEach(async () => {
    engine = createEngine("sqlite://:memory:");
    const session = engine.session();
    await session
      .raw(
        "CREATE TABLE notes (id INTEGER PRIMARY KEY, tenantId TEXT NOT NULL, body TEXT NOT NULL, updatedAt TEXT NOT NULL, deletedAt TEXT)",
      )
      .rowsAffected();
    unscoped = new BaseRepository(NoteModel, session);
    await unscoped.createMany(
      [1, 2, 3, 4].map((id) => ({
        id,
        tenantId: id % 2 === 1 ? "mine" : "other",
        body: `n${id}`,
        updatedAt: at,
        deletedAt: null,
      })),
    );
    mine = new TenantScopedRepository(NoteModel, session, "mine");
  });

  afterEach(async () => {
    await engine.close();
  });

  /** What the other tenant's rows look like, to compare before and after. */
  const theirs = (): Promise<unknown> => unscoped.list({ tenantId: "other" });

  it.each<[string, (repo: Notes) => Promise<{ id: number }[]>]>([
    ["list", (repo) => repo.list(EVERYTHING)],
    ["paginate", async (repo) => (await repo.paginate({ filters: EVERYTHING })).items],
    [
      "cursorPaginate",
      async (repo) =>
        (await repo.cursorPaginate({ filters: EVERYTHING, ascending: true })).items,
    ],
    ["changesSince", async (repo) => (await repo.changesSince({})).items],
  ])("%s returns only the tenant's rows", async (_name, read) => {
    expect((await read(mine)).map((row) => row.id)).toEqual([1, 3]);
  });

  it("does not see another tenant's row through the single-row reads", async () => {
    expect(await mine.first({ id: 2 })).toBeNull();
    expect(await mine.getByIdOrNull(2)).toBeNull();
    await expect(mine.getById(2)).rejects.toBeInstanceOf(RecordNotFound);
    expect(await mine.exists({ id: 2 })).toBe(false);
    expect(await mine.existsExcluding({ body: "n2" }, 1)).toBe(false);
    expect(await mine.count(EVERYTHING)).toBe(2);
  });

  it("does not name the tenant in the error a client may read", async () => {
    await expect(mine.getById(2)).rejects.toThrow(/^(?!.*mine).*$/s);
  });

  it.each<[string, (repo: Notes) => Promise<unknown>]>([
    ["update", (repo) => repo.update(EVERYTHING, { body: "changed" })],
    ["delete", (repo) => repo.delete(not<never>({ id: 1 } as never) as never)],
    ["deleteBatch", (repo) => repo.deleteBatch([1, 2, 3, 4])],
    ["softDelete", (repo) => repo.softDelete(2).catch(() => null)],
    ["restore", (repo) => repo.restore(2).catch(() => null)],
    [
      "bulkUpsert",
      (repo) =>
        repo.bulkUpsert([{ id: 2, tenantId: "mine", body: "stolen", updatedAt: at }], {
          conflictColumns: ["id"],
        }),
    ],
    [
      "bulkInsertIgnore",
      (repo) =>
        repo.bulkInsertIgnore(
          [{ id: 2, tenantId: "mine", body: "stolen", updatedAt: at }],
          { conflictColumns: ["id"] },
        ),
    ],
  ])("%s leaves the other tenant's rows alone", async (_name, write) => {
    const before = await theirs();
    await write(mine);
    expect(await theirs()).toEqual(before);
  });

  it("stamps its own tenant on every insert, whatever the payload says", async () => {
    const forged = { id: 10, tenantId: "other", body: "a", updatedAt: at };
    expect((await mine.create(forged)).tenantId).toBe("mine");
    const [row] = await mine.createMany([{ ...forged, id: 11 }]);
    expect(row?.tenantId).toBe("mine");
  });

  it("never moves a row to another tenant", async () => {
    await mine.update({ id: 1 }, { tenantId: "other", body: "kept" });
    expect(await unscoped.getById(1)).toMatchObject({ tenantId: "mine", body: "kept" });
  });

  it("knows every method BaseRepository has", () => {
    const covered = [
      ...["list", "first", "getById", "getByIdOrNull", "exists", "existsExcluding"],
      ...["count", "paginate", "cursorPaginate", "changesSince"],
      ...["create", "createMany", "update", "delete", "deleteBatch"],
      ...["softDelete", "restore", "bulkUpsert", "bulkInsertIgnore"],
    ];
    const internal = ["constructor", "scopeFilters", "scopeWrite", "scopeRows"];
    internal.push("fire", "requireColumn", "applyUpdate", "keyAfter", "reread");
    internal.push("anyKeyOf", "read", "orderKeys", "upsertOf", "inOrderOf");
    const methods = Object.getOwnPropertyNames(BaseRepository.prototype);
    expect(methods.filter((name) => ![...covered, ...internal].includes(name))).toEqual(
      [],
    );
  });
});
