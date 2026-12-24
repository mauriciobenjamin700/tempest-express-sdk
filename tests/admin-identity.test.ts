import { AdminModel, BaseModel, Model, adminInline, column } from "@/index";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type AdminClient,
  type AdminHarness,
  bootAdmin,
  controls,
  decode,
  errorsOn,
} from "./support/admin";

class CountryModel extends Model {
  static override tablename = "country";
  code = column.varchar(40).primaryKey();
  name = column.varchar(40).notNull();
}

class CityModel extends BaseModel {
  static override tablename = "city";
  slug = column.varchar(40).notNull().unique();
  countryCode = column.varchar(40).references("country.code");
}

const CODE = "a/b?c#d %&\"'é";

let panel: AdminHarness;
let root: AdminClient;

beforeAll(async () => {
  panel = await bootAdmin({
    models: [CountryModel, CityModel],
    configure: (site) => {
      site.register(
        new AdminModel({
          model: CountryModel,
          identityField: "code",
          canImport: true,
          inlines: [
            adminInline({ model: CityModel, fkField: "countryCode" }),
            adminInline({
              model: CityModel,
              fkField: "countryCode",
              label: "Editable",
              editable: true,
            }),
          ],
        }),
      );
      site.register(new AdminModel({ model: CityModel, identityField: "slug" }));
    },
  });
  root = await panel.signIn();
});

afterAll(() => panel.close());

beforeEach(async () => {
  await panel.rows(CityModel).delete({ isActive: { in: [true, false] } });
  await panel.rows(CountryModel).delete({ code: { like: "%" } });
});

/** The first link or form target of a page that matches a pattern. */
function target(html: string, pattern: RegExp): string {
  const found = [...html.matchAll(/(?:href|action)="([^"]*)"/g)]
    .map((match) => decode(match[1] as string))
    .find((url) => pattern.test(url));
  if (found === undefined) throw new Error(`no link matches ${pattern}`);
  return found;
}

describe("an identity that holds characters a URL gives a meaning to", () => {
  it("is reachable through every link, form and redirect", async () => {
    const countries = panel.rows(CountryModel);
    await countries.create({ code: CODE, name: "Old" });
    await panel.rows(CityModel).create({ slug: "x/y?z", countryCode: CODE });

    const detail = target(await root.page("/admin/m/country"), /\/m\/country\/a/);
    const page = await root.page(detail);
    expect(page).toContain("Old");

    const city = await root.get(target(page, /\/m\/city\/x/));
    expect(city.status).toBe(200);
    expect(await city.text()).toContain("x/y?z");

    const edit = target(page, /\/edit$/);
    const form = await root.page(edit);
    expect(target(form, /\/edit$/)).toBe(edit);
    const saved = await root.resubmit(edit, { name: "New" });
    expect(saved.headers.get("location")).toBe(`${detail}?ok=updated`);
    expect(await countries.first({ code: CODE })).toMatchObject({ name: "New" });
    expect((await root.get(`${detail}?ok=updated`)).status).toBe(200);

    const formset = await root.post(target(page, /\/inlines\/city/), {
      "row.new1.slug": "added",
    });
    expect(formset.headers.get("location")).toBe(`${detail}?ok=updated`);
    expect(await panel.rows(CityModel).first({ slug: "added" })).toMatchObject({
      countryCode: CODE,
    });

    await panel.rows(CityModel).delete({ countryCode: CODE });
    expect((await root.post(target(page, /\/delete$/), {})).status).toBe(302);
    expect(await countries.first({ code: CODE })).toBeNull();
  });
});

describe("a primary key that is not called id", () => {
  it("is asked for when creating, and is not a field when editing", async () => {
    const created = await root.resubmit("/admin/m/country/new", {
      code: "br",
      name: "Brazil",
    });
    expect(created.status).toBe(302);
    const edit = "/admin/m/country/br/edit";
    expect(controls(await root.page(edit))).not.toHaveProperty("code");
    await root.post(edit, { code: "ar", name: "Renamed" });
    expect(await panel.rows(CountryModel).list()).toEqual([
      { code: "br", name: "Renamed" },
    ]);
  });

  it("is required, since nobody else fills it in", async () => {
    const response = await root.resubmit("/admin/m/country/new", { name: "Nowhere" });
    expect(response.status).toBe(400);
    expect(errorsOn(await response.text())).toContain("This field is required.");
    expect(await panel.rows(CountryModel).list()).toEqual([]);
  });

  it("can be imported", async () => {
    await root.upload("/admin/m/country/import", {
      file: new File(["code,name\nuy,Uruguay\n"], "countries.csv"),
    });
    expect(await panel.rows(CountryModel).list()).toEqual([
      { code: "uy", name: "Uruguay" },
    ]);
  });
});

describe("an identity field that is not the primary key", () => {
  it("leads to the new address after it is edited", async () => {
    await panel.rows(CityModel).create({ slug: "old", countryCode: null });
    const response = await root.resubmit("/admin/m/city/old/edit", { slug: "new/1" });
    expect(response.headers.get("location")).toBe("/admin/m/city/new%2F1?ok=updated");
  });
});
