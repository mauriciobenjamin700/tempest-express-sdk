# Headless admin (JSON API)

The `admin` module also exposes a **JSON admin**, with auto-derived CRUD per
resource and field introspection: your frontend (React, etc.) consumes and
renders it. It is the headless sibling of the [admin panel](admin.md) — reach
for this one when the UI is yours, and for the panel when you want the screens
ready-made.

!!! warning "Names changed in 0.24.0"
    `AdminSite` and `makeAdminRouter` now mean the **HTML panel**. The JSON
    admin became `AdminJsonSite` + `makeAdminJsonRouter` (the types took the
    same infix: `AdminJsonResource`, `AdminJsonField`, …). The default prefix is
    still `/admin`, so mounting both in one app means giving one of them a
    different `prefix`.

## Register resources

An `AdminJsonResource` is callback-based — wire it to a `BaseService`, a
`tempest-db-js` repository, or any store.

```ts
import { AdminJsonSite, createApp, makeAdminJsonRouter, z } from "tempest-express-sdk";

const site = new AdminJsonSite("Dashboard");

site.register({
  name: "users",
  fields: [
    { name: "id", type: "string", readOnly: true },
    { name: "email", type: "string", required: true },
  ],
  createSchema: z.object({ email: z.email() }),
  updateSchema: z.object({ email: z.email() }),
  async list({ page, pageSize, filters }) {
    const data = await userService.paginate({ page, pageSize, filters });
    return data; // { items, total, page, pageSize, pages }
  },
  async get(id) {
    return userService.getByIdOrNull(id);
  },
  async create(data) {
    return userService.create(data as { email: string });
  },
  async update(id, data) {
    return userService.updateById(id, data);
  },
  async remove(id) {
    await userService.deleteById(id);
  },
});
```

## Mount the router (protected)

Pass a `guard` — reuse the JWT middleware + `requireRoles("admin")`.

```ts
import { makeJwtAuthMiddleware, requireRoles } from "tempest-express-sdk";

const app = await createApp({
  configure: (a) => {
    a.use(
      makeAdminJsonRouter(site, {
        prefix: "/admin",
        guard: [makeJwtAuthMiddleware(jwt), requireRoles("admin")] as never,
      }),
    );
  },
});
```

!!! tip "Single guard"
    `guard` accepts one middleware. To chain auth + role, compose them into a
    middleware that runs one after the other, or use an `express.Router()` with
    both `use()` calls before mounting the admin.

## Endpoints

| Method | Route | Description |
|---|---|---|
| `GET` | `/admin` | Brand + resource list |
| `GET` | `/admin/:resource/_meta` | Fields + supported operations |
| `GET` | `/admin/:resource` | Paginated list (`?page=&pageSize=` + filters); up to 1000 per page |
| `GET` | `/admin/:resource/:id` | Detail (404 when absent) |
| `POST` | `/admin/:resource` | Create (validates `createSchema`) |
| `PATCH` | `/admin/:resource/:id` | Update (validates `updateSchema`; 404 when absent) |
| `DELETE` | `/admin/:resource/:id` | Delete (204; 404 when absent) |

A missing write op on the resource → **405**; unknown resource → **404**;
invalid payload → **422**.

`PATCH` and `DELETE` call the resource's `get` before the write: `update` and
`remove` do not say whether the record was there, and a delete that deleted
nothing must not answer that it worked.

!!! info "What the database refuses is not a 500"
    A record that clashes with another one (unique, foreign key) answers **409**,
    and one that is wrong by itself (`NOT NULL`, `CHECK`, a text too long, a value of
    another type) answers **422**. The `detail` carries the driver's reason, with the
    constraint and the column when it names them, and never the SQL or its
    parameters: those go to the server log. An id that is not a value of the key's
    type, such as `abc` for a `uuid`, is a **404**.

## Recap

Register resources (callbacks over your services), mount a guarded router, and
any frontend renders the admin from the `_meta` introspection.
