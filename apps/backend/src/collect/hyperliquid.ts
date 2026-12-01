import { insertRows } from '../database/sql';
import { type MetaAndAssetCtxs, perpContexts } from '../trading/data/hyperliquid-ctx';
import { requestOk, USER_AGENT } from '../trading/data/interval';
import type { Job } from './collectors';

const COLS = ['coin', 't', 'mark_px', 'oracle_px', 'open_interest', 'funding', 'premium', 'day_ntl_vlm'] as const;

/** Hyperliquid serves no open interest history, so it exists only from when this job started. */
export const hyperliquidOpenInterest: Job = async (sql, now) => {
  const init = {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json', 'user-agent': USER_AGENT },
    body: JSON.stringify({ type: 'metaAndAssetCtxs' }),
  };
  const ctxs = perpContexts(JSON.parse((await requestOk('https://api.hyperliquid.xyz/info', init, 3)).text) as MetaAndAssetCtxs);
  const rows = ctxs
    .filter((c) => !c.delisted)
    .map((c) => [c.coin, now, c.markPx, c.oraclePx, c.openInterest, c.funding, c.premium, c.dayNtlVlm]);
  return insertRows(sql, 'hl_perp_ctx', COLS, rows, 'ON CONFLICT (coin, t) DO NOTHING');
};
