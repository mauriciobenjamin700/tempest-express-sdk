import {
  AdminModel,
  BaseModel,
  type SaveOptions,
  type UploadResult,
  type UploadStorage,
  column,
} from "@/index";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type AdminClient,
  type AdminHarness,
  bootAdmin,
  controls,
  errorsOn,
} from "./support/admin";

class ContractModel extends BaseModel {
  static override tablename = "contract";
  title = column.varchar(40).notNull().unique();
  body = column.text();
  scan = column.varchar(255).notNull();
  photo = column.varchar(255);
  signature = column.varchar(255);
}

/** A storage that can be told to fail on a field. */
class MemoryStorage implements UploadStorage {
  readonly files = new Map<string, Uint8Array>();
  failOn: string | null = null;

  async save(
    key: string,
    data: Uint8Array,
    options: SaveOptions = {},
  ): Promise<UploadResult> {
    if (this.failOn !== null && key.includes(this.failOn)) throw new Error("disk full");
    this.files.set(key, data);
    return {
      key,
      url: this.url(key),
      size: data.byteLength,
      ...(options.contentType === undefined ? {} : { contentType: options.contentType }),
    };
  }

  async read(key: string): Promise<Buffer> {
    return Buffer.from(this.files.get(key) ?? []);
  }

  async delete(key: string): Promise<void> {
    this.files.delete(key);
  }

  url(key: string): string {
    return `/media/${key}`;
  }
}

const storage = new MemoryStorage();
const NEW = "/admin/m/contract/new";
const LIMIT = 3 * 1024 * 1024;
let panel: AdminHarness;
let root: AdminClient;

const file = (name = "scan.pdf", size = 4): File =>
  new File([new Uint8Array(size).fill(65)], name);

beforeAll(async () => {
  panel = await bootAdmin({
    models: [ContractModel],
    options: { maxUploadBytes: LIMIT },
    configure: (site) => {
      site.register(
        new AdminModel({
          model: ContractModel,
          uploadFields: ["scan", "photo", "signature"],
          uploadStorage: storage,
          readonlyFields: ["signature"],
        }),
      );
    },
  });
  root = await panel.signIn();
});

afterAll(() => panel.close());

beforeEach(async () => {
  storage.files.clear();
  storage.failOn = null;
  await panel.rows(ContractModel).delete({ isActive: { in: [true, false] } });
});

/** Create a contract holding a stored file. */
async function contract(title: string): Promise<string> {
  const { id } = await panel
    .rows(ContractModel)
    .create({ title, scan: "contract/old.pdf" });
  return id;
}

describe("a request that fails leaves no file behind", () => {
  it("when the form does not validate", async () => {
    const created = await root.upload(NEW, { title: "", scan: file() });
    expect(created.status).toBe(400);
    const edited = await root.upload(`/admin/m/contract/${await contract("a")}/edit`, {
      title: "",
      scan: file(),
    });
    expect(edited.status).toBe(400);
    const incomplete = await root.upload(NEW, { title: "b", photo: file() });
    expect(incomplete.status).toBe(400);
    expect(errorsOn(await incomplete.text())).toContain("This field is required.");
    expect(storage.files.size).toBe(0);
  });

  it("when the database refuses the row", async () => {
    await contract("taken");
    const id = await contract("other");
    for (const path of [NEW, `/admin/m/contract/${id}/edit`]) {
      const response = await root.upload(path, { title: "taken", scan: file() });
      expect(response.status, path).toBe(400);
      expect(storage.files.size, path).toBe(0);
    }
  });

  it("when the row is not there", async () => {
    const response = await root.upload("/admin/m/contract/nope/edit", {
      title: "x",
      scan: file(),
    });
    expect(response.status).toBe(404);
    expect(storage.files.size).toBe(0);
  });

  it("when another file of the same request cannot be stored", async () => {
    storage.failOn = "/photo/";
    const response = await root.upload(NEW, {
      title: "half",
      scan: file(),
      photo: file("photo.png"),
    });
    expect(response.status).toBe(500);
    expect(storage.files.size).toBe(0);
    expect(await panel.rows(ContractModel).first({ title: "half" })).toBeNull();
  });
});

describe("a request that succeeds", () => {
  it("stores the file and saves its key", async () => {
    const response = await root.upload(NEW, { title: "ok", scan: file("a.b.PDF") });
    expect(response.status).toBe(302);
    const row = await panel.rows(ContractModel).first({ title: "ok" });
    expect([...storage.files.keys()]).toEqual([row.scan]);
    expect(row.scan).toMatch(/^contract\/scan\/[\w-]+\.PDF$/);
  });

  it("does not take the rest of a strange file name for an extension", async () => {
    await root.upload(NEW, { title: "odd", scan: file("a.b c?#d") });
    const row = await panel.rows(ContractModel).first({ title: "odd" });
    expect(row.scan).toMatch(/^contract\/scan\/[\w-]+$/);
  });

  it("does not write an upload column that is read-only", async () => {
    await root.upload(NEW, { title: "ro", scan: file(), signature: file() });
    const row = await panel.rows(ContractModel).first({ title: "ro" });
    expect(row.signature).toBeNull();
    expect(storage.files.size).toBe(1);
  });

  it("does not ask for the file again to edit another field", async () => {
    const id = await contract("keep");
    const path = `/admin/m/contract/${id}/edit`;
    const html = await root.page(path);
    expect(html).toContain("Current: contract/old.pdf");
    expect(controls(html).scan?.attributes).not.toHaveProperty("required");
    expect(controls(await root.page(NEW)).scan?.attributes).toHaveProperty("required");

    expect((await root.upload(path, { title: "kept" })).status).toBe(302);
    expect(await panel.rows(ContractModel).first({ id })).toMatchObject({
      title: "kept",
      scan: "contract/old.pdf",
    });
  });
});

describe("a submission over the limit", () => {
  it("keeps a long text whole, up to the same limit as a file", async () => {
    const body = "x".repeat(1_500_000);
    await root.upload(NEW, { title: "long", body, scan: file() });
    const row = await panel.rows(ContractModel).first({ title: "long" });
    expect(row.body).toHaveLength(body.length);
  });

  it("refuses a longer text instead of cutting it", async () => {
    const response = await root.upload(NEW, {
      title: "longer",
      body: "x".repeat(LIMIT + 1),
      scan: file(),
    });
    expect(response.status).toBe(400);
    expect(errorsOn(await response.text())).toEqual([
      "The text in “body” is larger than the 3 MB limit.",
    ]);
    expect(await panel.rows(ContractModel).first({ title: "longer" })).toBeNull();
  });

  it("shows the stored row again after a file that is too large", async () => {
    const id = await contract("stored");
    const response = await root.upload(`/admin/m/contract/${id}/edit`, {
      title: "typed",
      scan: file("big.pdf", LIMIT + 1),
    });
    expect(response.status).toBe(400);
    const html = await response.text();
    expect(errorsOn(html)).toEqual(["The file is larger than the 3 MB limit."]);
    expect(controls(html).title?.value).toBe("stored");
    expect(controls(html).isActive?.attributes).toHaveProperty("checked");
  });
});
