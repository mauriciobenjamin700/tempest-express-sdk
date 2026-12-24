import {
  type AdminAccessPolicy,
  AdminModel,
  AdminPermission,
  BaseModel,
  adminInline,
  column,
  groupInlineSubmission,
} from "@/index";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type AdminClient,
  type AdminHarness,
  bootAdmin,
  controls,
  errorsOn,
} from "./support/admin";

class OrderModel extends BaseModel {
  static override tablename = "sales_order";
  reference = column.varchar(40).notNull();
}

class ItemModel extends BaseModel {
  static override tablename = "order_item";
  orderId = column.uuid().notNull().references("sales_order.id");
  sku = column.varchar(40).notNull();
  size = column.enum("s", "m").notNull();
  shippedAt = column.datetime();
}

class NoteModel extends BaseModel {
  static override tablename = "order_note";
  orderId = column.uuid().notNull().references("sales_order.id");
  body = column.text();
}

class SalaryModel extends BaseModel {
  static override tablename = "salary";
  orderId = column.uuid().references("sales_order.id");
  title = column.varchar(80).notNull();
}

class LinkModel extends BaseModel {
  static override tablename = "link";
  salaryId = column.uuid().references("salary.id");
  backupId = column.uuid().references("salary.id");
}

class HistoryModel extends BaseModel {
  static override tablename = "history";
  entity = column.varchar(80).notNull();
  entityId = column.varchar(80).notNull();
  action = column.varchar(20).notNull();
  actor = column.varchar(80);
  changes = column.json();
}

class AccountModel extends BaseModel {
  static override tablename = "account";
  orderId = column.uuid().references("sales_order.id");
  email = column.varchar(80).notNull();
  hashedPassword = column.varchar(80);
}

class TransferModel extends BaseModel {
  static override tablename = "transfer";
  fromId = column.uuid().references("sales_order.id");
  toId = column.uuid().references("sales_order.id");
  memo = column.varchar(80).notNull();
}

class RateModel extends BaseModel {
  static override tablename = "rate";
  code = column.varchar(40).notNull().unique();
  orderId = column.uuid().references("sales_order.id");
  label = column.varchar(40).notNull();
}

const SECRET = "CEO-SECRET";
let denied: Partial<Record<string, readonly string[]>> = {};
const accessPolicy: AdminAccessPolicy = (_user, admin, action) =>
  !(denied[admin.model.tablename] ?? []).includes(action);

let panel: AdminHarness;
let root: AdminClient;
let orderId: string;
let salaryId: string;
let linkId: string;

beforeAll(async () => {
  panel = await bootAdmin({
    models: [
      OrderModel,
      ItemModel,
      NoteModel,
      SalaryModel,
      LinkModel,
      HistoryModel,
      AccountModel,
      TransferModel,
      RateModel,
    ],
    options: { accessPolicy },
    configure: (site) => {
      site.register(
        new AdminModel({
          model: OrderModel,
          auditModel: HistoryModel,
          inlines: [
            adminInline({
              model: ItemModel,
              fkField: "orderId",
              editable: true,
              canDelete: true,
            }),
            adminInline({ model: NoteModel, fkField: "orderId", editable: true }),
            adminInline({ model: SalaryModel, fkField: "orderId" }),
            adminInline({ model: AccountModel, fkField: "orderId" }),
            adminInline({
              model: TransferModel,
              fkField: "fromId",
              label: "Sent",
              editable: true,
            }),
            adminInline({
              model: TransferModel,
              fkField: "toId",
              label: "Received",
              editable: true,
            }),
            adminInline({
              model: RateModel,
              fkField: "orderId",
              editable: true,
              canDelete: true,
            }),
          ],
        }),
      );
      site.register(new AdminModel({ model: ItemModel }));
      site.register(new AdminModel({ model: NoteModel }));
      site.register(new AdminModel({ model: TransferModel }));
      site.register(new AdminModel({ model: RateModel, identityField: "code" }));
      site.register(new AdminModel({ model: HistoryModel }));
      site.register(
        new AdminModel({ model: SalaryModel, slug: "wages", searchFields: ["title"] }),
      );
      site.register(
        new AdminModel({
          model: LinkModel,
          listFilter: ["salaryId"],
          autocompleteFields: ["salaryId"],
        }),
      );
    },
  });
  root = await panel.signIn();
  orderId = (await panel.rows(OrderModel).create({ reference: "ORD-1" })).id;
  salaryId = (await panel.rows(SalaryModel).create({ title: SECRET, orderId })).id;
  linkId = (await panel.rows(LinkModel).create({ salaryId, backupId: salaryId })).id;
  await panel.rows(AccountModel).create({
    orderId,
    email: "shown@example.com",
    hashedPassword: "$2b$04$hash",
  });
  await panel.rows(HistoryModel).create({
    entity: "OrderModel",
    entityId: orderId,
    action: "timeline-entry",
    actor: null,
    changes: {
      reference: { before: "a", after: "b" },
      hashedPassword: { before: "$2b$04$old", after: "$2b$04$new" },
    },
  });
});

