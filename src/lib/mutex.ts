/**
 * A promise-chain mutex. Every read-modify-write of persisted state goes through one, so two
 * concurrent saves can never both read the old list and drop each other's change.
 */
export class Mutex {
  private tail: Promise<unknown> = Promise.resolve()

  run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.tail.then(task, task)
    // The chain must survive a failed task; the caller still sees the rejection.
    this.tail = result.catch(() => undefined)
    return result
  }
}
