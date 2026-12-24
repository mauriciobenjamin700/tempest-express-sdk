import type { AddressInfo } from "node:net";
import { databaseRefusal, describeFailure } from "@/admin/databaseErrors";
import {
  AdminJsonSite,
  AdminModel,
  BaseModel,
  ConflictException,
  addLogSink,
  adminAction,
  adminInline,
  column,
  createApp,
  makeAdminJsonRouter,
  runServer,
} from "@/index";
import { QueryExecutionError } from "tempest-db-js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type AdminClient,
  type AdminHarness,
  bootAdmin,
  decode,
  errorsOn,
} from "./support/admin";

class ClientModel extends BaseModel {
  static override tablename = "client";
  email = column.varchar(80).notNull().unique();
  name = column.varchar(80);
}

class InvoiceModel extends BaseModel {
  static override tablename = "invoice";
  clientId = column.uuid().references("client.id");
  code = column.varchar(80).notNull().unique();
}

const TAKEN = "taken-value-1";
const FRESH = "fresh-value-2";

let panel: AdminHarness;
let root: AdminClient;
let clientId: string;
let records: string[] = [];
let stopLogging: () => void;

beforeAll(async () => {
  panel = await bootAdmin({
    models: [ClientModel, InvoiceModel],
    options: { sqlConsole: {} },
    configure: (site) => {
      site.register(
        new AdminModel({
          model: ClientModel,
          canImport: true,
          inlines: [
            adminInline({ model: InvoiceModel, fkField: "clientId", editable: true }),
          ],
          actions: [
            adminAction({ label: "Clone" }, async ({ repository }) => {
              await repository.create({ email: TAKEN, name: FRESH } as never);
              return null;
            }),
          ],
        }),
      );
      site.register(new AdminModel({ model: InvoiceModel }));
    },
  });
  root = await panel.signIn();
  await panel.engine.session().raw("PRAGMA foreign_keys = ON").all();
  clientId = (await panel.rows(ClientModel).create({ email: TAKEN })).id;
  await panel.rows(ClientModel).create({ email: "other" });
  await panel.rows(InvoiceModel).create({ clientId, code: TAKEN });
});

afterAll(() => panel.close());

beforeEach(() => {
  records = [];
  stopLogging = addLogSink((_level, record) => records.push(JSON.stringify(record)));
});

afterEach(() => stopLogging());

/** Check that an operator's page explains the refusal and gives nothing away. */
async function expectReadable(html: string, reason: string): Promise<void> {
  const text = decode(html);
  expect(text).toContain(reason);
  for (const leak of [
    "INSERT INTO",
    "UPDATE ",
    "DELETE FROM",
    "SQL:",
    "params:",
    "VALUES",
  ]) {
    expect(text, leak).not.toContain(leak);
  }
  expect(records.some((record) => /SQL: (INSERT|UPDATE|DELETE)/.test(record))).toBe(true);
}

