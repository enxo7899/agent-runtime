/** A clock the runtime can run on instantly: time only moves when something advances it. */
export class VirtualClock {
  constructor() { this.t = 0; this.real = false; }
  now() { return this.t; }
  advance(ms) { this.t += ms; }
  async sleep(ms) { this.t += ms; }
}

/** Wall clock for real tools and real model calls. */
export class SystemClock {
  constructor() { this.t0 = Date.now(); this.real = true; }
  now() { return Date.now() - this.t0; }
  advance() {}
  sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
}
