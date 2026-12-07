// SPDX-License-Identifier: AGPL-3.0-only
import { PinoLogger } from 'nestjs-pino';

import { type JobHandler, JobProcessor } from '../../jobs';
import { CONVERSATION_AUTO_CLOSE_JOB } from './conversation-auto-close.job';
import { ConversationAutoCloseService } from './conversation-auto-close.service';

@JobProcessor(CONVERSATION_AUTO_CLOSE_JOB)
export class ConversationAutoCloseProcessor implements JobHandler<Record<string, never>> {
  constructor(
    private readonly autoClose: ConversationAutoCloseService,
    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext(ConversationAutoCloseProcessor.name);
  }

  async handle(): Promise<void> {
    const closed = await this.autoClose.closeDue();
    if (closed > 0) this.logger.info({ closed }, 'idle conversations closed');
  }
}