afterAll(() => panel.close());

beforeEach(async () => {
  denied = {};
  await panel.rows(ItemModel).delete({ orderId });
});

/** Create an item of the order. */
async function item(sku: string): Promise<string> {
  return (await panel.rows(ItemModel).create({ orderId, sku, size: "s" })).id;
}

/** The items of the order, by SKU. */
async function skus(): Promise<string[]> {
  const rows = (await panel.rows(ItemModel).list({ orderId })) as { sku: string }[];
  return rows.map(({ sku }) => sku).sort();
}

const order = (): string => `/admin/m/sales_order/${orderId}`;
const formset = (child: string): string => `${order()}/inlines/${child}`;

/** Post the controls of one formset as the page renders them, plus changes. */
async function save(
  child: string,
  changes: Record<string, string | null> = {},
): Promise<Response> {
  const html = await root.page(order());
  const start = html.indexOf(`/inlines/${child}`);
  const form = html.slice(start, html.indexOf("</form>", start));
  const action = `${order()}${html.slice(start, html.indexOf('"', start))}`;
  const fields: Record<string, string> = {};
  for (const [name, control] of Object.entries(controls(form))) {
    const { type, checked } = control.attributes;
    if (type === "checkbox" && checked === undefined) continue;
    fields[name] = control.value;
  }
  for (const [name, value] of Object.entries(changes)) {
    if (value === null) delete fields[name];
    else fields[name] = value;
  }
  return root.post(action, fields);
}

describe("a related model the operator may not view", () => {
  beforeEach(() => {
    denied = { salary: [AdminPermission.VIEW] };
  });

  it("shows its rows nowhere", async () => {
    for (const path of [
      order(),
      `/admin/m/link/${linkId}/edit`,
      "/admin/m/link/new",
      "/admin/m/link",
      "/admin/m/link/autocomplete/salaryId?q=ceo",
    ]) {
      const response = await root.get(path);
      expect(response.status, path).toBe(200);
      expect(await response.text(), path).not.toContain(SECRET);
    }
  });

  it("falls back to a plain identity field, which still saves", async () => {
    const path = `/admin/m/link/${linkId}/edit`;
    const fields = controls(await root.page(path));
    for (const name of ["salaryId", "backupId"]) {
      expect(fields[name]?.attributes.type, name).toBe("text");
      expect(fields[name]?.value, name).toBe(salaryId);
    }
    expect((await root.resubmit(path, { salaryId: "" })).status).toBe(302);
    expect(await panel.rows(LinkModel).first({ id: linkId })).toMatchObject({
      salaryId: null,
      backupId: salaryId,
    });
    await panel.rows(LinkModel).update({ id: linkId }, { salaryId });
  });

  it("shows them again to an operator who may", async () => {
    denied = {};
    for (const path of [
      order(),
      `/admin/m/link/${linkId}/edit`,
      "/admin/m/link",
      "/admin/m/link/autocomplete/salaryId?q=ceo",
    ]) {
      expect(await root.page(path), path).toContain(SECRET);
    }
  });

  it("hides the audit timeline when its model is registered and denied", async () => {
    expect(await root.page(order())).toContain("timeline-entry");
    denied = { history: [AdminPermission.VIEW] };
    expect(await root.page(order())).not.toContain("timeline-entry");
  });

  it("answers 404 to a formset of a child it may not view", async () => {
    denied = { order_item: [AdminPermission.VIEW] };
    const response = await root.post(formset("order_item"), {
      "row.new1.sku": "SNEAK",
      "row.new1.size": "s",
    });
    expect(response.status).toBe(404);
    expect(await skus()).toEqual([]);
  });
});

