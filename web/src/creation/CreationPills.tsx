import { createPortal } from 'react-dom';
import { LessonParticles, progressLabel } from './Generation';
import { useStore } from '../board/useStore';
import { live } from '../board/live';
import { worldToScreen } from '../board/camera';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { getJson, sendJson } from '../persistence/api';
import { Icon } from '../ui/icons';
import { message, root, type Job } from './api';

type BackgroundJob = Pick<Job, 'id' | 'status' | 'prompt' | 'error' | 'progress'> & { updated: number; phase: string; boardId?: string; cardId?: string };
const changed = 'wedu:creation-changed';
const targets = new Map<string, string>();
function rememberTarget(id: string, target?: string) {
  if (target) targets.set(id, target);
  else targets.delete(id);
  try {
    if (target) sessionStorage.setItem('lesson-target:' + id, target);
    else sessionStorage.removeItem('lesson-target:' + id);
  } catch { /* 禁用本地存储时仅在本次页面内保留 */ }
}
function lookupTarget(id: string) {
  try { return sessionStorage.getItem('lesson-target:' + id) || targets.get(id); }
  catch { return targets.get(id); }
}

export function refreshBackground(id: string, target?: string) {
  rememberTarget(id, target);
  window.dispatchEvent(new Event(changed));
}

export async function acknowledge(id: string) {
  await sendJson(root + '/jobs/' + id + '/seen', 'POST', {});
  rememberTarget(id);
  window.dispatchEvent(new Event(changed));
}

function CardParticles({ job }: { job: BackgroundJob }) {
  useSyncExternalStore(live.subscribe, live.getVersion);
  const vp = useStore(s => s.board.viewport);
  const card = useStore(s => s.board.id === job.boardId && job.cardId ? s.getCard(job.cardId) : undefined);
  if (!card) return null;
  const offset = live.cards.get(card.id);
  const p = worldToScreen(vp, { x: card.x + card.w + (offset?.dx ?? 0), y: card.y + (offset?.dy ?? 0) });
  // 绕开后台浮条的 transform，同时让粒子和工具栏在 .app 内按层级排列。
  const app = document.querySelector('.app');
  if (!app) return null;
  return createPortal(
    <div className="lesson-particle-source" style={{ left: p.x, top: p.y + 28 }}><LessonParticles /></div>,
    app,
  );
}

export function CreationPills({ view }: { view: (task: string, prompt: string, target?: string) => void }) {
  const [jobs, setJobs] = useState<BackgroundJob[]>([]);
  const [error, setError] = useState('');
  const [offline, setOffline] = useState(false);
  const [index, setIndex] = useState(0);

  useEffect(() => {
    let timer = 0, revision = 0;
    const refresh = async () => {
      const ticket = ++revision;
      window.clearTimeout(timer);
      try {
        const recent = await getJson<BackgroundJob[]>(root + '/background');
        if (ticket !== revision) return;
        setJobs(recent);
        setOffline(false);
        if (recent.some((job) => job.status === 'running')) timer = window.setTimeout(refresh, 1200);
      } catch {
        if (ticket !== revision) return;
        setOffline(true);
        timer = window.setTimeout(refresh, 10000);
      }
    };
    void refresh();
    window.addEventListener(changed, refresh);
    window.addEventListener('online', refresh);
    window.addEventListener('focus', refresh);
    return () => {
      revision++;
      window.clearTimeout(timer);
      window.removeEventListener(changed, refresh);
      window.removeEventListener('online', refresh);
      window.removeEventListener('focus', refresh);
    };
  }, []);

  const job = jobs[index % jobs.length];
  if (!job) return null;
  const running = job.status === 'running';
  const ready = job.status === 'done';
  const action = async () => {
    setError('');
    try {
      if (running) {
        await sendJson(root + '/jobs/' + job.id, 'DELETE');
        rememberTarget(job.id);
        refreshBackground(job.id);
      } else await acknowledge(job.id);
    } catch (e) {
      setError(message(e));
    }
  };
  const title = running ? '课件后台生成中' : ready ? '互动课件已生成' : '课件生成未完成';
  return (
    <>
    {jobs.map(j => j.cardId && j.status === 'running' && <CardParticles key={j.id} job={j} />)}
    <div className={'bg-run-pill creation-pill ' + (ready ? 'is-done' : running ? 'is-running' : '')} role="status" aria-live="polite">
      {running ? <span className="spinner" /> : <span className={'bg-run-check' + (ready ? '' : ' is-warn')}>
        {ready ? <Icon name="check" size={14} /> : '!'}
      </span>}
      <span className="bg-run-text">
        <strong>{offline ? '等待恢复连接…' : title}</strong>
        <small title={job.prompt}> {error || job.error || (running ? progressLabel(job.progress) + (job.progress?.chars ? ' · ' + job.progress.chars.toLocaleString() + ' 字符' : ' · ' + job.prompt) : job.prompt)}</small>
      </span>
      {running && <span className="bg-run-time">{Math.max(0, Math.floor((Date.now() - job.updated) / 1000))}s</span>}
      {jobs.length > 1 && <button className="btn-plain btn-sm" aria-label="下一项课件任务"
        onClick={() => { setError(''); setIndex((index + 1) % jobs.length); }}>{index % jobs.length + 1}/{jobs.length}</button>}
      <button className={ready ? 'btn-primary btn-sm' : 'btn-plain btn-sm'}
        onClick={() => view(job.id, job.prompt, lookupTarget(job.id))}>{ready ? '打开课件' : '查看进度'}</button>
      {running ? <button className="link-btn danger" onClick={action}>取消生成</button>
        : <button className="icon-btn" aria-label="忽略课件提示" onClick={action}><Icon name="close" size={14} /></button>}
    </div>
    </>
  );
}
