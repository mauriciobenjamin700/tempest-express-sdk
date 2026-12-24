/**
 * `TenantScopedRepository` — a `BaseRepository` that can't leak across tenants,
 * mirroring `db.tenant`.
 *
 * In a shared-schema multi-tenant database every tenant's rows live in the same
 * table, told apart by a `tenantId` column. Forget one `WHERE tenant_id = ?` and
 * tenant A reads (or deletes) tenant B's data. This repository binds a tenant id
 * at construction and injects it into every read filter and every write — the
 * scoping is invisible at the call site.
 *
 * The scoping itself is `tempest-db-js`'s: its repository passes every read and
 * every write through one hook, so a method added there is scoped here as well.
 */

import {
  type InferInsert,
  type InferModel,
  type ModelClass,
  RecordNotFound,
  TenantScopedRepository as ScopedRepository,
  type WhereArg,
} from "tempest-db-js";

/**
 * A repository whose every operation is scoped to a single tenant. Use it
 * exactly like `BaseRepository`.
 *
 * ```ts
 * const repo = new TenantScopedRepository(OrderModel, session, tenantId);
 * await repo.list();                 // WHERE tenant_id = tenantId
 * await repo.create({ total: "10" }); // tenant_id stamped automatically
 * ```
 *
 * @typeParam C - the model class (must declare the tenant column).
 */
export class TenantScopedRepository<
  C extends ModelClass,
  TF extends string = "tenantId",
> extends ScopedRepository<C> {
  private readonly tenantField: string;
  private readonly modelClass: C;

  /**
   * @param model - The model class (must have the `tenantField` column).
   * @param session - The async session.
   * @param tenantId - The tenant every operation is scoped to.
   * @param tenantField - Name of the tenant column. Default `"tenantId"`.
   * @throws {Error} When the model does not have that column.
   */
  constructor(
    model: C,
    session: ConstructorParameters<typeof ScopedRepository<C>>[1],
    tenantId: unknown,
    tenantField: TF = "tenantId" as TF,
  ) {
    super(model, session, { column: tenantField, id: tenantId });
    this.modelClass = model;
    this.tenantField = tenantField;
  }

  /**
   * Stamp the tenant onto a row being inserted, over whatever the payload says.
   *
   * @param data - The row.
   * @returns The row with this repository's tenant.
   */
  protected override scopeWrite<T extends Record<string, unknown>>(data: T): T {
    return { ...data, [this.tenantField]: this.tenantId };
  }

  /**
   * Fetch by id **within the tenant**.
   *
   * @param id - The primary key.
   * @returns The row.
   * @throws {RecordNotFound} When the tenant has no such row, even if another one
   *   does. The error names the id only, never the tenant.
   */
  override async getById(id: unknown): Promise<InferModel<C>> {
    const row = await this.getByIdOrNull(id);
    if (row === null) {
      throw new RecordNotFound(
        (this.modelClass as { tablename?: string }).tablename ?? "row",
        id,
      );
    }
    return row;
  }

  /**
   * Insert one row; the tenant id is stamped for you.
   *
   * @param data - The row, without the tenant column.
   * @returns The stored row.
   */
  override create(data: Omit<InferInsert<C>, TF>): Promise<InferModel<C>> {
    return super.create(data as InferInsert<C>);
  }

  /**
   * Insert many rows; the tenant id is stamped onto each.
   *
   * @param data - The rows, without the tenant column.
   * @returns The stored rows.
   */
  override createMany(
    data: readonly Omit<InferInsert<C>, TF>[],
  ): Promise<InferModel<C>[]> {
    return super.createMany(data as readonly InferInsert<C>[]);
  }

  /**
   * Update rows of the tenant. The tenant column in `set` is ignored, so a row
   * never moves to another tenant.
   *
   * @param filters - Which rows to update.
   * @param set - The columns to change.
   * @returns The number of rows affected.
   */
  override update(
    filters: WhereArg<InferModel<C>>,
    set: Partial<InferModel<C>>,
  ): Promise<number> {
    const { [this.tenantField]: _drop, ...safeSet } = set as Record<string, unknown>;
    return super.update(filters, safeSet as Partial<InferModel<C>>);
  }
}