describe("password hashes", () => {
  it("are not shown by an unregistered inline, nor by the audit timeline", async () => {
    const html = await root.page(order());
    expect(html).toContain("shown@example.com");
    expect(html).toContain("reference");
    expect(html).not.toContain("$2b$04$");
    expect(html).not.toContain("hashedPassword");
  });
});

describe("what a formset may do", () => {
  it("creates only with CREATE", async () => {
    await item("OLD");
    denied = { order_item: [AdminPermission.CREATE] };
    const html = await root.page(order());
    expect(html).toContain("OLD");
    expect(html).not.toContain("row.new1.sku");

    const response = await root.post(formset("order_item"), {
      "row.new1.sku": "SNEAK",
      "row.new1.size": "s",
    });
    expect(response.status).toBe(403);
    expect(await skus()).toEqual(["OLD"]);
  });

  it("edits only with EDIT and deletes only with DELETE", async () => {
    const id = await item("KEPT");
    denied = { order_item: [AdminPermission.DELETE] };
    expect(await root.page(order())).not.toContain(`row.${id}.__delete`);
    const refused = await root.post(formset("order_item"), {
      [`row.${id}.sku`]: "KEPT",
      [`row.${id}.size`]: "s",
      [`row.${id}.__delete`]: "true",
    });
    expect(refused.status).toBe(403);

    denied = { order_item: [AdminPermission.EDIT] };
    const edit = await root.post(formset("order_item"), {
      [`row.${id}.sku`]: "CHANGED",
      [`row.${id}.size`]: "s",
    });
    expect(edit.status).toBe(404);
    expect(await skus()).toEqual(["KEPT"]);
  });
});

describe("the blank row of a formset", () => {
  it("does not stop the browser from saving the other rows", async () => {
    const id = await item("A");
    const fields = controls(await root.page(order()));
    expect(fields[`row.${id}.sku`]?.attributes).toHaveProperty("required");
    expect(fields["row.new1.sku"]?.attributes).not.toHaveProperty("required");
    expect(fields["row.new1.size"]?.options).toContain("");

    const response = await save("order_item", { [`row.${id}.sku`]: "B" });
    expect(response.status).toBe(302);
    expect(await skus()).toEqual(["B"]);
  });

  it("creates nothing when it was left as it came", async () => {
    for (let index = 0; index < 3; index += 1) {
      expect((await save("order_note")).status).toBe(302);
    }
    expect(await panel.rows(NoteModel).list({ orderId })).toEqual([]);

    expect((await save("order_note", { "row.new1.body": "typed" })).status).toBe(302);
    expect(await panel.rows(NoteModel).list({ orderId })).toHaveLength(1);
  });

  it("says what is missing once something was typed, and keeps it", async () => {
    const response = await save("order_item", { "row.new1.sku": "HALF" });
    expect(response.status).toBe(400);
    const html = await response.text();
    expect(errorsOn(html)).toContain("This field is required.");
    const fields = controls(html);
    expect(fields["row.new1.sku"]?.value).toBe("HALF");
    expect(fields["row.new2.sku"]?.value).toBe("");
    expect(await skus()).toEqual([]);
  });

  it("comes back among the rows that were fine, not instead of them", async () => {
    const kept = await item("A");
    const wrong = await item("B");
    const response = await save("order_item", {
      [`row.${kept}.sku`]: "A2",
      [`row.${wrong}.sku`]: "",
      "row.new1.size": "m",
    });
    expect(response.status).toBe(400);
    const fields = controls(await response.text());
    expect(fields[`row.${kept}.sku`]?.value).toBe("A2");
    expect(fields[`row.${wrong}.sku`]?.value).toBe("");
    expect(fields["row.new1.size"]?.value).toBe("m");
    expect((await skus()).sort()).toEqual(["A2", "B"]);
  });
});

