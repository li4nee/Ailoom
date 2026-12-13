// SPDX-License-Identifier: AGPL-3.0-only
import { PinoLogger } from 'nestjs-pino';

import { type JobHandler, JobProcessor } from '../../jobs';
import { EVAL_RUN_RETENTION_JOB, type EvalRunRetentionPayload } from './eval.jobs';
import { RunsRepository } from './runs.repository';

export const EVAL_RETENTION_BATCH_SIZE = 100;
export const EVAL_RETENTION_MAX_BATCHES = 50;

/** Hard-deletes expired evaluation runs in bounded batches, idempotently. */
@JobProcessor(EVAL_RUN_RETENTION_JOB)
export class EvalRetentionProcessor implements JobHandler<EvalRunRetentionPayload> {
  constructor(
    private readonly runs: RunsRepository,
    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext(EvalRetentionProcessor.name);
  }

  async handle(payload: EvalRunRetentionPayload): Promise<void> {
    if (payload.olderThanDays <= 0) return;

    const cutoff = new Date(Date.now() - payload.olderThanDays * 86_400_000);
    let totalDeletedRuns = 0;
    let totalDeletedResults = 0;

    for (let batch = 0; batch < EVAL_RETENTION_MAX_BATCHES; batch++) {
      const { deletedRuns, deletedResults } = await this.runs.deleteExpiredRuns(
        cutoff,
        EVAL_RETENTION_BATCH_SIZE,
      );
      totalDeletedRuns += deletedRuns;
      totalDeletedResults += deletedResults;
      if (deletedRuns < EVAL_RETENTION_BATCH_SIZE) break;
    }

    this.logger.info(
      {
        olderThanDays: payload.olderThanDays,
        deletedRuns: totalDeletedRuns,
        deletedResults: totalDeletedResults,
      },
      'evaluation runs retained',
    );
  }
}
