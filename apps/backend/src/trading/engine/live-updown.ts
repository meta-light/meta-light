import type { Sql } from '../../database/sql';
import { summarize, type Book } from '../../collect/updown';
import { getJsonText } from '../data/interval';
import { recordOrders, settleOrders, type Sizing } from './live';
import type { FillParams } from './events';
import { DEFAULT_REF, type PriceSeries, type RefParams, type UpDownEvent, UpDownView } from '../toolkit/updown-events';
import { type FairValueRule, updownLineup } from '../strategies/binaries/updown';

const PERIOD_MS = 900_000;
const MIN = 60_000;
const REF: RefParams = { ...DEFAULT_REF, latencyMs: 2_000 };
const LIVE_FILLS: FillParams = { stake: 10, maxStaleMs: MIN, halfSpread: 0 };

/** Observation only: no Up/Down model beat the market's Brier in round 2 (plan.md, Up/Down round 2). */
export const UPDOWN_LIVE = ['updown-base', 'updown-late'];
export const UPDOWN_SIZING: Sizing = 'kelly';

interface GammaMarket {
  outcomes: string;
  clobTokenIds: string;
  outcomePrices?: string;
  feesEnabled?: boolean;
  feeSchedule?: { rate?: number };
}

interface GammaEvent {
  description?: string;
  markets: GammaMarket[];
}

const gammaEvent = async (slug: string): Promise<GammaEvent | undefined> =>
  (await getJsonText<GammaEvent[]>(`https://gamma-api.polymarket.com/events?slug=${slug}`))[0];

/** BTC 1s closes as `[close time, price]` in (from, to], straight from Binance: the cached loader only keeps whole days. */
async function btc1s(from: number, to: number): Promise<PriceSeries> {
  const starts: number[] = [];
  for (let s = from; s < to; s += 1000 * 1000) starts.push(s);
  const pages = await Promise.all(
    starts.map((s) =>
      getJsonText<[number, string, string, string, string][]>(
        `https://data-api.binance.vision/api/v3/klines?symbol=BTCUSDT&interval=1s&startTime=${s}&endTime=${Math.min(s + 999_000, to - 1000)}&limit=1000`,
      ),
    ),
  );
  return pages.flat().flatMap((k): [number, number][] => (k[0] + 1000 <= to ? [[k[0] + 1000, +k[4]]] : []));
}

const liveStrategies = () => updownLineup().filter((s) => UPDOWN_LIVE.includes(s.name));

/** The live strategies' check times that fall in the minute starting at `minuteStart`, in order. */
export function updownChecks(minuteStart: number): number[] {
  const checks = new Set(liveStrategies().flatMap((s) => (s.params as FairValueRule | undefined)?.checks ?? []));
  const closeMs = Math.floor(minuteStart / PERIOD_MS) * PERIOD_MS + PERIOD_MS;
  return [...checks]
    .map((c) => closeMs - c * 1000)
    .filter((t) => t >= minuteStart && t < minuteStart + MIN)
    .sort((a, b) => a - b);
}

/**
 * Runs in the container, because Binance answers 403 to the Worker. For each check time of the live strategies that
 * falls in this minute, waits for it, reads the Up book and the reference feed as they stand, and records what the
 * strategies buy. A strategy checking earlier in the event sees no quote for those checks, so each check decides only
 * on what is known at it.
 */
export async function updownTick(sql: Sql, minuteStart: number): Promise<number> {
  const strategies = liveStrategies();
  const openMs = Math.floor(minuteStart / PERIOD_MS) * PERIOD_MS;
  const closeMs = openMs + PERIOD_MS;
  const due = updownChecks(minuteStart);
  if (!due.length) return 0;

  const slug = `btc-updown-15m-${openMs / 1000}`;
  const ev = await gammaEvent(slug);
  const m = ev?.markets[0];
  if (!m || JSON.parse(m.outcomes)[0] !== 'Up') return 0;
  const up = (JSON.parse(m.clobTokenIds) as string[])[0]!;

  let recorded = 0;
  for (const t of due) {
    const wait = t - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    const [book, series] = await Promise.all([
      getJsonText<Book>(`https://clob.polymarket.com/book?token_id=${up}`),
      btc1s(openMs - REF.volLookbackMs - MIN, t),
    ]);
    const { bestBid, bestAsk, bidSize, askSize } = summarize(book);
    const event: UpDownEvent = {
      venue: 'polymarket',
      market: 'BTC-USD-15m',
      date: new Date(closeMs).toISOString().slice(0, 10),
      asset: 'BTC-USD',
      openMs,
      closeMs,
      strike: null,
      ...(ev!.description?.includes('TWAP') && { twapMs: MIN }),
      outcomes: [{ id: up, label: 'Up', result: 0, quotes: [{ t, bid: bestBid, ask: bestAsk, bidSize, askSize }] }],
      fee: { venue: 'polymarket', rate: m.feesEnabled === false ? 0 : (m.feeSchedule?.rate ?? 0) },
    };
    const view = new UpDownView(event, series, REF, LIVE_FILLS);
    for (const s of strategies) {
      const orders = s.decide(view).filter((o) => o.t === t);
      recorded += await recordOrders(sql, 'updown', s.name, event, slug, orders, LIVE_FILLS, UPDOWN_SIZING);
    }
  }
  return recorded;
}

/** Settles closed Up/Down orders from the event's final outcome prices; an event Polymarket has not resolved stays open. */
export const settleUpdown = (sql: Sql, now: number): Promise<number> =>
  settleOrders(sql, 'updown', now, async (slug) => {
    const m = (await gammaEvent(slug))?.markets[0];
    if (!m?.outcomePrices) return null;
    const up = (JSON.parse(m.clobTokenIds) as string[])[0]!;
    const [p0, p1] = (JSON.parse(m.outcomePrices) as string[]).map(Number);
    if (p0 === 1 && p1 === 0) return { [up]: 1 };
    if (p0 === 0 && p1 === 1) return { [up]: 0 };
    return null;
  });
