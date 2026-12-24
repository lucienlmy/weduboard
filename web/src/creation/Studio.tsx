import { cardBox, cardBoxes, inkBoxes } from '../cards/arrange';
import { placeColumn, unionBox } from '../cards/layout';
import { fitBBox } from '../board/camera';
import { reveal } from '../fx/RevealOverlay';
import { drawCover } from './cover';
import { sourceFromQuestion } from '../ai/compose';
import { MathText } from '../ui/MathText';
import { QuestionFigureView } from '../figures/QuestionFigureView';
import { Icon } from '../ui/icons';
import { Generation, progressLabel } from './Generation';
import { createPortal } from 'react-dom';
import { CreationPills, acknowledge, refreshBackground } from './CreationPills';
import { useEffect, useRef, useState } from 'react';
import { flushAutosave } from '../persistence/autosave';
import { getJson, sendJson } from '../persistence/api';
import { store } from '../board/store';
import { uid } from '../lib/id';
import { ui } from '../ui/uiStore';
import { downloadBlob, safeName } from '../export/download';
import { ExternalLink } from '../ui/ExternalLink';
import {
  watchProgress,
  loadVersion,
  message,
  requestId,
  root,
  type CardSource,
  type Input,
  type Job,
  type Summary,
  type Version,
} from './api';
import { decodeBlob, registerAsset, type Drawable } from '../images/assets';
import { makeAssetId, readDimensions, sniffKind } from '../images/imageFormat';
import { Frame } from './Frame';
import './studio.css';

const experiments: [RegExp, string, string][] = [
  [/椭圆|圆锥曲线|抛物线|双曲线/, '圆锥曲线', 'conic'],
  [/函数|斜率|截距/, '函数实验室', 'func'],
  [/浮力|浮沉/, '浮力', 'float'],
  [/原子|电子层/, '原子模型', 'atom'],
  [/地球|四季/, '地球', 'earth'],
  [/细胞/, '细胞', 'cell'],
  [/波动|干涉|声波/, '波动', 'waves'],
  [/元素周期/, '元素周期表', 'periodic'],
];
const date = (ms: number) =>
  new Date(ms).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const modes = { linear: '本地模板', ai: 'AI 生成', edit: '源码修改', restore: '恢复版本' };
type Thumbnail = { blob: Blob; source: Drawable };
async function decodeThumbnail(blob: Blob | null): Promise<Thumbnail | null> {
  if (!blob) return null;
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const size = readDimensions('jpeg', bytes);
  if (sniffKind(bytes) !== 'jpeg' || !size || size.width > 960 || size.height > 960) return null;
  return { blob, source: await decodeBlob(blob) };
}

function saveThumbnail(image?: Thumbnail | null) {
  if (!image) return;
  const { blob, source } = image;
  const id = makeAssetId(uid('cover'));
  registerAsset(
    { id, blob, mime: blob.type, width: source.width, height: source.height, bytes: blob.size, createdAt: Date.now() },
    source,
  );
  return id;
}

type Start = { card?: CardSource; point: string; id?: string; target?: string; task?: string };
export function Studio({ select }: { select: () => void }) {
  const [start, setStart] = useState<Start>();
  useEffect(() => {
    const open = (e: Event) => {
      if (store.board.tutorial) return;
      ui.setKnowledgeOpen(false);
      ui.closeKnowledgeGraph();
      setStart((e as CustomEvent<Start>).detail);
    };
    window.addEventListener('wedu:studio', open);
    return () => window.removeEventListener('wedu:studio', open);
  }, []);
  return start ? (
    createPortal(<Editor start={start} close={() => setStart(undefined)} select={select} />, document.body)
  ) : (
    <CreationPills view={(task, point, target) => setStart({ task, point, target })} />
  );
}

