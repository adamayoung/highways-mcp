import { londonParts } from '../geo/time.js';

export type TomTomApi = 'incidents' | 'routing' | 'copyrights';
export const TOMTOM_APIS: readonly TomTomApi[] = ['incidents', 'routing', 'copyrights'];

/** TomTom's free monthly allowances (pricing page, checked 2026-12-10). */
export const MONTHLY_FREE: Record<TomTomApi, number> = {
  incidents: 2_500,
  routing: 20_000,
  copyrights: 20_000,
};

export interface BudgetStatus {
  requestsToday: number;
  requestsThisMonth: number;
  dailyCap: number;
  leftToday: number;
  monthlyFreeAllowance: number;
}

/**
 * Counts TomTom requests per API per UK day and month and enforces a soft daily cap, so a
 * chatty model can't spend the month's free allowance. In memory: a restart resets it (the
 * daily caps leave headroom for that). TomTom's dashboard has the exact count.
 */
export class TomTomBudget {
  readonly #caps: Record<TomTomApi, number>;
  readonly #now: () => number;
  #day = '';
  #month = '';
  readonly #today: Record<TomTomApi, number> = { incidents: 0, routing: 0, copyrights: 0 };
  readonly #thisMonth: Record<TomTomApi, number> = { incidents: 0, routing: 0, copyrights: 0 };

  constructor(options: { dailyIncidents: number; dailyRouting: number; now?: () => number }) {
    this.#caps = {
      incidents: options.dailyIncidents,
      routing: options.dailyRouting,
      // One a day in normal running; the cap only stops a loop.
      copyrights: 20,
    };
    this.#now = options.now ?? Date.now;
  }

  #roll(): void {
    const { day } = londonParts(this.#now());
    if (day !== this.#day) {
      this.#day = day;
      for (const api of TOMTOM_APIS) this.#today[api] = 0;
    }
    const month = day.slice(0, 7);
    if (month !== this.#month) {
      this.#month = month;
      for (const api of TOMTOM_APIS) this.#thisMonth[api] = 0;
    }
  }

  /** Count one request, or return false (counting nothing) when today's cap is reached. */
  take(api: TomTomApi): boolean {
    this.#roll();
    if (this.#today[api] >= this.#caps[api]) return false;
    this.#today[api]++;
    this.#thisMonth[api]++;
    return true;
  }

  /** Whether a request could be made now, without counting one. */
  available(api: TomTomApi): boolean {
    this.#roll();
    return this.#today[api] < this.#caps[api];
  }

  status(): Record<TomTomApi, BudgetStatus> {
    this.#roll();
    const one = (api: TomTomApi): BudgetStatus => ({
      requestsToday: this.#today[api],
      requestsThisMonth: this.#thisMonth[api],
      dailyCap: this.#caps[api],
      leftToday: Math.max(0, this.#caps[api] - this.#today[api]),
      monthlyFreeAllowance: MONTHLY_FREE[api],
    });
    return { incidents: one('incidents'), routing: one('routing'), copyrights: one('copyrights') };
  }
}