describe("a write the database refuses", () => {
  const reason =
    "The database refused this client: UNIQUE constraint failed: client.email";

  it("is explained on the create and edit forms, and logged in full", async () => {
    const created = await root.resubmit("/admin/m/client/new", {
      email: TAKEN,
      name: FRESH,
    });
    expect(created.status).toBe(400);
    await expectReadable(await created.text(), reason);

    records = [];
    const edited = await root.resubmit(`/admin/m/client/${clientId}/edit`, {
      email: "other",
    });
    expect(edited.status).toBe(400);
    const html = await edited.text();
    await expectReadable(html, reason);
    expect(errorsOn(html).join()).not.toContain("params");
  });

  it("is explained in a formset", async () => {
    const response = await root.post(`/admin/m/client/${clientId}/inlines/invoice`, {
      "row.new1.code": TAKEN,
    });
    expect(response.status).toBe(400);
    await expectReadable(
      await response.text(),
      "The database refused this invoice: UNIQUE constraint failed: invoice.code",
    );
  });

  it("is explained by a delete, a bulk action and a custom action", async () => {
    for (const [path, fields, reason] of [
      [`/admin/m/client/${clientId}/delete`, {}, "FOREIGN KEY constraint failed"],
      [
        "/admin/m/client/bulk",
        { action: "delete", ids: clientId },
        "FOREIGN KEY constraint",
      ],
      [
        "/admin/m/client/bulk",
        { action: "custom:clone", ids: clientId },
        "Clone failed: UNIQUE constraint failed: client.email",
      ],
    ] as const) {
      records = [];
      const response = await root.post(path, fields);
      await expectReadable(
        await root.page(response.headers.get("location") as string),
        reason,
      );
    }
  });

  it("is explained row by row in the import report", async () => {
    const file = new File([`email,name\n${TAKEN},${FRESH}\n`], "c.csv", {
      type: "text/csv",
    });
    const response = await root.upload("/admin/m/client/import", { file });
    const html = await response.text();
    await expectReadable(html, "UNIQUE constraint failed: client.email");
    expect(html).not.toContain(FRESH);
  });

  it("is explained by the SQL console without repeating the statement", async () => {
    const response = await root.post("/admin/sql", { sql: "SELECT nope FROM client" });
    const [message] = errorsOn(await response.text());
    expect(message).toBe("no such column: nope");
  });
});

