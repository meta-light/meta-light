import { cachedJson } from './store';
import { getJson, getJsonText } from './interval';
import { binanceSymbol } from './binance';
import { closedEvents, tradePrints } from './polymarket';
import { parseList } from './prediction-markets';
import { mapPool } from '../utils/async';
import { addDays, isoDate } from '../utils/time';
import type { Quote } from '../engine/events';
import type { PriceSeries, UpDownEvent } from '../toolkit/updown-events';

const GAMMA = 'https://gamma-api.polymarket.com';
const DAY = 86_400_000;

export type Period = '5m' | '15m' | '1h';
const SLUG: Record<Period, string> = { '5m': '5m', '15m': '15m', '1h': 'hourly' };

interface UdMarket {
  conditionId?: string;
  outcomes?: string;
  outcomePrices?: string;
  eventStartTime?: string;
  feesEnabled?: boolean;
  feeSchedule?: { rate?: number } | null;
}

interface UdEvent {
  endDate: string;
  description?: string;
  markets: UdMarket[];
}

async function seriesId(asset: string, period: Period): Promise<number> {
  const slug = `${asset.split('-')[0]!.toLowerCase()}-up-or-down-${SLUG[period]}`;
  const id = await cachedJson(`updown/series/${slug}`, async () => {
    const rows = await getJsonText<{ id: string }[]>(`${GAMMA}/series?slug=${slug}`);
    if (!rows[0]) throw new Error(`No Polymarket series ${slug}`);
    return Number(rows[0].id);
  });
  return id;
}

export interface UpDownLoad {
  asset: string;
  period: Period;
  since: string;
  until: string;
  onProgress?: (msg: string) => void;
}

/**
 * Settled Up/Down events with their trade prints. The CLOB keeps no price history for these once they close, so
 * each print becomes a quote at the Up price it implies, bid and ask alike.
 */
export async function updownEvents(o: UpDownLoad): Promise<UpDownEvent[]> {
  const id = await seriesId(o.asset, o.period);
  const raw: UdEvent[] = [];
  // Gamma refuses offsets past a few thousand, so a long range goes in weekly pages.
  for (let d = o.since; d <= o.until; d = addDays(d, 7)) {
    const end = addDays(d, 6) < o.until ? addDays(d, 6) : o.until;
    raw.push(...((await closedEvents(id, { since: d, until: end })) as unknown as UdEvent[]));
  }
  const parsed = raw.flatMap((e) => {
    const m = e.markets[0];
    const prices = parseList(m?.outcomePrices).map(Number);
    if (!m?.conditionId || !m.eventStartTime || parseList(m.outcomes)[0] !== 'Up') return [];
    if (!((prices[0] === 1 && prices[1] === 0) || (prices[0] === 0 && prices[1] === 1))) return [];
    return [{ e, m, cid: m.conditionId, result: prices[0] === 1 ? (1 as const) : (0 as const) }];
  });
  let done = 0;
  const prints = await mapPool(parsed, 6, async (p) => {
    const x = await tradePrints(p.cid);
    if (++done % 100 === 0) o.onProgress?.(`prints ${done}/${parsed.length}`);
    return x;
  });
  return parsed.map(({ e, m, cid, result }, i): UpDownEvent => {
    const quotes: Quote[] = prints[i]!.map((x) => {
      const up = x.side === 'yes' ? x.price : Math.round((1 - x.price) * 1000) / 1000;
      return { t: x.t, bid: up, ask: up };
    });
    return {
      venue: 'polymarket',
      market: `${o.asset}-${o.period}`,
      date: e.endDate.slice(0, 10),
      asset: o.asset,
      openMs: Date.parse(m.eventStartTime!),
      closeMs: Date.parse(e.endDate),
      strike: null,
      ...(e.description?.includes('TWAP') && { twapMs: 60_000 }),
      outcomes: [{ id: cid, label: 'Up', result, quotes, prints: prints[i]! }],
      fee: { venue: 'polymarket', rate: m.feesEnabled === false ? 0 : (m.feeSchedule?.rate ?? 0) },
    };
  });
}

type Kline = [number, string, string, string, string, ...unknown[]];

/** Binance 1s closes as `[close time, price]`, so a sample is only visible once its second has ended. */
export async function binance1s(asset: string, fromMs: number, toMs: number): Promise<PriceSeries> {
  const symbol = binanceSymbol(asset);
  const days: string[] = [];
  for (let d = isoDate(fromMs); Date.parse(d) < toMs; d = addDays(d, 1)) days.push(d);
  const chunks = await mapPool(days, 2, (day) =>
    cachedJson(
      `updown/binance-1s/${symbol}/${day}`,
      async () => {
        const start = Date.parse(day);
        const closes: (number | null)[] = new Array(86_400).fill(null);
        for (let cursor = start; cursor < start + DAY; ) {
          const rows = await getJson<Kline[]>(
            `https://data-api.binance.vision/api/v3/klines?symbol=${symbol}&interval=1s&startTime=${cursor}&endTime=${start + DAY - 1}&limit=1000`,
          );
          for (const k of rows) closes[(k[0] - start) / 1000] = +k[4];
          if (rows.length < 1000) break;
          cursor = rows[rows.length - 1]![0] + 1000;
        }
        return { start, closes };
      },
      () => Date.parse(day) + DAY < Date.now() - 60_000,
    ),
  );
  const out: [number, number][] = [];
  for (const { start, closes } of chunks) {
    closes.forEach((c, i) => {
      const t = start + (i + 1) * 1000;
      if (c != null && t > fromMs && t <= toMs) out.push([t, c]);
    });
  }
  return out;
}
