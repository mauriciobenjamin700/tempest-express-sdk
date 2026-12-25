/**
 * Bounded clean-up for in-process maps whose entries expire.
 *
 * An entry that is only dropped when its key is read again stays forever when the
 * key never comes back, and the keys here come from clients: an IP, an API key, an
 * `Idempotency-Key`. A full scan per write would trade the leak for a cost that
 * grows with it. Looking at a few entries per write keeps both flat: a write adds one
 * entry and examines several, so expired ones leave faster than new ones arrive.
 */

/** Entries examined per call. */
const ENTRIES_PER_SWEEP = 8;

/** Walks a map a few entries at a time, dropping the expired ones. */
export class MapSweeper<Key, Value> {
  private cursor: Iterator<[Key, Value]> | null = null;

  /**
   * @param map - The map to keep clean. It may change between calls.
   * @param isExpired - Whether an entry can go, given the current epoch ms.
   */
  constructor(
    private readonly map: Map<Key, Value>,
    private readonly isExpired: (value: Value, now: number) => boolean,
  ) {}

  /**
   * Examine the next few entries, continuing where the last call stopped.
   *
   * @param now - Current time in epoch ms.
   */
  sweep(now: number): void {
    for (let examined = 0; examined < ENTRIES_PER_SWEEP; examined += 1) {
      this.cursor ??= this.map.entries();
      const next = this.cursor.next();
      if (next.done) {
        this.cursor = null;
        return;
      }
      const [key, value] = next.value;
      if (this.isExpired(value, now)) this.map.delete(key);
    }
  }
}
