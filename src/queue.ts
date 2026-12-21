// Limit simultaneous remote buffers and native decoders per plugin instance.
// Waiting calls hold arguments only, and cancellation never starts the task.
const MAX_WAITING = 96

export class ImageQueue {
  private active = 0
  private readonly waiting = new Set<() => void>()

  constructor(private readonly limit = 3) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 32)
      throw new Error("concurrency must be an integer from 1 to 32")
  }

  private async acquire(signal?: AbortSignal) {
    signal?.throwIfAborted()
    if (this.active < this.limit) {
      this.active++
      return
    }
    if (this.waiting.size >= MAX_WAITING) throw new Error("Image queue is full. No request was sent.")
    await new Promise<void>((resolve, reject) => {
      const cancel = () => {
        this.waiting.delete(start)
        reject(signal?.reason)
      }
      const start = () => {
        this.waiting.delete(start)
        signal?.removeEventListener("abort", cancel)
        resolve()
      }
      this.waiting.add(start)
      signal?.addEventListener("abort", cancel, { once: true })
    })
  }

  async run<T>(signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
    await this.acquire(signal)
    try {
      signal?.throwIfAborted()
      return await work()
    } finally {
      const next = this.waiting.values().next().value
      if (next) next()
      else this.active--
    }
  }
}
