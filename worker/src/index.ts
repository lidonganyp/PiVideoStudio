import './env';
import { createWorkerPoller, DEFAULT_CONFIG, migrate, openDb } from '@pivideo/runtime';
import { runTask } from './runner';

async function main(): Promise<void> {
  const db = openDb();
  migrate(db);
  const poll = createWorkerPoller(db);
  let composing = false;
  let processing = 0;
  let wake: () => void;
  console.log('[pivideo-worker] started');
  for (;;) {
    try {
      // 合成和视频任务独立占用槽位，单个慢下载或长合成不会阻塞其他镜头。
      const slots = DEFAULT_CONFIG.maxProviderConcurrency - processing;
      for (const task of poll(slots, !composing)) {
        const local = task.job.kind === 'compose';
        if (local) composing = true;
        else processing++;
        void runTask(db, task).finally(() => {
          if (local) composing = false;
          else processing--;
          wake();
        });
      }
    } catch (err) {
      console.error('[worker] poll error:', err);
    }
    // 本地任务完成即唤醒。其他进程入队时最多等待一个检查周期。
    await new Promise<void>(done => {
      const timer = setTimeout(done, 250);
      wake = () => { clearTimeout(timer); done(); };
    });
  }
}

main().catch((err) => {
  console.error('[pivideo-worker] fatal:', err);
  process.exit(1);
});
