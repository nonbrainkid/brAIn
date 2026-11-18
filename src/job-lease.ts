export class JobLeaseLostError extends Error {
  constructor() {
    super('The queue job lease is no longer owned.');
    this.name = 'JobLeaseLostError';
  }
}

export class JobLease {
  private lost = false;

  constructor(private readonly renew: () => Promise<boolean>) {}

  assertOwned(): void {
    if (this.lost) throw new JobLeaseLostError();
  }

  async check(): Promise<void> {
    this.assertOwned();
    let renewed = false;
    try {
      renewed = await this.renew();
    } catch {
      // A failed renewal leaves ownership unverified for this worker.
    }
    if (!renewed) this.lost = true;
    this.assertOwned();
  }

  async run<T>(operation: () => Promise<T>): Promise<T> {
    await this.check();
    let result: T;
    try {
      result = await operation();
    } catch (error) {
      this.assertOwned();
      throw error;
    }
    await this.check();
    return result;
  }
}
