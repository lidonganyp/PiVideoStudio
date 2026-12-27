import { watch } from 'vue';
import { onBeforeRouteLeave, onBeforeRouteUpdate } from 'vue-router';

/** 只在编辑期间保护尚未保存的内容，不把小说或提示词写入浏览器持久存储。 */
export function useEditGuard(editing: () => boolean, message: string, saving?: () => boolean) {
  function warn(event: BeforeUnloadEvent) {
    event.preventDefault();
    event.returnValue = true;
  }

  watch(editing, (active, _, cleanup) => {
    if (!active) return;
    window.addEventListener('beforeunload', warn);
    cleanup(() => window.removeEventListener('beforeunload', warn));
  });

  const canLeave = () => !editing() || (!saving?.() && window.confirm(message));
  onBeforeRouteLeave(canLeave);
  onBeforeRouteUpdate(canLeave);
}
