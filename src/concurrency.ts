export class Semaphore {
  private active = 0;
  private queue: Array<() => void> = [];

  constructor(private limit: number) {}

  async acquire(): Promise<void> {
    if (this.active < this.limit) {
      this.active++;
      return;
    }
    return new Promise<void>((resolve) => {
      this.queue.push(() => { this.active++; resolve(); });
    });
  }

  release(): void {
    this.active--;
    const next = this.queue.shift();
    if (next) next();
  }
}

export class Mutex {
  private locked = false;
  private queue: Array<() => void> = [];

  async acquire(): Promise<void> {
    if (!this.locked) {
      this.locked = true;
      return;
    }
    return new Promise<void>((resolve) => {
      this.queue.push(() => { this.locked = true; resolve(); });
    });
  }

  release(): void {
    this.locked = false;
    const next = this.queue.shift();
    if (next) next();
  }
}

export async function mapConcurrent<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const sem = new Semaphore(concurrency);
  const results = items.map(async (item) => {
    await sem.acquire();
    try {
      return await fn(item);
    } finally {
      sem.release();
    }
  });
  return Promise.all(results);
}
