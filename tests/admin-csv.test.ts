import { AdminModel, BaseModel, column, formatCellValue, parseCsv } from "@/index";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type AdminClient, type AdminHarness, bootAdmin, decode } from "./support/admin";

class LedgerModel extends BaseModel {
  static override tablename = "ledger";
  payee = column.varchar(120).notNull();
  notes = column.text();
  amount = column.numeric();
  delta = column.integer();
  big = column.bigInteger();
  paid = column.boolean();
  at = column.datetime();
  day = column.date();
  hour = column.time();
  meta = column.json();
  seal = column.blob();
  kind = column.enum("-in", "out");
}

const COLUMNS = [
  "payee",
  "notes",
  "amount",
  "delta",
  "big",
  "paid",
  "at",
  "day",
  "hour",
  "meta",
  "seal",
  "kind",
];

let panel: AdminHarness;
let root: AdminClient;

beforeAll(async () => {
  panel = await bootAdmin({
    models: [LedgerModel],
    configure: (site) => {
      site.register(
        new AdminModel({
          model: LedgerModel,
          canImport: true,
          listDisplay: COLUMNS,
          ordering: "payee",
        }),
      );
    },
  });
  root = await panel.signIn();
});

afterAll(() => panel.close());

beforeEach(() => panel.rows(LedgerModel).delete({ isActive: { in: [true, false] } }));

/** Import a CSV document and return the result page. */
async function load(csv: string): Promise<string> {
  const file = new File([csv], "ledger.csv", { type: "text/csv" });
  return decode(await (await root.upload("/admin/m/ledger/import", { file })).text());
}

/** Export the ledger as CSV. */
const dump = (): Promise<string> => root.page("/admin/m/ledger/export.csv");

/** The stored rows, without what the database fills in. */
async function stored(): Promise<unknown[]> {
  const rows = (await panel.rows(LedgerModel).list()) as Record<string, unknown>[];
  return rows
    .map((row) => Object.fromEntries(COLUMNS.map((name) => [name, row[name]])))
    .sort((a, b) => (String(a.payee) < String(b.payee) ? -1 : 1));
}

describe("CSV cells a spreadsheet would run as a formula", () => {
  const payees = ['=HYPERLINK("http://x","y")', "+1", "-1", "@SUM(A1)", "'=x", "''-y"];

  it("are written as text, and only in text columns", async () => {
    await panel.rows(LedgerModel).create({
      payee: "=1+1",
      notes: "\tx",
      amount: "-10.5",
      delta: -3,
      big: -4n,
    });
    const [, line] = (await dump()).split("\r\n");
    expect(line).toBe("'=1+1,'\tx,-10.5,-3,-4,,,,,,,");
  });

  it("come back from an import exactly as they were", async () => {
    for (const payee of [...payees, "plain", "'quoted'", "a=b"]) {
      await panel.rows(LedgerModel).create({
        payee,
        notes: 'line "1"\nline, 2',
        amount: "-10.5",
        delta: -3,
        big: 9007199254740991n,
        paid: false,
        at: new Date("2026-03-01T10:20:45.123Z"),
        day: new Date("2026-03-01T00:00:00Z"),
        hour: "10:20:30",
        meta: { a: [1, "=x"] },
        seal: new Uint8Array([251, 240, 0]),
        kind: "-in",
      });
    }
    const before = await stored();
    const csv = await dump();
    for (const line of csv.split("\r\n")) expect(line).not.toMatch(/^"?[=+\-@]/);

    await panel.rows(LedgerModel).delete({ isActive: true });
    expect(await load(csv)).toContain("9");
    expect(await stored()).toEqual(before);
  });

  it("keep their value in the JSON export", async () => {
    await panel.rows(LedgerModel).create({ payee: "=1+1" });
    const rows = JSON.parse(await root.page("/admin/m/ledger/export.json"));
    expect(rows[0].payee).toBe("=1+1");
  });
});

describe("reading a CSV document", () => {
  it("opens a quoted field only at its start", () => {
    expect(parseCsv('a,b\n5" pipe,x\n"q ""y""",z\n')).toEqual([
      { a: '5" pipe', b: "x" },
      { a: 'q "y"', b: "z" },
    ]);
  });

  it("refuses a quote that is never closed, instead of swallowing the rows after it", () => {
    expect(() => parseCsv('a\n"open\nb\nc\n')).toThrow(
      "The quote opened on row 2 is never closed.",
    );
  });

  it("numbers a failed row as the spreadsheet does, blank lines counted", async () => {
    const page = await load('payee,delta\n"two\nlines",1\n\n,\nbad,x\n');
    expect(page).toMatch(/<td>5<\/td>\s*<td>delta: Enter a valid number\./);
    expect(await panel.rows(LedgerModel).list()).toHaveLength(1);
  });
});

describe("a list of 64-bit integers", () => {
  it("can be shown", () => {
    expect(formatCellValue([1n, 9007199254740993n])).toBe('["1","9007199254740993"]');
  });
});