function Editor({ start, close, select }: { start: Start; close: () => void; select: () => void }) {
  const [list, setList] = useState<Summary[]>([]);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [version, setVersion] = useState<Version>();
  const [prompt, setPrompt] = useState(start.point);
  const [card, setCard] = useState(start.card);
  const q = card?.question;
  const [attach, setAttach] = useState(!start.card?.question.figure?.image?.ai?.spec);
  const [reference, setReference] = useState(Boolean(start.card?.reviewed));
  const figureId = attach ? q?.figure?.image?.assetId : undefined;
  const [source, setSource] = useState('');
  const [editing, edit] = useState(false);
  const [filter, search] = useState('');
  const [library, showLibrary] = useState(false);
  const [busy, wait] = useState(Boolean(start.task));
  const [task, track] = useState(start.task ?? '');
  const [live, setLive] = useState<Job['progress']>();
  const [generating, setGenerating] = useState(Boolean(start.task));
  const [phase, setPhase] = useState('');
  const [error, fail] = useState('');
  const [full, expand] = useState(false);
  const [compare, compareWith] = useState(true);
  const [k, slope] = useState(1),
    [b, intercept] = useState(0);
  const [template, showTemplate] = useState(false);
  const [rename, name] = useState('');
  const [target, setTarget] = useState(start.target);
  const [thumbnail, setThumbnail] = useState<Thumbnail | null>();
  useEffect(() => {
    if (!version || thumbnail !== undefined) return;
    const timer = window.setTimeout(() => setThumbnail(null), 2000);
    return () => clearTimeout(timer);
  }, [version, thumbnail]);
  const capture = async (blob: Blob | null) => {
    const ticket = seq.current;
    const image = await decodeThumbnail(blob).catch(() => null);
    if (ticket === seq.current) setThumbnail(image);
  };
  const seq = useRef(0);
  const aspect = useRef(5 / 3);
  const dialog = useRef<HTMLDialogElement>(null);
  const history = list.filter((v) => v.work === version?.work);
  const latest = [...new Map([...list].reverse().map((v) => [v.work, v])).values()].sort(
    (a, b) => b.created - a.created,
  );
  const dirty = version && (source !== version.html || rename !== version.title);
  const discard = () => {
    setSource(version?.html ?? '');
    name(version?.title ?? '');
    fail('');
  };
  const abandon = () => {
    if (!dirty) return true;
    fail('请先保存新版或放弃修改。');
    return false;
  };
  const dismiss = () => {
    if (abandon()) close();
  };
  const load = async (id?: string) => {
    const n = ++seq.current;
    const v = id ? await loadVersion(id) : undefined;
    if (seq.current !== n) return;
    aspect.current = 5 / 3;
    setThumbnail(undefined);
    setVersion(v);
    setCard(undefined);
    setSource(v?.html ?? '');
    name(v?.title ?? '');
    setPrompt('');
    edit(false);
    showTemplate(false);
    fail('');
  };
  async function refresh() {
    const [versions, recent] = await Promise.all([getJson<Summary[]>(root), getJson<Job[]>(root + '/jobs')]);
    setList(versions);
    setJobs(recent);
  }
  useEffect(() => {
    const d = dialog.current!;
    d.showModal();
    refresh().catch((e) => fail(message(e)));
    if (start.id) load(start.id).catch((e) => fail(message(e)));
    return () => {
      d.close();
      seq.current++;
    };
  }, [start.id]);
  useEffect(() => {
    if (!task && !jobs.some((j) => j.status === 'running')) return;
    let disposed = false,
      timer = 0;
    const controller = new AbortController();
    const update = (next: NonNullable<Job['progress']>) => {
      if (!disposed)
        setLive((prev) => (prev && prev.started === next.started && prev.revision > next.revision ? prev : next));
    };
    // 断流时仍由任务轮询恢复最新正文和最终结果。
    if (task) void watchProgress(task, controller.signal, update).catch(() => {});
    const poll = async () => {
      try {
        if (!task) {
          await refresh();
          return;
        }
        const job = await getJson<Job>(root + '/jobs/' + task);
        if (disposed) return;
        if (job.progress) update(job.progress);
        setPhase(job.result ? '正在载入…' : progressLabel(job.progress));
        if (job.status !== 'running') {
          if (job.result) await load(job.result);
          else fail(job.error || '任务未完成');
          if (disposed) return;
          if (job.input.mode === 'ai') void acknowledge(task).catch(() => {});
          track('');
          wait(false);
          await refresh();
          return;
        }
      } catch (e) {
        if (!disposed) {
          fail(message(e));
          track('');
          wait(false);
        }
        return;
      }
      if (!disposed) timer = window.setTimeout(poll, 900);
    };
    timer = window.setTimeout(poll, task ? 100 : 1500);
    return () => {
      disposed = true;
      controller.abort();
      clearTimeout(timer);
    };
  }, [task, jobs]);
  async function submit(input: Input) {
    if (busy) return;
    wait(true);
    setGenerating(input.mode === 'ai');
    setLive(undefined);
    setPhase('正在提交…');
    fail('');
    const id = requestId();
    try {
      if (input.question?.figureId) await flushAutosave();
      await sendJson(root + '/jobs', 'POST', { ...input, id });
      if (input.mode === 'ai') refreshBackground(id, target);
      track(id);
    } catch (e) {
      wait(false);
      fail(message(e));
    }
  }
  function generate() {
    if (!q) return submit({ mode: 'ai', parent: version?.id, prompt });
    const source = sourceFromQuestion(q);
    return submit({
      mode: 'ai', prompt,
      origin: { boardId: store.board.id, cardId: card.id },
      question: {
        ...source,
        figure: source.figure || q.figure?.image?.ai?.summary?.slice(0, 1500),
        requiresFigure: q.figure?.required,
        figureId,
        reference: card.reviewed && reference ? { answer: q.answer, explanation: q.explanation } : undefined,
      },
    });
  }
  async function retry(id: string) {
    const job = await getJson<Job>(root + '/jobs/' + id);
    setCard(undefined);
    setPrompt(job.input.prompt);
    await submit(job.input);
  }
  function insert(replace = false) {
    if (!version || store.board.tutorial) return;
    if (replace && target) {
      const old = store.getElement(target);
      if (old?.kind !== 'creation') {
        fail('原课件已移除');
        return;
      }
      const assetId = saveThumbnail(thumbnail) ?? (old.versionId === version.id ? old.assetId : undefined);
      store.commitUpdate([{ ...old, versionId: version.id, title: version.title, assetId }]);
    } else {
      const vp = store.board.viewport,
        id = uid('demo_');
      const ratio = Math.min(3, Math.max(0.45, aspect.current));
      const w = Math.min(innerWidth * 0.84, Math.max(180, innerHeight - 164) * ratio) / vp.zoom;
      const h = w / ratio;
      const source = version.origin?.boardId === store.board.id ? store.getCard(version.origin.cardId) : undefined;
      const anchor = source && cardBox(source);
      const box = anchor
        ? placeColumn(anchor, [h], [...cardBoxes(), ...inkBoxes()], { w })[0]
        : { x: vp.x + (innerWidth / vp.zoom - w) / 2, y: vp.y + (innerHeight / vp.zoom - h) / 2, w, h };
      const lesson = {
        ...box, id, kind: 'creation' as const, sourceCardId: source?.id,
        assetId: saveThumbnail(thumbnail), versionId: version.id, title: version.title, createdAt: Date.now(),
      };
      store.commitAdd([lesson]);
      if (anchor) {
        const bounds = unionBox([anchor, box])!;
        store.setViewport(fitBBox({
          minX: bounds.x, minY: bounds.y, maxX: bounds.x + bounds.w, maxY: bounds.y + bounds.h,
        }, innerWidth, innerHeight, 64, vp.zoom));
      }
      if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
        const mask = document.createElement('canvas');
        mask.width = 480;
        mask.height = Math.round(mask.width / ratio);
        const ctx = mask.getContext('2d');
        if (ctx) {
          ctx.scale(mask.width / w, mask.height / h);
          drawCover(ctx, { ...lesson, x: 0, y: 0 }, lesson.title);
          reveal.figure(mask, box);
        }
      }
      select();
      store.setSelection([id]);
    }
    // 缩略图和白板引用一起立即保存，避免紧接着修改并刷新时丢失目标。
    void flushAutosave();
    close();
  }
  async function download() {
    if (!version) return;
    const { document } = await getJson<{ document: string }>(root + '/versions/' + version.id + '?export=1');
    downloadBlob(new Blob([document], { type: 'text/html;charset=utf-8' }), safeName(version.title) + '.html');
  }
  const lab = experiments.find(([test]) => test.test(prompt + ' ' + (version?.title || '')));
  const report = (e: unknown) => fail(message(e));
  const pick = (id?: string) => {
    if (busy || !abandon()) return;
    if (!id || list.find((row) => row.id === id)?.work !== version?.work) setTarget(undefined);
    load(id).catch(report);
  };
  const query = filter.trim().toLowerCase();
  const links = latest.filter((v) => (v.title + v.prompt).toLowerCase().includes(query));
  const pendingJobs = jobs
    .filter(
      (job, i) =>
        job.status !== 'done' &&
        job.id !== task &&
        (job.status === 'running' || jobs.findIndex((other) => other.prompt === job.prompt) === i),
    )
    .slice(0, 4);
  return (
    <dialog
      className={'creation-studio' + (full ? ' studio-full' : '')}
      ref={dialog}
      onCancel={(e) => {
        e.preventDefault();
        if (full) expand(false);
        else if (library) showLibrary(false);
        else dismiss();
      }}
      onKeyDown={(e) => e.stopPropagation()}
      onKeyUp={(e) => e.stopPropagation()}
      aria-label="AI 创作"
    >
      <header>
        <i className="studio-mark">
          <Icon name="spark" />
        </i>
        <strong>AI 创作</strong>
        <span>互动课件</span>
        <div className="spacer" />
        <button className="library-toggle" aria-expanded={library} onClick={() => showLibrary(!library)}>
          <Icon name="folder" size={16} />
          课件库
        </button>
        {version && (
          <>
            <button disabled={!!dirty} onClick={() => download().catch(report)}>
              <Icon name="download" size={16} />
              导出 HTML
            </button>
            {target && (
              <button
                className="primary"
                disabled={!!dirty || busy || thumbnail === undefined}
                onClick={() => insert(true)}
              >
                更新原课件
              </button>
            )}
            <button
              className={target ? '' : 'primary'}
              disabled={!!dirty || busy || thumbnail === undefined}
              onClick={() => insert()}
            >
              <Icon name="plus" size={16} />
              {target ? '另插一份' : '插入白板'}
            </button>
          </>
        )}
        {busy && !dirty && <button onClick={dismiss}>后台运行</button>}
        <button onClick={dismiss} aria-label="关闭创作">
          <Icon name="close" size={18} />
        </button>
      </header>
      <aside className="studio-create" aria-label="创作设置">
        <div className="studio-row">
          <strong>{card ? '题目讲解' : version ? '继续修改' : '新建演示'}</strong>
          <button className="studio-new" disabled={busy} onClick={() => pick()}>
            <Icon name="plus" size={15} />
            新建
          </button>
        </div>
        <textarea
          autoFocus
          aria-label="课件需求"
          rows={6}
          value={prompt}
          disabled={busy}
          maxLength={4000}
          placeholder={
            version ? '例如：保留现有演示，放大主图，增加慢放和轨迹对比…' : '例如：用滑块演示单摆摆长与周期的关系'
          }
          onChange={(e) => setPrompt(e.target.value)}
        />

        {q && card && (
          <div className="studio-materials">
            {q.figure?.image && <label><input type="checkbox" checked={attach} disabled={busy}
              onChange={e => setAttach(e.target.checked)} />附上题图，使用识图模型</label>}
            {card.reviewed ? <label><input type="checkbox" checked={reference} disabled={busy}
              onChange={e => setReference(e.target.checked)} />参考已核对的答案与解析</label>
              : <small>本题待审核，不发送原答案和解析。</small>}
            {q.figure?.required && !figureId && !q.figure.image?.ai?.spec &&
              <small>本题依赖配图，请补充图形条件或附上题图。</small>}
          </div>
        )}
        <button
          className="primary"
          disabled={busy || !prompt.trim() || !!dirty}
          onClick={generate}
        >
          <Icon name="spark" size={16} />
          {busy ? phase || '正在处理…' : card ? '生成解题课件' : version ? 'AI 修改并保存新版' : '快速生成演示'}
        </button>
        <small>将向模型发送需求{card ? '、题干、选项、知识点和可用的题图描述' : version ? '和当前源码' : ''}，请先移除个人信息。</small>
        {version && !busy && (
          <div className="studio-suggestions">
            <strong>快捷修改</strong>
            {['放大主图', '增加对比', '添加慢放', '优化配色'].map((s) => (
              <button
                key={s}
                disabled={!!dirty}
                onClick={() => {
                  setPrompt((value) => [value.trim(), s].filter(Boolean).join('，').slice(0, 4000));
                  dialog.current?.querySelector<HTMLTextAreaElement>('.studio-create textarea')?.focus();
                }}
              >
                {s}
              </button>
            ))}
          </div>
        )}
        {task && <button onClick={() => sendJson(root + '/jobs/' + task, 'DELETE').catch(report)}>取消生成</button>}
        {!version && !card && (
          <>
            <button disabled={busy} onClick={() => showTemplate(!template)}>
              一次函数模板 · 无需模型 {template ? '−' : '＋'}
            </button>
            {template && (
              <>
                <label>
                  斜率 k　{k}
                  <input type="range" min="-5" max="5" step=".1" value={k} onChange={(e) => slope(+e.target.value)} />
                </label>
                <label>
                  截距 b　{b}
                  <input
                    type="range"
                    min="-5"
                    max="5"
                    step=".1"
                    value={b}
                    onChange={(e) => intercept(+e.target.value)}
                  />
                </label>
                <label>
                  <input type="checkbox" checked={compare} onChange={(e) => compareWith(e.target.checked)} /> 加入对照线
                </label>
                <button
                  disabled={busy}
                  onClick={() =>
                    submit({
                      mode: 'linear',
                      k,
                      b,
                      compare,
                      prompt: '一次函数 k=' + k + '，b=' + b + (compare ? '，加入对照线' : ''),
                    })
                  }
                >
                  使用模板创建
                </button>
              </>
            )}
          </>
        )}
        {lab && <ExternalLink href={'https://wedulab.com/labs/' + lab[2]}>WeduLab · {lab[1]} ↗</ExternalLink>}
        {error && (
          <div role="alert" className="studio-alert">
            {error}
          </div>
        )}
        {!!pendingJobs.length && <strong className="studio-tasks">最近任务</strong>}
        {pendingJobs.map((j) => (
          <button
            className="studio-job"
            title={j.prompt}
            key={j.id}
            disabled={busy}
            onClick={() => {
              if (!abandon()) return;
              if (j.status === 'running') {
                wait(true);
                setGenerating(true);
                setPrompt(j.prompt);
                setLive(undefined);
                track(j.id);
              } else retry(j.id).catch(report);
            }}
          >
            {j.status === 'running' ? '查看进度' : '重试'} · {j.prompt.slice(0, 22)}
          </button>
        ))}
      </aside>
      <main>
        {busy && generating ? (
          <Generation live={live} prompt={prompt} checking={phase === '正在载入…'} />
        ) : version ? (
          <>
            <div className="studio-row studio-preview-bar">
              <input
                aria-label="课件标题"
                maxLength={80}
                value={rename}
                disabled={busy}
                onChange={(e) => name(e.target.value)}
              />
              <details className="studio-history">
                <summary>
                  <Icon name="history" size={15} />
                  历史版本 · v{history.length - history.findIndex((v) => v.id === version.id)}
                </summary>
                <div>
                  {history.map((v, i) => (
                    <button
                      key={v.id}
                      disabled={busy}
                      aria-pressed={v.id === version.id}
                      onClick={(e) => {
                        e.currentTarget.closest('details')?.removeAttribute('open');
                        pick(v.id);
                      }}
                    >
                      v{history.length - i} · {date(v.created)} {modes[v.mode]}
                      <small>{v.prompt.slice(0, 60)}</small>
                    </button>
                  ))}
                </div>
              </details>
              {history[0]?.id !== version.id && (
                <button
                  disabled={busy || !!dirty}
                  onClick={() =>
                    submit({ mode: 'restore', parent: version.id, prompt: '恢复 ' + date(version.created) + ' 的版本' })
                  }
                >
                  恢复此版
                </button>
              )}
              <button onClick={() => edit(!editing)}>{editing ? '预览已保存版' : '源码'}</button>
              {dirty && (
                <button disabled={busy} onClick={discard}>
                  放弃修改
                </button>
              )}
              {dirty && (
                <button
                  disabled={busy || !rename.trim()}
                  onClick={() =>
                    submit({ mode: 'edit', title: rename, html: source, prompt: '手动编辑', parent: version.id })
                  }
                >
                  保存新版
                </button>
              )}
              {!editing && <button onClick={() => expand(!full)}>{full ? '退出全屏' : '全屏'}</button>}
            </div>
            <section>
              {editing ? (
                <textarea
                  aria-label="演示源码"
                  disabled={busy}
                  spellCheck={false}
                  value={source}
                  onChange={(e) => setSource(e.target.value)}
                />
              ) : (
                <Frame
                  key={version.id}
                  html={version.html}
                  onThumbnail={capture}
                  onRatio={(ratio) => {
                    aspect.current = ratio;
                  }}
                  exit={() => expand(false)}
                />
              )}
            </section>
            {thumbnail === null && <small>未能截取预览，将使用标题封面。</small>}
            <small className="studio-status" title={version.prompt}>
              <Icon name={dirty ? 'edit' : 'check'} size={15} />
              {dirty ? '未保存' : '已保存'}
              <span>{version.prompt}</span>
            </small>
          </>
        ) : card && q ? (
          <div className="studio-question">
            <div className="studio-row">
              <strong>题卡 {card.number} · {q.type}</strong>
              <small>原题预览</small>
            </div>
            <MathText className="q-stem" text={q.stem} />
            <QuestionFigureView q={q} maxH={240} />
            <ol className="q-options">
              {q.options.map(o => <li key={o.label}><span className="q-opt-label">{o.label}.</span>
                <MathText as="span" text={o.text} /></li>)}
            </ol>
            <small>{q.knowledgePoints?.join(' · ')}</small>
            <div className="studio-question-flow">互动探索 → 分步提示 → 答案与解析</div>
          </div>
        ) : (
          <div className="studio-start">
            <small>WeduBoard　/　互动课件</small>
            <h2>把知识点变成可操作的演示</h2>
            <p>描述想让学生观察的变化，或选择一个示例填入需求。</p>
            {[
              '一次函数中 k 和 b 如何影响图像？加入两个滑块和对照线。',
              '演示平抛运动，分解水平与竖直速度。',
              '用动态模型演示地球公转和四季的关系。',
            ].map((s) => (
              <button key={s} onClick={() => setPrompt(s)}>
                {s}
              </button>
            ))}
          </div>
        )}
      </main>
      <aside className={'studio-library' + (library ? ' is-open' : '')} aria-label="课件库">
        <div className="studio-row">
          <Icon name="folder" size={18} />
          <strong>课件库</strong>
          <span className="studio-count">{latest.length}</span>
          <button className="library-toggle" aria-label="收起课件库" onClick={() => showLibrary(false)}>
            <Icon name="close" size={16} />
          </button>
        </div>
        <label className="studio-search">
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            aria-hidden="true"
          >
            <circle cx="10" cy="10" r="7" />
            <path d="m15 15 6 6" />
          </svg>
          <input
            type="search"
            aria-label="搜索课件"
            placeholder="搜索标题或需求"
            value={filter}
            onChange={(e) => search(e.target.value)}
          />
        </label>
        <div className="studio-list">
          {links.map((v) => (
            <button
              className="studio-work"
              key={v.id}
              title={v.title}
              aria-pressed={v.work === version?.work}
              disabled={busy}
              onClick={() => {
                pick(v.id);
                showLibrary(false);
              }}
            >
              <span>{v.title}</span>
              <small>
                <b>{modes[v.mode]}</b>
                {date(v.created)}
              </small>
            </button>
          ))}
          {!links.length && (
            <div className="studio-library-empty">
              <Icon name="folder" size={28} />
              {query ? '没有匹配的课件' : '生成的课件会保存在这里'}
              {query && <button onClick={() => search('')}>清空搜索</button>}
            </div>
          )}
        </div>
      </aside>
    </dialog>
  );
}
