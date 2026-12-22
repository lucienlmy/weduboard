// 「按知识点出题 / 综合题」对话框。
// - 知识点：多选标签 + 输入建议（本板 → 其他白板 → 内置目录），可按年级浏览目录；
// - 来源题（可选）：白板上的题卡或原题；有来源题或勾选「综合题」→ 融合成综合题，生成的题挂在来源题下（多条入线）；
// - 参数与板书出题一致：题型多选、难度、数量、学段、学科、教学目标、额外要求。
import { SubjectField } from '../subjects/SubjectField';
import { useEffect, useMemo, useState } from 'react';
import { ui, type ComposeOpen } from '../ui/uiStore';
import { Icon } from '../ui/icons';
import { MathText } from '../ui/MathText';
import { excerptMath } from '../ui/excerpt';
import { ComboInput, Select, Switch } from '../ui/controls';
import { GradeField } from './GradeField';
import { TypePicker } from './TypePicker';
import { ExtraField } from './ParamsStep';
import { DIFFICULTIES, type GenParams } from './types';
import { prefs, sessionBusy } from './genSession';
import { catalogFor, cleanKnowledgePoint, normalizeKnowledgePoints } from './knowledge';
import { useKnowledgeSuggest } from './useKnowledgeSuggest';
import { buildCompose, MAX_POINTS, MAX_SOURCES } from './compose';
import { gatherSources, runCompose, sourceChoices } from './composeOps';
import { useStore } from '../board/useStore';
import { SegGroup } from '../ui/Segmented';
import { matchBank } from '../bank/api';
import type { BankQuestion } from '../bank/types';

type Notify = (m: string, k?: 'info' | 'error') => void;

