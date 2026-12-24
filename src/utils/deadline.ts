/**
 * A time limit for commands to a server that may be gone.
 *
 * A Redis client that lost its connection does not fail the commands it is given: it
 * queues them until it reconnects, so awaiting one means waiting out the whole outage,
 * with an HTTP request attached to it. Not exported from the package.
 */

/**
 * Wait for work, but not forever.
 *
 * The work itself is not cancelled; its outcome is ignored once the time is up.
 *
 * @param work - What to wait for.
 * @param timeoutMs - How long to wait.
 * @returns What the work resolves to.
 * @throws {Error} When the time is up first, or whatever the work rejects with.
 */
export async function withDeadline<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`Redis did not answer within ${timeoutMs} ms`));
    }, timeoutMs);
  });
  try {
    return await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
  }
}
