import { insertRows } from '../database/sql';
import { getJsonText } from '../trading/data/interval';
import type { Job } from './collectors';

const PERIOD_S = 900;
const ASSETS = ['btc', 'eth'];
const DEPTH_BAND = 0.05;
const COLS = ['asset', 'open_ms', 't', 'best_bid', 'best_ask', 'bid_size', 'ask_size', 'bid_depth', 'ask_depth', 'last'] as const;

interface Level {
  price: string;
  size: string;
}

export interface Book {
  timestamp: string;
  bids: Level[];
  asks: Level[];
  last_trade_price?: string;
}

export interface BookRow {
  bestBid: number | null;
  bestAsk: number | null;
  bidSize: number;
  askSize: number;
  bidDepth: number;
  askDepth: number;
}

/** Best quotes on Up and the size resting within `DEPTH_BAND` of each. The CLOB's level order is not part of its contract. */
export function summarize(book: Pick<Book, 'bids' | 'asks'>): BookRow {
  const side = (levels: Level[], better: (a: number, b: number) => boolean) => {
    const ls = levels.map((l) => [+l.price, +l.size] as const);
    const best = ls.reduce<number | null>((b, [p]) => (b == null || better(p, b) ? p : b), null);
    const at = (pred: (p: number) => boolean) => ls.filter(([p]) => pred(p)).reduce((s, [, q]) => s + q, 0);
    return { best, size: best == null ? 0 : at((p) => p === best), depth: best == null ? 0 : at((p) => Math.abs(p - best) <= DEPTH_BAND + 1e-9) };
  };
  const b = side(book.bids, (a, x) => a > x);
  const a = side(book.asks, (p, x) => p < x);
  return { bestBid: b.best, bestAsk: a.best, bidSize: b.size, askSize: a.size, bidDepth: b.depth, askDepth: a.depth };
}

/**
 * The Up book of the live 15m BTC and ETH markets. Polymarket keeps no book history for these, and the trade prints
 * alone cannot say what a taker would have paid, so this records it from now on.
 */
export const updownBooks: Job = async (sql, now) => {
  const openMs = Math.floor(now / 1000 / PERIOD_S) * PERIOD_S * 1000;
  const rows = await Promise.all(
    ASSETS.map(async (asset) => {
      const slug = `${asset}-updown-15m-${openMs / 1000}`;
      const [event] = await getJsonText<{ markets: { outcomes: string; clobTokenIds: string }[] }[]>(
        `https://gamma-api.polymarket.com/events?slug=${slug}`,
      );
      const m = event?.markets[0];
      if (!m || JSON.parse(m.outcomes)[0] !== 'Up') return null;
      const up = (JSON.parse(m.clobTokenIds) as string[])[0]!;
      const book = await getJsonText<Book>(`https://clob.polymarket.com/book?token_id=${up}`);
      const s = summarize(book);
      const last = book.last_trade_price == null ? null : +book.last_trade_price;
      return [asset.toUpperCase(), openMs, Number(book.timestamp) || now, s.bestBid, s.bestAsk, s.bidSize, s.askSize, s.bidDepth, s.askDepth, last];
    }),
  );
  return insertRows(sql, 'updown_books', COLS, rows.filter((r) => r != null), 'ON CONFLICT (asset, open_ms, t) DO NOTHING');
};