describe("the rows of a formset", () => {
  it("come out of an untouched save as they were", async () => {
    const shippedAt = new Date("2026-03-01T10:20:45.123Z");
    await panel.rows(ItemModel).create({ orderId, sku: "A", size: "m", shippedAt });
    const before = await panel.rows(ItemModel).list({ orderId });
    expect((await save("order_item")).status).toBe(302);
    expect(await panel.rows(ItemModel).list({ orderId })).toEqual(before);
    expect(await root.page(order())).toContain("<th>Shipped At (UTC)</th>");
  });

  it("are all read, however many controls they add up to", async () => {
    const order = await panel.rows(OrderModel).create({ reference: "wide" });
    const path = `/admin/m/sales_order/${order.id}/inlines/order_item`;
    const rows = Object.fromEntries(
      Array.from({ length: 1200 }, (_, index) => [`row.new${index % 50}.c${index}`, ""]),
    );
    const response = await root.post(path, {
      ...rows,
      "row.new1.sku": "last",
      "row.new1.size": "m",
    });
    expect(response.status).toBe(302);
    expect(await panel.rows(ItemModel).first({ sku: "last" })).toMatchObject({
      orderId: order.id,
    });
  });

  it("keep an unticked box unticked after an error", async () => {
    const id = await item("A");
    const response = await save("order_item", {
      [`row.${id}.sku`]: "",
      [`row.${id}.isActive`]: null,
    });
    expect(response.status).toBe(400);
    expect(
      controls(await response.text())[`row.${id}.isActive`]?.attributes,
    ).not.toHaveProperty("checked");
  });

  it("are found by an identity that holds dots, slashes and quotes", async () => {
    const code = 'v1.2/a?b#"c"';
    await panel.rows(RateModel).create({ orderId, code, label: "old" });
    const response = await save("rate", { [`row.${code}.label`]: "new" });
    expect(response.status).toBe(302);
    expect(await panel.rows(RateModel).first({ code })).toMatchObject({ label: "new" });
  });

  it("are never taken for an added row, whatever their identity says", async () => {
    const rates = panel.rows(RateModel);
    const codes = ["new1", "id:new1", "id:x"];
    for (const code of codes) await rates.create({ orderId, code, label: "old" });
    const form = controls(await root.page(order()));
    const nameOf = (code: string): string => {
      const own = Object.keys(form).find((name) => form[name]?.value === code) ?? "";
      return own.replace(/\.code$/, "");
    };
    expect(new Set(codes.map(nameOf)).size).toBe(codes.length);

    const added = Object.keys(form).find((name) => /^row\.new\d+\.label$/.test(name));
    const saved = await save("rate", {
      ...Object.fromEntries(codes.map((code) => [`${nameOf(code)}.label`, `is ${code}`])),
      [String(added)]: "fresh",
      [String(added).replace("label", "code")]: "fresh",
    });
    expect(saved.status).toBe(302);
    for (const code of [...codes, "fresh"]) {
      const label = code === "fresh" ? "fresh" : `is ${code}`;
      expect(await rates.first({ code }), code).toMatchObject({ label });
    }

    const removed = await save("rate", { [`${nameOf("new1")}.__delete`]: "on" });
    expect(removed.status).toBe(302);
    expect(await rates.first({ code: "new1" })).toBeNull();
    expect(await rates.first({ code: "id:new1" })).not.toBeNull();
  });

  it("go to the right side when two inlines share a child model", async () => {
    const html = await root.page(order());
    expect(html).toContain("Sent");
    const actions = [...html.matchAll(/action="([^"]*\/inlines\/transfer[^"]*)"/g)].map(
      (match) => match[1] as string,
    );
    expect(actions).toHaveLength(2);
    for (const [index, action] of actions.entries()) {
      await root.post(action, { "row.new1.memo": `memo-${index}` });
    }
    const rows = panel.rows(TransferModel);
    expect(await rows.first({ memo: "memo-0" })).toMatchObject({ fromId: orderId });
    expect(await rows.first({ memo: "memo-1" })).toMatchObject({ toId: orderId });
  });
});

describe("groupInlineSubmission", () => {
  it("cannot reach a prototype", async () => {
    const response = await root.post(formset("order_item"), {
      "row.__proto__.polluted": "yes",
      "row.constructor.polluted": "yes",
      "row.x.__proto__": "yes",
    });
    expect(response.status).toBeLessThan(500);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect((Object as unknown as Record<string, unknown>).polluted).toBeUndefined();

    const { rows } = groupInlineSubmission({ "row.__proto__.polluted": "yes" });
    expect(Object.keys(rows)).toEqual(["__proto__"]);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("splits at the last dot, since an identity may hold some", () => {
    const { rows } = groupInlineSubmission({ "row.v1.2.label": "x", "row.sku": "y" });
    expect(Object.keys(rows)).toEqual(["v1.2"]);
  });
});
