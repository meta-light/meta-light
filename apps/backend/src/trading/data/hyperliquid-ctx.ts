export interface RawAssetCtx {
  funding: string;
  openInterest: string;
  markPx: string;
  oraclePx: string;
  premium: string | null;
  dayNtlVlm: string;
}

export type MetaAndAssetCtxs = [{ universe: { name: string; isDelisted?: boolean }[] }, RawAssetCtx[]];

export interface PerpCtx {
  coin: string;
  delisted: boolean;
  markPx: number;
  oraclePx: number;
  /** In coins, not dollars. */
  openInterest: number;
  /** Hourly rate. */
  funding: number;
  premium: number | null;
  dayNtlVlm: number;
}

/** The API returns `universe` and the contexts as parallel arrays. */
export function perpContexts([meta, ctxs]: MetaAndAssetCtxs): PerpCtx[] {
  if (!Array.isArray(meta?.universe) || !Array.isArray(ctxs) || meta.universe.length !== ctxs.length) {
    throw new Error(`unexpected metaAndAssetCtxs payload: ${JSON.stringify([meta, ctxs]).slice(0, 300)}`);
  }
  return meta.universe.map((a, i) => {
    const c = ctxs[i]!;
    return {
      coin: a.name,
      delisted: a.isDelisted === true,
      markPx: +c.markPx,
      oraclePx: +c.oraclePx,
      openInterest: +c.openInterest,
      funding: +c.funding,
      premium: c.premium == null ? null : +c.premium,
      dayNtlVlm: +c.dayNtlVlm,
    };
  });
}

/**
 * Today's top `top` live perps by rolling 24h notional volume, as `COIN-USD` like `hyperliquidDailyBars`. The
 * backtest's `rankUniverse` ranks on 30 days and needs 90 days of age, so the two can disagree on new listings
 * and one-day volume spikes.
 */
export function liveUniverse(ctxs: readonly PerpCtx[], top: number, exclude: readonly string[] = []): string[] {
  const skip = new Set(exclude.map((a) => a.toUpperCase()));
  return ctxs
    .filter((c) => !c.delisted && c.dayNtlVlm > 0 && !skip.has(`${c.coin}-USD`.toUpperCase()))
    .sort((a, b) => b.dayNtlVlm - a.dayNtlVlm || a.coin.localeCompare(b.coin))
    .slice(0, top)
    .map((c) => `${c.coin}-USD`);
}
