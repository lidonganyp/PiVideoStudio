// pnpm --filter @pivideo/worker exec tsx test/queue-bench.ts [1|10]
// 仅测内存 SQLite 队列的一轮取任务，不含写入、模型调用或视频合成。
import { strict as assert } from 'node:assert';
import { performance } from 'node:perf_hooks';
import { migrate, openDb } from '../../runtime/src/store/db';
import { DEFAULT_CONFIG, selectNextBatch } from '../../runtime/src/queue';

const projects = process.argv[2] === '1' ? 1 : 10;
process.env.ENABLE_FIRST_FRAME_CHAIN = 'false';
for (const count of [100, 1_000, 10_000]) {
  const db = openDb(':memory:');
  migrate(db);
  db.exec('BEGIN');
  const project = db.prepare(`INSERT INTO video_projects (id,title,created_at,updated_at) VALUES (?, 'P', '', '')`);
  const segment = db.prepare(`INSERT INTO video_segments (id,project_id,seq_order,source_text,status) VALUES (?,?,?,'小说原文','queued')`);
  const job = db.prepare(`INSERT INTO video_jobs (id,project_id,segment_id,kind,provider,created_at,updated_at) VALUES (?, ?, ?, 't2v', 'mock', ?, '')`);
  for (let i = 0; i < count; i++) {
    const projectId = String(i % projects);
    if (i < projects) project.run(projectId);
    segment.run(String(i), projectId, Math.floor(i / projects) + 1);
    job.run(String(i), projectId, String(i), new Date(i).toISOString());
  }
  db.exec('COMMIT');
  const samples = [];
  const config = { ...DEFAULT_CONFIG, maxProviderConcurrency: 4, maxConcurrencyPerProject: 4 };
  for (let i = 0; i < 55; i++) {
    const start = performance.now();
    const picked = selectNextBatch(db, config);
    const elapsed = performance.now() - start;
    assert.deepEqual(picked.map(x => x.jobId), ['0', '1', '2', '3']);
    if (i >= 5) samples.push(elapsed);
  }
  samples.sort((a, b) => a - b);
  console.log({ projects, count, medianMs: (samples[24] + samples[25]) / 2, p95Ms: samples[47] });
  db.close();
}
