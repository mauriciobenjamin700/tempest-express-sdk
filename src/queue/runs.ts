/**
 * Which handlers are running, so that ending a subscription does not cut them.
 *
 * Internal to the queue backends: it is what makes `unsubscribe()` and `close()` wait.
 */

import { AsyncLocalStorage } from "node:async_hooks";

/** One run, linked to the run it was started from. */
interface Run {
  readonly parent: Run | undefined;
}

const currentRun = new AsyncLocalStorage<Run>();

export class HandlerRuns {
  private readonly active = new Map<Run, Promise<void>>();

  /**
   * Run a task and keep track of it until it settles.
   *
   * @param task - What to run.
   * @returns What the task returns; it rejects when the task does.
   */
  async run(task: () => Promise<void>): Promise<void> {
    const run: Run = { parent: currentRun.getStore() };
    let finish = (): void => undefined;
    this.active.set(
      run,
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    try {
      await currentRun.run(run, task);
    } finally {
      this.active.delete(run);
      finish();
    }
  }

  /**
   * Tell whether the caller is one of the running tasks, or was started by one.
   *
   * A handler that ends its own subscription cannot wait for the handlers to finish:
   * it is one of them, so it would wait for itself forever.
   *
   * @returns Whether waiting for {@link HandlerRuns.settled} here would never end.
   */
  includesCaller(): boolean {
    for (let run = currentRun.getStore(); run; run = run.parent) {
      if (this.active.has(run)) return true;
    }
    return false;
  }

  /** Resolve when nothing is running, whether the tasks succeeded or not. */
  async settled(): Promise<void> {
    while (this.active.size > 0) await Promise.all(this.active.values());
  }
}
