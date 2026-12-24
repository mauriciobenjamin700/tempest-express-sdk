/**
 * Admin JSON router, mirroring `admin.router.make_admin_router`.
 *
 * Exposes auto-derived CRUD + introspection over an {@link AdminJsonSite}:
 *
 * ```text
 * GET    {prefix}/                    site brand + resource list
 * GET    {prefix}/:resource/_meta     resource field descriptors
 * GET    {prefix}/:resource           paginated list
 * GET    {prefix}/:resource/:id       detail (404 when absent)
 * POST   {prefix}/:resource           create (405 if unsupported)
 * PATCH  {prefix}/:resource/:id        update (405 if unsupported)
 * DELETE {prefix}/:resource/:id        delete (405 if unsupported)
 * ```
 *
 * Pass a `guard` middleware (e.g. JWT + `requireRoles("admin")`) to protect it.
 */

import { databaseRefusal, failureRecord, unlessUnreadable } from "@/admin/databaseErrors";
import type { AdminJsonResource, AdminJsonSite } from "@/admin/json/site";
import { JSONLogger } from "@/core";
import { AppException } from "@/exceptions/base";
import { NotFoundException } from "@/exceptions/http";
import { DEFAULT_MAX_PAGE_SIZE } from "@/schemas/pagination";
import { type RequestHandler, type Router, Router as createRouter } from "express";

const logger = new JSONLogger("tempest_express_sdk.admin.json");

const PAGINATION_KEYS = new Set(["page", "pageSize"]);

/** Options for {@link makeAdminJsonRouter}. */
export interface AdminJsonRouterOptions {
  /** Route prefix. Default `/admin`. */
  prefix?: string;
  /** Guard middleware applied to every admin route (auth). */
  guard?: RequestHandler;
}

/** Raised (405) when a resource does not support a write operation. */
function methodNotAllowed(operation: string): AppException {
  return new AppException({
    message: `Operation not allowed: ${operation}`,
    code: "METHOD_NOT_ALLOWED",
    statusCode: 405,
  });
}

/** Resolve a resource by slug or raise 404. */
function requireResource(site: AdminJsonSite, name: string): AdminJsonResource {
  const resource = site.get(name);
  if (!resource) throw new NotFoundException({ message: `Unknown resource: ${name}` });
  return resource;
}

/**
 * Read a record or raise 404.
 *
 * The write callbacks return nothing that tells a missing record from a changed
 * one, so a write reads the record first instead of answering that it worked.
 *
 * @param resource - The resource.
 * @param id - The record's identity, from the URL.
 * @returns The record.
 * @throws {NotFoundException} When the resource has no such record.
 */
async function requireRecord(resource: AdminJsonResource, id: string): Promise<unknown> {
  const record = await unlessUnreadable(resource.get(id), null);
  if (record === null) throw new NotFoundException({ message: "Record not found" });
  return record;
}

/**
 * Wait for a write, turning the database's refusal of the record into an answer.
 *
 * A duplicate or a missing reference is the client's mistake, not the server's, so
 * it is a `409` or a `422` with the reason instead of a `500`. The statement stays
 * in the server log.
 *
 * @param resource - The resource being written.
 * @param write - The running write.
 * @returns What the write returned.
 * @throws {AppException} When the database refused the record.
 */
async function writing<T>(resource: AdminJsonResource, write: Promise<T>): Promise<T> {
  try {
    return await write;
  } catch (error) {
    const refusal = databaseRefusal(error);
    if (refusal === null) throw error;
    logger.warning("Admin write refused", {
      resource: resource.name,
      ...failureRecord(error),
    });
    throw refusal;
  }
}

/**
 * Build the admin router.
 *
 * @param site - The registered {@link AdminJsonSite}.
 * @param options - Prefix and guard middleware.
 * @returns An Express router with the admin endpoints mounted.
 */
export function makeAdminJsonRouter(
  site: AdminJsonSite,
  options: AdminJsonRouterOptions = {},
): Router {
  const prefix = (options.prefix ?? "/admin").replace(/\/$/, "");
  const router = createRouter();
  if (options.guard) router.use(prefix, options.guard);

  router.get(prefix, (_req, res) => {
    res.json({
      brand: site.brand,
      resources: site.list().map((r) => ({ name: r.name, fields: r.fields })),
    });
  });

  router.get(`${prefix}/:resource/_meta`, (req, res) => {
    const resource = requireResource(site, req.params.resource);
    res.json({
      name: resource.name,
      fields: resource.fields,
      operations: {
        create: Boolean(resource.create),
        update: Boolean(resource.update),
        remove: Boolean(resource.remove),
      },
    });
  });

  router.get(`${prefix}/:resource`, async (req, res) => {
    const resource = requireResource(site, req.params.resource);
    const filters: Record<string, string> = {};
    for (const [key, value] of Object.entries(req.query)) {
      if (!PAGINATION_KEYS.has(key) && typeof value === "string") filters[key] = value;
    }
    const page = Math.max(1, Number.parseInt(String(req.query.page ?? "1"), 10) || 1);
    const asked = Number.parseInt(String(req.query.pageSize ?? "20"), 10) || 20;
    const pageSize = Math.min(DEFAULT_MAX_PAGE_SIZE, Math.max(1, asked));
    res.json(await resource.list({ page, pageSize, filters }));
  });

  router.get(`${prefix}/:resource/:id`, async (req, res) => {
    const resource = requireResource(site, req.params.resource);
    res.json(await requireRecord(resource, req.params.id));
  });

  router.post(`${prefix}/:resource`, async (req, res) => {
    const resource = requireResource(site, req.params.resource);
    if (!resource.create) throw methodNotAllowed("create");
    const data = resource.createSchema ? resource.createSchema.parse(req.body) : req.body;
    res.status(201).json(await writing(resource, resource.create(data)));
  });

  router.patch(`${prefix}/:resource/:id`, async (req, res) => {
    const resource = requireResource(site, req.params.resource);
    if (!resource.update) throw methodNotAllowed("update");
    const data = resource.updateSchema ? resource.updateSchema.parse(req.body) : req.body;
    await requireRecord(resource, req.params.id);
    res.json(await writing(resource, resource.update(req.params.id, data)));
  });

  router.delete(`${prefix}/:resource/:id`, async (req, res) => {
    const resource = requireResource(site, req.params.resource);
    if (!resource.remove) throw methodNotAllowed("remove");
    await requireRecord(resource, req.params.id);
    await writing(resource, resource.remove(req.params.id));
    res.status(204).end();
  });

  return router;
}
