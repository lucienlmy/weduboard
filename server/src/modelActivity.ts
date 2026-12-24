import { authRequired } from './auth.js';
import type { TokenUsage } from './harness/modelRouter.js';

interface Activity {
  model: string;
  phase: 'waiting' | 'streaming' | 'image' | 'done' | 'stopped';
  speed: number | null;
  estimated: boolean;
  concurrent: number;
}

type Listener = (activity: Activity | null) => void;
const listeners = new Map<string, Set<Listener>>();
const active = new Map<string, Set<Activity>>();

export function subscribeModelActivity(identity: string, send: Listener) {
  const group = listeners.get(identity) ?? new Set<Listener>();
  listeners.set(identity, group);
  group.add(send);
  send(Array.from(active.get(identity) ?? []).at(-1) ?? null);
  return () => {
    group.delete(send);
    if (!group.size) listeners.delete(identity);
  };
}

// 仅在内存中维护计数。并发时优先展示最近发起的调用，完成后回到仍在运行的调用。
export function startModelActivity(identity: string, model: string, image = false, onSpeed?: (speed: number | null, estimated: boolean) => void) {
  // 未启用体验码的单机工作台也显示本地知识图谱的后台任务。
  if (identity === 'auto-kg' && !authRequired()) identity = 'local-dev';
  const calls = active.get(identity) ?? new Set<Activity>();
  active.set(identity, calls);
  const state: Activity = { model, phase: image ? 'image' : 'waiting', speed: null, estimated: false, concurrent: 0 };
  calls.add(state);
  const start = performance.now();
  let approximate = 0;
  let reported: number | undefined;
  function publish() {
    const current = Array.from(calls).at(-1) ?? state;
    current.concurrent = calls.size;
    for (const send of listeners.get(identity) ?? []) send(current);
  }
  function measure() {
    const tokens = reported ?? approximate;
    // 从发出请求开始计时，包含首包等待，非流式响应与流式响应使用同一口径。
    const elapsed = performance.now() - start;
    state.speed = tokens > 0 && elapsed > 0 ? tokens * 1000 / elapsed : null;
    state.estimated = reported == null && state.speed != null;
    onSpeed?.(state.speed, state.estimated);
  }
  publish();
  const timer = setInterval(() => {
    if (state.phase !== 'streaming') return;
    measure();
    if (Array.from(calls).at(-1) === state) publish();
  }, 500);
  timer.unref();

  return {
    delta(text: string) {
      if (!text) return;
      state.phase = 'streaming';
      // 仅用于流式预览。ASCII 约四字符一个 Token，中文约一字一个，不参与用量或计费。
      for (const char of text) approximate += char.charCodeAt(0) < 128 ? 0.25 : 1;
    },
    usage(usage?: TokenUsage | null) {
      const n = usage?.completion_tokens ?? usage?.output_tokens;
      if (n != null && Number.isSafeInteger(n) && n > 0) reported = n;
    },
    finish(ok: boolean) {
      if (!calls.delete(state)) return;
      clearInterval(timer);
      if (!calls.size) active.delete(identity);
      state.phase = ok ? 'done' : 'stopped';
      measure();
      publish();
    },
  };
}

export type ModelActivity = ReturnType<typeof startModelActivity>;
