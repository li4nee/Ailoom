// SPDX-License-Identifier: AGPL-3.0-only
import type { DataSource } from 'typeorm';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { getTestDataSource, resetDatabase } from '../../../test/helpers/db';
import { createUser, createWorkspace } from '../../../test/helpers/factories';
import { RunsRepository } from './runs.repository';

let ds: DataSource;
let runs: RunsRepository;

beforeAll(async () => {
  ds = await getTestDataSource();
});

beforeEach(async () => {
  await resetDatabase(ds);
  runs = new RunsRepository(ds);
});

async function one(sql: string, params: unknown[]): Promise<string> {
  const rows = await ds.query<{ id: string }[]>(`${sql} RETURNING id`, params);
  const id = rows[0]?.id;
  if (id === undefined) throw new Error(`no row from ${sql}`);
  return id;
}

describe('eval run retention (integration)', () => {
  it('deletes expired terminal runs and results while preserving active, latest, baseline, and gate runs', async () => {
    const { user } = await createUser({ ds }, { email: 'eval-ret@example.com' });
    const ws = await createWorkspace({ ds }, user, 'Eval Retention');
    const cred = await one(
      `INSERT INTO provider_credentials (workspace_id, provider, label)
       VALUES ($1, 'mock', 'Eval cred')`,
      [ws.id],
    );
    const dataset = await one(
      `INSERT INTO eval_datasets (workspace_id, name) VALUES ($1, 'Support QA')`,
      [ws.id],
    );
    const caseId = await one(
      `INSERT INTO eval_cases (workspace_id, dataset_id, question)
       VALUES ($1, $2, 'How do I reset?')`,
      [ws.id, dataset],
    );
    const bot = await one(
      `INSERT INTO bots (workspace_id, name, public_key, chat_credential_id, chat_model,
                         embedding_credential_id, embedding_model, embedding_dim, eval_gate)
       VALUES ($1, 'Eval bot', 'pk_eval_ret', $2, 'mock:model', $2, 'local:test', 384, $3::jsonb)`,
      [ws.id, cred, JSON.stringify({ datasetId: dataset, minPassRate: 0.8, maxRegression: 0.05 })],
    );
    const promptVersionId = await one(
      `INSERT INTO prompt_versions (workspace_id, bot_id, version, system_prompt)
       VALUES ($1, $2, 1, 'You are helpful.')`,
      [ws.id, bot],
    );

    const oldDate = new Date('2025-01-01T00:00:00.000Z');
    const midDate = new Date('2025-02-01T00:00:00.000Z');
    const latestDate = new Date('2025-03-01T00:00:00.000Z');
    const cutoff = new Date('2025-06-01T00:00:00.000Z');

    const baseConfig = {
      promptVersionId,
      chatCredentialId: cred,
      chatModel: 'mock:model',
      retrievalThreshold: 0.5,
      retrievalMode: 'vector',
      rerankingEnabled: false,
      queryRewritingEnabled: false,
      answerVerificationEnabled: false,
      comparisonOnly: false,
      embeddingCredentialId: cred,
      embeddingModel: 'local:test',
      embeddingDim: 384,
      knowledgeVersionFingerprint: 'fp1',
      judgeCredentialId: cred,
      judgeModel: 'mock:model',
      judgePromptVersion: 'eval-judge-v1',
      allowPartial: false,
      toolDefinitions: [],
    };

    // 1. Old baseline run referenced by the latest completed run -> must be preserved.
    const retainedBaseline = await one(
      `INSERT INTO eval_runs (workspace_id, bot_id, dataset_id, status, config, created_at, finished_at)
       VALUES ($1, $2, $3, 'completed', $4::jsonb, $5, $5)`,
      [ws.id, bot, dataset, JSON.stringify({ ...baseConfig, promptVersionId: null }), oldDate],
    );

    // 2. Old expired completed run (not latest, not baseline, not gate evidence) -> eligible for deletion.
    const expiredCompleted = await one(
      `INSERT INTO eval_runs (workspace_id, bot_id, dataset_id, status, config, created_at, finished_at)
       VALUES ($1, $2, $3, 'completed', $4::jsonb, $5, $5)`,
      [ws.id, bot, dataset, JSON.stringify({ ...baseConfig, promptVersionId: null }), oldDate],
    );
    await ds.query(
      `INSERT INTO eval_results (workspace_id, run_id, case_id, decision, answer)
       VALUES ($1, $2, $3, 'answered', 'Expired answer')`,
      [ws.id, expiredCompleted, caseId],
    );

    // 3. Old gate-evidence completed run for promptVersionId -> preserved for release gate.
    const gateRun = await one(
      `INSERT INTO eval_runs (workspace_id, bot_id, dataset_id, status, config, summary, created_at, finished_at)
       VALUES ($1, $2, $3, 'completed', $4::jsonb, '{"passRate": 0.9, "inconclusive": false}'::jsonb, $5, $5)`,
      [ws.id, bot, dataset, JSON.stringify(baseConfig), midDate],
    );

    // 4. Old queued/running runs -> must be preserved.
    const queuedRun = await one(
      `INSERT INTO eval_runs (workspace_id, bot_id, dataset_id, status, config, created_at)
       VALUES ($1, $2, $3, 'queued', $4::jsonb, $5)`,
      [ws.id, bot, dataset, JSON.stringify(baseConfig), oldDate],
    );
    const runningRun = await one(
      `INSERT INTO eval_runs (workspace_id, bot_id, dataset_id, status, config, created_at)
       VALUES ($1, $2, $3, 'running', $4::jsonb, $5)`,
      [ws.id, bot, dataset, JSON.stringify(baseConfig), oldDate],
    );

    // 5. Latest completed run for the dataset (even if older than cutoff) -> preserved, and keeps retainedBaseline alive.
    const latestCompleted = await one(
      `INSERT INTO eval_runs (workspace_id, bot_id, dataset_id, status, baseline_run_id, config, created_at, finished_at)
       VALUES ($1, $2, $3, 'completed', $4, $5::jsonb, $6, $6)`,
      [
        ws.id,
        bot,
        dataset,
        retainedBaseline,
        JSON.stringify({ ...baseConfig, promptVersionId: null }),
        latestDate,
      ],
    );

    const first = await runs.deleteExpiredRuns(cutoff, 100);
    expect(first).toEqual({ deletedRuns: 1, deletedResults: 1 });

    // Idempotent on repeated execution.
    const second = await runs.deleteExpiredRuns(cutoff, 100);
    expect(second).toEqual({ deletedRuns: 0, deletedResults: 0 });

    const remainingRuns = await ds.query<{ id: string }[]>(
      `SELECT id FROM eval_runs WHERE workspace_id = $1`,
      [ws.id],
    );
    const remainingIds = new Set(remainingRuns.map((r) => r.id));
    expect(remainingIds.has(expiredCompleted)).toBe(false);
    expect(remainingIds.has(retainedBaseline)).toBe(true);
    expect(remainingIds.has(gateRun)).toBe(true);
    expect(remainingIds.has(queuedRun)).toBe(true);
    expect(remainingIds.has(runningRun)).toBe(true);
    expect(remainingIds.has(latestCompleted)).toBe(true);

    const remainingResults = await ds.query<{ id: string }[]>(
      `SELECT id FROM eval_results WHERE run_id = $1`,
      [expiredCompleted],
    );
    expect(remainingResults).toHaveLength(0);
  });
});
