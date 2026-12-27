import { ref, shallowRef, computed, onMounted, onUnmounted, watch, type Ref } from 'vue';
import { api, type Project, type Segment, type Job } from './api';
import { errorMessage, jobsChanged, latestVideoJobs, mergeSegmentStatus } from './production';

interface Options {
  editing?: Ref<boolean>;
  latestOnly?: boolean;
}

function isPending(job: Job) {
  return job.status === 'queued' || job.status === 'running';
}

export function useProduction(projectId: string, { editing = ref(false), latestOnly = false }: Options = {}) {
  const project = shallowRef<Project>();
  const segments = shallowRef<Segment[]>([]);
  const jobs = shallowRef<Job[]>([]);
  const videoJobs = computed(() => latestVideoJobs(jobs.value));
  const active = computed(() => jobs.value.some(isPending));
  const action = ref('');
  const refreshing = ref(false);
  const error = ref('');
  const syncError = ref('');
  const busy = computed(() => Boolean(action.value) || refreshing.value);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let controller: AbortController | undefined;
  let disposed = false;

  function stopPolling() {
    clearTimeout(timer);
    controller?.abort();
    controller = undefined;
  }

  function schedulePoll(delay = 5000) {
    clearTimeout(timer);
    if (disposed || document.hidden || editing.value || busy.value || !active.value || controller) return;
    timer = setTimeout(() => void refresh(true), delay);
  }

  // 无变化时只取任务状态，避免反复下载小说、提示词和参考图。
  async function refresh(poll = false) {
    if (disposed || !projectId || (editing.value && !action.value)) return;
    stopPolling();
    const request = new AbortController();
    controller = request;
    refreshing.value = !poll;
    const { signal } = request;
    try {
      const nextJobs = await api.getJobs(projectId, signal, latestOnly);
      if (signal.aborted) return;
      if (!poll || jobsChanged(jobs.value, nextJobs)) {
        // 生成期间只回读状态。任务结束或版本变化时再同步正文、提示词和交付地址。
        let merged: Segment[] | undefined;
        if (poll && nextJobs.some(isPending)) {
          const summary = await api.getSegmentSummary(projectId, signal);
          if (signal.aborted) return;
          merged = mergeSegmentStatus(segments.value, summary);
        }
        if (merged) segments.value = merged;
        else {
          const [p, segs] = await Promise.all([api.getProject(projectId, signal), api.getSegments(projectId, signal)]);
          if (signal.aborted) return;
          project.value = p;
          segments.value = segs;
        }
        jobs.value = nextJobs;
      }
      syncError.value = '';
    } catch (err) {
      if (!signal.aborted) syncError.value = '更新进度失败，请刷新。' + errorMessage(err);
    } finally {
      if (!signal.aborted) {
        controller = undefined;
        refreshing.value = false;
        schedulePoll();
      }
    }
  }

  function replaceSegment(updated: Segment) {
    segments.value = segments.value.map(s => s.id === updated.id ? updated : s);
  }

  async function run(name: string, perform: () => Promise<unknown>, reload = true) {
    if (busy.value || disposed || !projectId) return false;
    stopPolling();
    action.value = name;
    error.value = '';
    try {
      await perform();
      return true;
    } catch (err) {
      error.value = errorMessage(err);
      return false;
    } finally {
      // 部分提交失败也可能已入队，回读权威状态以免重复扣费。
      // 保留被拒绝的手工修订，取消编辑后再读回服务端版本。
      if (error.value ? !editing.value : reload) await refresh();
      action.value = '';
      schedulePoll();
    }
  }

  watch(editing, paused => {
    if (busy.value) return;
    if (paused) stopPolling();
    else if (error.value) void refresh();
    else schedulePoll(0);
  });

  function onVisibilityChange() {
    if (document.hidden) clearTimeout(timer);
    else schedulePoll(0);
  }

  onMounted(() => {
    document.addEventListener('visibilitychange', onVisibilityChange);
    void refresh();
  });
  onUnmounted(() => {
    disposed = true;
    stopPolling();
    document.removeEventListener('visibilitychange', onVisibilityChange);
  });

  return { project, segments, jobs, videoJobs, active, action, busy, error, syncError, run, refresh, replaceSegment };
}