describe("the JSON admin", () => {
  it("answers a refused write with its reason, and logs it in full", async () => {
    const clients = panel.rows(ClientModel);
    const site = new AdminJsonSite();
    site.register({
      name: "clients",
      fields: [],
      list: async () => ({ items: [], total: 0, page: 1, pageSize: 20, pages: 1 }),
      get: (id) => clients.first({ id }),
      create: (data) => clients.create(data as never),
      update: async (id, data) => {
        await clients.update({ id }, data as never);
        return (await clients.first({ id })) as never;
      },
      remove: async (id) => {
        await clients.delete({ id });
      },
    });
    site.register({
      name: "rules",
      fields: [],
      list: async () => ({ items: [], total: 0, page: 1, pageSize: 20, pages: 1 }),
      get: async () => null,
      create: async (data) => {
        if ((data as { own?: boolean }).own)
          throw new ConflictException({ message: "Closed" });
        throw new Error("a bug");
      },
    });
    const app = await createApp({
      health: false,
      configure: (a) => {
        a.use(makeAdminJsonRouter(site));
      },
    });
    const server = await runServer(app, { host: "127.0.0.1", port: 0 });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/admin`;
    const send = async (
      method: string,
      path: string,
      body: unknown = {},
    ): Promise<{ status: number; body: Record<string, unknown> }> => {
      const response = await fetch(`${base}/${path}`, {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() } as never;
    };
    try {
      const unique =
        "The database refused this record: UNIQUE constraint failed: client.email";
      for (const [method, path, body, status, code, detail] of [
        ["POST", "clients", { email: TAKEN, name: FRESH }, 409, "CONFLICT", unique],
        ["PATCH", `clients/${clientId}`, { email: "other" }, 409, "CONFLICT", unique],
        [
          "DELETE",
          `clients/${clientId}`,
          {},
          409,
          "CONFLICT",
          "The database refused this record: FOREIGN KEY constraint failed",
        ],
        [
          "POST",
          "clients",
          { email: null },
          422,
          "VALIDATION_ERROR",
          "The database refused this record: NOT NULL constraint failed: client.email",
        ],
        ["POST", "rules", { own: true }, 409, "CONFLICT", "Closed"],
        ["POST", "rules", {}, 500, "INTERNAL_SERVER_ERROR", "Internal server error"],
      ] as const) {
        records = [];
        const answer = await send(method, path, body);
        expect(answer).toEqual({ status, body: { detail, code, details: {} } });
        const logged = records.some((record) =>
          /SQL: (INSERT|UPDATE|DELETE)/.test(record),
        );
        expect(logged, detail).toBe(path !== "rules");
      }
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});

describe("reading a driver's error", () => {
  /** A driver error, as `tempest-db-js` wraps it. */
  function failure(
    message: string,
    fields: Record<string, unknown>,
    params: readonly unknown[] = ["secret", 41],
  ): QueryExecutionError {
    const cause = Object.assign(new Error(message), fields);
    return new QueryExecutionError(cause, "INSERT INTO t VALUES ($1, $2)", params);
  }

  it("names the constraint and the columns, on PostgreSQL", () => {
    for (const [message, fields, expected, statusCode] of [
      [
        'duplicate key value violates unique constraint "t_email_key"',
        { code: "23505", detail: 'Key ("eMail", n)=(secret, 41) already exists.' },
        'duplicate key value violates unique constraint "t_email_key" (eMail, n)',
        409,
      ],
      [
        'insert or update on table "c" violates foreign key constraint "c_p_id_fkey"',
        { code: "23503", detail: 'Key (p_id)=(41) is not present in table "p".' },
        'insert or update on table "c" violates foreign key constraint "c_p_id_fkey" (p_id)',
        409,
      ],
      [
        'null value in column "eMail" of relation "p" violates not-null constraint',
        { code: "23502", detail: "Failing row contains (41, null)." },
        'null value in column "eMail" of relation "p" violates not-null constraint',
        422,
      ],
      [
        'invalid input syntax for type integer: "se"cret\n"',
        { code: "22P02" },
        "invalid input syntax for type integer",
        422,
      ],
      [
        'value "secret" is out of range for type integer',
        { code: "22003" },
        "value is out of range for type integer",
        422,
      ],
      [
        "value too long for type character varying(5)",
        { code: "22001" },
        "value too long for type character varying(5)",
        422,
      ],
    ] as const) {
      const error = failure(message, fields);
      expect(describeFailure(error)).toBe(expected);
      expect(databaseRefusal(error)).toMatchObject({ statusCode });
    }
  });

  it("drops the value MySQL quotes", () => {
    for (const [message, errno, expected, statusCode] of [
      [
        "Duplicate entry 'sec'ret' for key 't.email'",
        1062,
        "Duplicate entry for key 't.email'",
        409,
      ],
      [
        "Incorrect datetime value: 'secret' for column 'd' at row 1",
        1292,
        "Incorrect datetime value for column 'd' at row 1",
        422,
      ],
      ["Column 'email' cannot be null", 1048, "Column 'email' cannot be null", 422],
      [
        "Data too long for column 'email' at row 1",
        1406,
        "Data too long for column 'email' at row 1",
        422,
      ],
      [
        "Check constraint 't_chk_1' is violated.",
        3819,
        "Check constraint 't_chk_1' is violated.",
        422,
      ],
    ] as const) {
      const error = failure(message, { errno, code: "ER", sqlState: "23000" });
      expect(describeFailure(error)).toBe(expected);
      expect(databaseRefusal(error)).toMatchObject({ statusCode });
    }
  });

  it("points at the log when the reason quotes the statement or a parameter", () => {
    for (const [message, fields] of [
      ['syntax error at or near "VALUES"', { code: "42601" }],
      ["You have an error in your SQL syntax; … near 'INSERT INTO t'", { errno: 1064 }],
      ['near "VALUES": syntax error', { errcode: 1 }],
      ['time zone "secret" not recognized', { code: "22023" }],
      ["odd number 41 given", { code: "XX000" }],
    ] as const) {
      const error = failure(message, fields);
      expect(describeFailure(error)).toBe("the reason is in the server log");
      expect(databaseRefusal(error)).toBeNull();
    }
  });

  it("keeps the words of the application", () => {
    expect(describeFailure(new ConflictException({ message: "E-mail in use" }))).toBe(
      "E-mail in use",
    );
    expect(describeFailure(new Error("Stock is negative\nmore"))).toBe(
      "Stock is negative",
    );
    expect(describeFailure(failure("orders are closed", { code: "P0001" }))).toBe(
      "orders are closed",
    );
    expect(describeFailure("text")).toBe("text");
  });
});
