/** Bounded reusable resources. Reconfiguration waits until every current user releases a slot. */
export class ResourcePool<T> {
  private slots: { resource: T; key?: string; busy: number; ready: Promise<void> }[] = []
  private waiting: (() => void)[] = []

  constructor(private create: (index: number) => T, private capacity = 4) {}

  async run<R>(key: string, prepare: (resource: T) => Promise<void>, operation: (resource: T) => Promise<R>): Promise<R> {
    for (;;) {
      let slot = this.slots.find(slot => slot.key === key) ?? this.slots.find(slot => slot.busy === 0)
      if (!slot && this.slots.length < this.capacity) {
        slot = { resource: this.create(this.slots.length), busy: 0, ready: Promise.resolve() }
        this.slots.push(slot)
      }
      if (!slot) {
        await new Promise<void>(resolve => this.waiting.push(resolve))
        continue
      }
      slot.busy++
      if (slot.key !== key) {
        slot.key = key
        const selected = slot
        slot.ready = Promise.resolve().then(() => prepare(selected.resource)).catch(error => {
          selected.key = undefined
          throw error
        })
      }
      try {
        await slot.ready
        return await operation(slot.resource)
      } finally {
        slot.busy--
        for (const resume of this.waiting.splice(0)) resume()
      }
    }
  }
}
