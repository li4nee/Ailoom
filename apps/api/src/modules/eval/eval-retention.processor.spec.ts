// SPDX-License-Identifier: AGPL-3.0-only
import type { PinoLogger } from 'nestjs-pino';
import { describe, expect, it, vi } from 'vitest';

import { EVAL_RETENTION_BATCH_SIZE, EvalRetentionProcessor } from './eval-retention.processor';
import type { RunsRepository } from './runs.repository';

function createLogger(): { logger: PinoLogger; info: ReturnType<typeof vi.fn> } {
  const info = vi.fn();
  const logger = {
    setContext: vi.fn(),
    info,
  } as unknown as PinoLogger;
  return { logger, info };
}

describe('EvalRetentionProcessor', () => {
  it('skips deletion when olderThanDays is 0', async () => {
    const deleteExpiredRuns = vi.fn();
    const { logger, info } = createLogger();
    const processor = new EvalRetentionProcessor(
      { deleteExpiredRuns } as unknown as RunsRepository,
      logger,
    );

    await processor.handle({ olderThanDays: 0 });

    expect(deleteExpiredRuns).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
  });

  it('deletes in bounded batches until a partial batch and logs aggregate counts only', async () => {
    const deleteExpiredRuns = vi
      .fn()
      .mockResolvedValueOnce({ deletedRuns: EVAL_RETENTION_BATCH_SIZE, deletedResults: 420 })
      .mockResolvedValueOnce({ deletedRuns: 17, deletedResults: 53 });
    const { logger, info } = createLogger();
    const processor = new EvalRetentionProcessor(
      { deleteExpiredRuns } as unknown as RunsRepository,
      logger,
    );

    await processor.handle({ olderThanDays: 180 });

    expect(deleteExpiredRuns).toHaveBeenCalledTimes(2);
    expect(deleteExpiredRuns).toHaveBeenNthCalledWith(
      1,
      expect.any(Date),
      EVAL_RETENTION_BATCH_SIZE,
    );
    expect(deleteExpiredRuns).toHaveBeenNthCalledWith(
      2,
      expect.any(Date),
      EVAL_RETENTION_BATCH_SIZE,
    );
    expect(info).toHaveBeenCalledWith(
      {
        olderThanDays: 180,
        deletedRuns: EVAL_RETENTION_BATCH_SIZE + 17,
        deletedResults: 473,
      },
      'evaluation runs retained',
    );
  });
});
