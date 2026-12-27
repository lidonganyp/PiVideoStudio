// pnpm --filter @pivideo/worker exec tsx test/queue-poll-bench.ts
// 内存数据库，比较相同项目的历史查询、空闲调度及等待同场景首帧时的重复调度。
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { openDb, migrate, listJobsByProject } from '../../runtime/src/store';
import { claimComposeJob, claimVideoJobs, createWorkerPoller, DEFAULT_CONFIG, recoverStaleJobs } from '../../runtime/src/queue';

const db = openDb(':memory:');
migrate(db);
process.env.ENABLE_FIRST_FRAME_CHAIN = 'true';
const config = { ...DEFAULT_CONFIG, maxProviderConcurrency: 4, maxConcurrencyPerProject: 4 };
db.exec(`INSERT INTO video_projects (id,title,created_at,updated_at) VALUES ('p','测试','','')`);
const segment = db.prepare(`INSERT INTO video_segments (id,project_id,seq_order,scene_summary,source_text,status)
  VALUES (?,'p',?,'长街','风起。','queued')`);
const job = db.prepare(`INSERT INTO video_jobs (id,project_id,segment_id,kind,provider,created_at,updated_at,status)
  VALUES (?, 'p', ?, 't2v', 'mock', ?, '', ?)`);
db.exec('BEGIN');
for (let i = 0; i < 10_000; i++) {
  if (i < 100) segment.run(String(i), i);
  job.run(String(i), String(i % 100), new Date(i).toISOString(), 'succeeded');
}
db.exec('COMMIT');

function measure(label: string, run: () => void, repetitions = 1) {
  const times = [];
  for (let i = 0; i < 35; i++) {
    const start = performance.now();
    for (let j = 0; j < repetitions; j++) run();
    if (i >= 5) times.push((performance.now() - start) / repetitions);
  }
  times.sort((a,b) => a-b);
  console.log({ label, medianMs: (times[14] + times[15]) / 2, p95Ms: times[28] });
}

function previousPoll() {
  recoverStaleJobs(db);
  assert.equal(claimComposeJob(db), undefined);
  assert.equal(claimVideoJobs(db, 4, config).length, 0);
}

function comparePoll(label: string) {
  measure(label + ' · 旧轮询', previousPoll, label === '空闲' ? 100 : 1);
  const poll = createWorkerPoller(db, config);
  measure(label + ' · 新轮询', () => assert.equal(poll(4, true).length, 0), 100);
}

measure('每镜最新任务 · 读取全部历史后筛选', () => {
  const rows = listJobsByProject(db, 'p');
  const latest = new Map(rows.map(row => [row.segmentId, row.id]));
  assert.equal(latest.size, 100);
});
measure('每镜最新任务 · 索引查询', () => {
  const rows = listJobsByProject(db, 'p', true);
  assert.equal(rows.length, 100);
  assert.equal(rows[0].id, '9900');
});
comparePoll('空闲');

db.exec('BEGIN');
for (let i = 0; i < 1000; i++) {
  if (i >= 100) segment.run(String(i), i);
  job.run('q' + i, String(i), new Date(i).toISOString(), 'queued');
}
db.exec(`UPDATE video_jobs SET status='running', provider_job_id='accepted', lease_until=4102444800000 WHERE id='q0';
  UPDATE video_segments SET status='polling' WHERE id='0';
  COMMIT`);
comparePoll('999 镜等待尾帧');
db.close();
