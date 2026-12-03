import { BadRequestException, Controller, HttpCode, InternalServerErrorException, Post, Query } from '@nestjs/common';
import { restSql } from '../database/client';
import { ensureRecorder } from '../database/recorder';
import { runLive } from '../trading/engine/live-run';
import { updownTick } from '../trading/engine/live-updown';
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
      setStore(prodStore());
      return runLive(sql, Date.now(), (m) => console.log(m));
    })().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  @Post('updown')
  @HttpCode(200)
  async updown(@Query('minute') minute: string): Promise<string> {
    const start = Number(minute);
    if (!Number.isSafeInteger(start) || start <= 0) throw new BadRequestException('minute must be epoch milliseconds');
    try {
      const sql = restSql();
      await ensureRecorder(sql);
      return String(await updownTick(sql, start));
    } catch (err) {
      throw new InternalServerErrorException((err as Error).message);
    }
  }
}