export function ComposeDialog({ req, aiReady, notify }: { req: ComposeOpen; aiReady: { ok: boolean; reason?: string }; notify: Notify }) {
  useStore((s) => s.board.cards); // 来源题列表随白板更新
  const [points, setPoints] = useState<string[]>(normalizeKnowledgePoints(req.points ?? [], MAX_POINTS));
  const [cardIds, setCardIds] = useState<string[]>((req.cardIds ?? []).slice(0, MAX_SOURCES));
  const [sourceKeys, setSourceKeys] = useState<string[]>(req.sourceKeys ?? []);
  const [synthesis, setSynthesis] = useState(!!req.synthesis || (req.cardIds?.length ?? 0) + (req.sourceKeys?.length ?? 0) > 0);
  const [params, setParams] = useState<GenParams>(() => {
    const p = prefs.params();
    return { ...p, count: synthesis ? 1 : Math.min(p.count, 3) };
  });
  const [extra, setExtra] = useState('');
  const [input, setInput] = useState('');
  const [browse, setBrowse] = useState(() => (req.points?.length ?? 0) === 0);
  const [matchedBank, setMatchedBank] = useState<BankQuestion[]>([]);
  const [useBankRef, setUseBankRef] = useState(true);
  const sugg = useKnowledgeSuggest(input, points, { subject: params.subject, grade: params.grade, limit: 10 });
  const catalog = useMemo(() => catalogFor(params.subject, params.grade), [params.subject, params.grade]);
  const choices = sourceChoices();
  const nSources = cardIds.length + sourceKeys.length;
  const close = () => ui.closeCompose();

  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !document.querySelector('.ui-menu')) {
        e.stopImmediatePropagation();
        close();
      }
    };
    window.addEventListener('keydown', k, true);
    return () => window.removeEventListener('keydown', k, true);
  }, []);

  const addPoint = (v: string) => {
    const c = cleanKnowledgePoint(v);
    if (!c) return;
    setPoints((p) => normalizeKnowledgePoints([...p, c], MAX_POINTS));
    setInput('');
  };
  const togglePoint = (v: string) => setPoints((p) => (p.includes(v) ? p.filter((x) => x !== v) : normalizeKnowledgePoints([...p, v], MAX_POINTS)));
  const isSynth = synthesis || nSources > 0;
  // 实时校验（只组装，不发请求）
  const check = useMemo(() => buildCompose(points, gatherSources(cardIds, sourceKeys).sources, isSynth), [points, cardIds, sourceKeys, isSynth]);
  const busy = sessionBusy();
  const disabledReason = !aiReady.ok ? `AI 不可用${aiReady.reason ? `：${aiReady.reason}` : ''}` : busy ? '还有未处理的草稿或进行中的出题：先保留或丢弃' : !check.ok ? check.error : '';

  const go = () => {
    const bankRefs = useBankRef && matchedBank.length ? { autoMatch: true, ids: matchedBank.map((m) => m.id) } : undefined;
    const r = runCompose({ points, cardIds, sourceKeys, synthesis: isSynth, params, extra, bankRefs });
    if (!r.ok) return notify(r.error, 'error');
    close();
  };

  useEffect(() => {
    if (!points.length) {
      setMatchedBank([]);
      return;
    }
    let cancelled = false;
    const t = setTimeout(() => {
      void matchBank({
        subject: params.subject,
        grade: params.grade,
        points,
        type: params.type,
        difficulty: params.difficulty,
        limit: 3,
      })
        .then((res) => {
          if (!cancelled) setMatchedBank(res.items);
        })
        .catch(() => {
          if (!cancelled) setMatchedBank([]);
        });
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [points, params.subject, params.grade, params.type, params.difficulty]);

  const addable = choices.filter((c) => (c.kind === 'card' ? !cardIds.includes(c.id) : !sourceKeys.includes(c.id)));
  const set = (patch: Partial<GenParams>) => setParams((p) => ({ ...p, ...patch }));

  return (
    <div className="choice-backdrop" onPointerDown={(e) => e.target === e.currentTarget && close()}>
      <div className="studio compose-dialog" role="dialog" aria-modal="true" aria-label={isSynth ? '生成综合题' : '按知识点出题'}>
        <div className="studio-head">
          <span className="studio-head-icon">
            <Icon name="spark" size={17} />
          </span>
          <div className="studio-head-text">
            <h3>{isSynth ? '生成综合题' : '按知识点出题'}</h3>
            <span className="studio-head-sub">
              {isSynth ? '融合多道来源题与知识点生成综合解答或变式，挂在来源题下' : '无需板书原题，选择考点与参数直接生成可审核题卡'}
            </span>
          </div>
          <span className="spacer" />
          <button className="icon-btn" aria-label="关闭" onClick={close}>
            <Icon name="close" size={16} />
          </button>
        </div>
        <div className="studio-body">
          <div className="studio-col">
            <div className="studio-label">
              <span>
                考查知识点 <small>{points.length}/{MAX_POINTS}</small>
              </span>
              {points.length > 0 && (
                <button type="button" className="link-btn" onClick={() => setPoints([])}>
                  清空已选
                </button>
              )}
            </div>
            <div className="kp-edit-list">
              {points.map((p) => (
                <span key={p} className="kp-chip kp-edit-chip">
                  <span className="kp-chip-text">{p}</span>
                  <button className="kp-chip-x" aria-label={`移除知识点 ${p}`} onClick={() => setPoints((x) => x.filter((y) => y !== p))}>
                    <Icon name="close" size={11} />
                  </button>
                </span>
              ))}
            </div>
            <div className="kp-add">
              <ComboInput value={input} onChange={setInput} onSubmit={addPoint} suggestions={points.length >= MAX_POINTS ? [] : sugg} ariaLabel="输入知识点" placeholder="搜索或输入自定义知识点，回车添加" maxLength={20} />
              <button
                type="button"
                className={`btn-plain btn-sm ${browse ? 'is-on' : ''}`}
                aria-expanded={browse}
                onClick={() => setBrowse((v) => !v)}
                disabled={!catalog.length}
              >
                {!catalog.length ? '暂无目录' : browse ? '收起目录' : '展开目录'}
              </button>
            </div>
            {browse && catalog.length > 0 && (
              <div className="kp-catalog" role="group" aria-label={`${params.subject}知识点目录`}>
                {catalog.map((c) => (
                  <button key={c} type="button" className={`kp-chip ${points.includes(c) ? 'is-active' : ''}`} aria-pressed={points.includes(c)} onClick={() => togglePoint(c)}>
                    {c}
                  </button>
                ))}
              </div>
            )}

            <div className="compose-section-card">
              <div className="studio-label">
                <span>
                  来源题关联 <small>可选，最多 {MAX_SOURCES} 道</small>
                </span>
              </div>
              {nSources > 0 ? (
                <ul className="compose-sources">
                  {[...cardIds.map((id) => ({ kind: 'card' as const, id })), ...sourceKeys.map((id) => ({ kind: 'source' as const, id }))].map((s) => {
                    const c = choices.find((x) => x.kind === s.kind && x.id === s.id);
                    return (
                      <li key={s.kind + s.id}>
                        <span className={`qh-pill ${s.kind === 'source' ? 'is-src' : 'is-paper'}`}>{c?.label ?? '已删除'}</span>
                        <MathText className="compose-src-text" text={excerptMath(c?.excerpt ?? '', 56)} />
                        <button className="kp-chip-x" aria-label={`移除来源 ${c?.label ?? ''}`} onClick={() => (s.kind === 'card' ? setCardIds((x) => x.filter((y) => y !== s.id)) : setSourceKeys((x) => x.filter((y) => y !== s.id)))}>
                          <Icon name="close" size={11} />
                        </button>
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <p className="muted small" style={{ margin: 0, lineHeight: 1.55 }}>
                  不选来源题时直接按上方知识点出题；也可在白板上按住 Ctrl/⌘ 点击多选题卡来融合。
                </p>
              )}
              {addable.length > 0 && nSources < MAX_SOURCES && (
                <Select<string>
                  value=""
                  ariaLabel="添加来源题"
                  size="sm"
                  options={[{ value: '', label: '＋ 从当前白板添加来源题…' }, ...addable.map((c) => ({ value: `${c.kind}:${c.id}`, label: c.label, hint: c.excerpt }))]}
                  onChange={(v) => {
                    if (!v) return;
                    const [kind, ...rest] = v.split(':');
                    const id = rest.join(':');
                    if (kind === 'card') setCardIds((x) => [...x, id]);
                    else setSourceKeys((x) => [...x, id]);
                    setSynthesis(true);
                  }}
                  minMenuWidth={320}
                />
              )}
              <Switch
                checked={isSynth}
                disabled={nSources > 0}
                onChange={setSynthesis}
                label="综合融合模式"
                hint={nSources > 0 ? '已选来源题时默认启用综合融合' : '开启后将多个知识点融进同一道题；关闭则分别围绕考点出题'}
              />
            </div>
          </div>
          <div className="studio-col">
            <div className="studio-label">
              <span>出题参数</span>
            </div>
            <div className="compose-row-2">
              <div className="field-label">
                <span>学科</span>
                <SubjectField params={params} onParams={setParams} />
              </div>
              <div className="field-label">
                <span>年级</span>
                <GradeField value={params.grade} onChange={(v) => set({ grade: v })} />
              </div>
            </div>
            <div className="field-label">
              <span>题型与数量（先选题型，再调题数）</span>
              <TypePicker params={params} onParams={setParams} maxCount={5} />
            </div>
            <div className="field-label">
              <span>难度</span>
              <SegGroup as="div">
                {DIFFICULTIES.map((d) => (
                  <button key={d} className={params.difficulty === d ? 'is-on' : ''} onClick={() => set({ difficulty: d })}>
                    {d}
                  </button>
                ))}
              </SegGroup>
            </div>
            <label className="field-label">
              <span>教学目标（可选）</span>
              <input className="field" maxLength={200} placeholder="例如：会综合运用勾股定理与相似三角形" value={params.goal} onChange={(e) => set({ goal: e.target.value })} />
            </label>
            <ExtraField value={extra} onChange={setExtra} params={params} note="只作为出题偏好；来源题的答案与解析不会发给模型，题图只发绘图描述（文字）。" />
            {matchedBank.length > 0 && (
              <div className="bank-ref-box">
                <Switch
                  size="sm"
                  checked={useBankRef}
                  onChange={setUseBankRef}
                  label={`参考题库母题风格（已匹配 ${matchedBank.length} 道）`}
                  hint="把匹配到的题库好题作为设问风格与难度标尺喂给 AI，不照抄原题"
                />
                {useBankRef && (
                  <div className="bank-ref-list">
                    {matchedBank.map((m) => (
                      <div key={m.id} className="bank-ref-item">
                        <span className="bank-pill">{m.type}</span>
                        <MathText className="muted small" text={excerptMath(m.question.stem, 48)} />
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
        <div className="studio-foot">
          {disabledReason && <span className={`notice small ${check.ok ? 'warn' : ''}`}>{disabledReason}</span>}
          <div className="studio-actions is-final">
            <button className="btn-ghost" onClick={close}>
              取消
            </button>
            <button className="btn-primary" disabled={!!disabledReason} onClick={go}>
              <Icon name="spark" size={15} /> {isSynth ? `生成 ${params.count} 道综合题` : `出 ${params.count} 道题`}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
