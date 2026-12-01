/**
 * Prediction-market venues. A new venue is an entry here plus a loader for its events; the event engine reads
 * fees, contract rounding and quote spread from this table and nothing else.
 */
export type Venue = 'kalshi' | 'polymarket';
export const VENUES: readonly Venue[] = ['kalshi', 'polymarket'];

export interface VenueSpec {
  /** Fee in dollars for `contracts` bought at `price`; `rate` is the event's own rate where the venue has one. */
  fee(contracts: number, price: number, rate: number): number;
  /** Contracts a `stake` buys at `price`. */
  contracts(stake: number, price: number): number;
  /** Recorded quotes are not executable, so fills pay this many half spreads on top. */
  crossesSpread: boolean;
}

export const kalshiFee = (contracts: number, price: number): number =>
  Math.ceil(0.07 * contracts * price * (1 - price) * 100 - 1e-9) / 100;

export const polymarketFee = (contracts: number, price: number, rate: number): number =>
  contracts * rate * price * (1 - price);

export const VENUE_SPECS: Record<Venue, VenueSpec> = {
  kalshi: {
    fee: (contracts, price) => kalshiFee(contracts, price),
    contracts: (stake, price) => Math.max(1, Math.floor(stake / price)),
    crossesSpread: false,
  },
  polymarket: {
    fee: polymarketFee,
    contracts: (stake, price) => stake / price,
    crossesSpread: true,
  },
};
