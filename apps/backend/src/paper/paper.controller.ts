import { Controller, HttpCode, Post } from '@nestjs/common';
import { restSql } from '../database/client';
import { ensureRecorder } from '../database/recorder';
import { runPaper } from '../trading/engine/paper';
import { prodStore, setStore } from '../trading/data/store';

@Controller('internal')
export class PaperController {
  private running: Promise<unknown> | null = null;

  @Post('paper')
  @HttpCode(200)
  async paper(): Promise<unknown> {
    this.running ??= (async () => {
      const sql = restSql();
      await ensureRecorder(sql);
      setStore(prodStore(sql));
      return runPaper(sql, Date.now(), (m) => console.log(m));
    })().finally(() => {
      this.running = null;
    });
    return this.running;
  }
}
