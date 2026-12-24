import { BaseJobModel, JobStatus, JobStore, createTestDatabase } from "@/index";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

class JobModel extends BaseJobModel {
  static override tablename = "job";
}

describe("JobStore", () => {
  let db: ReturnType<typeof createTestDatabase>;
  let jobs: JobStore<typeof JobModel>;
  let id = "";
  beforeEach(async () => {
    db = createTestDatabase([JobModel]);
    jobs = new JobStore(JobModel, db.session());
    id = String((await jobs.enqueue("export")).id);
  });
  afterEach(async () => {
    await db.close();
  });

  it.each([
    ["starts it", () => jobs.start(id)],
    ["finishes it", () => jobs.succeed(id, { rows: 3 })],
    ["fails", () => jobs.fail(id, new Error("stopped halfway"))],
  ])("keeps a cancelled job cancelled when its worker %s", async (_what, act) => {
    await jobs.start(id);
    expect(await jobs.cancel(id)).toBe(true);
    const cancelled = await jobs.get(id);

    expect(await act()).toBe(0);
    expect(await jobs.get(id)).toEqual(cancelled);
    expect(cancelled).toMatchObject({ status: JobStatus.CANCELLED });
  });

  it("lets one side win when a job finishes while the operator cancels it", async () => {
    await jobs.start(id);
    const [cancelled, finished] = await Promise.all([jobs.cancel(id), jobs.succeed(id)]);
    expect(Number(cancelled) + finished).toBe(1);
    expect((await jobs.get(id))?.status).toBe(
      cancelled ? JobStatus.CANCELLED : JobStatus.SUCCEEDED,
    );
  });

  it("does not cancel a job that is over, or that does not exist", async () => {
    await jobs.succeed(id);
    expect(await jobs.cancel(id)).toBe(false);
    expect((await jobs.get(id))?.status).toBe(JobStatus.SUCCEEDED);
    expect(await jobs.cancel("11111111-1111-1111-1111-111111111111")).toBe(false);
  });

  it("retries a failed job as one that has not finished", async () => {
    await jobs.start(id);
    await jobs.fail(id, new Error("timed out"));
    expect(await jobs.start(id, 2)).toBe(1);
    expect(await jobs.get(id)).toMatchObject({
      status: JobStatus.RUNNING,
      attempts: 2,
      error: null,
      finishedAt: null,
    });
  });
});
