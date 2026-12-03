import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ENABLED } from '../trading/core/config';

@Injectable()
export class TelegramService implements OnModuleInit {
  private readonly logger = new Logger(TelegramService.name);

  async onModuleInit() {
    if (!ENABLED.telegram) return;
    const { initTelegram } = await import('@meta-light/utils/telegram');
    await initTelegram();
    this.logger.log('Telegram service enabled');
  }
}
