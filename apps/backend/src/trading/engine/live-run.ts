import { insertRows, type Sql } from '../../database/sql';
import { ENABLED } from '../core/config';
import { cryptoTick } from './live-crypto';
import { p0Catalog } from './live-p0';
import { weatherTick } from './live-weather';
import { CATALOG_COLS, cryptoDomain, type PaperDomain } from './paper';
import { updownDomain } from './paper-updown';
import { weatherDomain } from './paper-weather';

/** The container's hourly paper tick: weather and crypto trade here, Up/Down and P0 loops trade on the Worker's crons. */
export async function runLive(sql: Sql, now = Date.now(), log: (msg: string) => void = () => {}): Promise<unknown> {
  const report: Record<string, unknown> = {};
  const notes = new Map<string, string>();
  if (ENABLED.paperWeather) report.weather = await weatherTick(sql, now, log);
  if (ENABLED.paperCrypto) {
    const crypto = await cryptoTick(sql, now, log);
    for (const s of crypto.skipped) notes.set(`crypto:${s.strategy}`, s.reason);
    report.crypto = crypto;
  }
  for (const d of [cryptoDomain, weatherDomain, updownDomain, p0Catalog] as Pick<PaperDomain, 'id' | 'catalog'>[]) {
    await sql.run('DELETE FROM paper_strategies WHERE domain = ?', [d.id]);
    await insertRows(
      sql,
      'paper_strategies',
      CATALOG_COLS,
      d.catalog().map((c) => [d.id, c.strategy, c.enabled ? 1 : 0, notes.get(`${d.id}:${c.strategy}`) ?? c.note, JSON.stringify(c.params), now]),
    );
  }
  return report;
}
