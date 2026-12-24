import { Select } from '../../ui/controls';
// 「AI 生图」：支持两种生图方式：
// 1. 规则矢量图（默认）：模型输出结构化绘图描述（JSON），本机校验并精确渲染（适合几何、函数、坐标、电路）；
// 2. 生图模型：调用已配置的专用图像生成模型直出高清插画（适合实验装置、实物情境、立体场景与多学科配图）。
// 两种方式都经老师预览、调尺寸、勾选核对后，统一存为本机 PNG 资源挂到题卡上。
import { useEffect, useRef, useState } from 'react';
import { ApiFailure, friendlyHint, generateFigure, generateImageFigure, type ImageFigureAspect } from '../../ai/api';
import { showModelError } from '../../ui/ModelErrorDialog';
import type { FigureRef } from '../../ai/types';
import type { QuestionCard } from '../../cards/types';
import { uid } from '../../lib/id';
import { SegGroup } from '../../ui/Segmented';
import { ui } from '../../ui/uiStore';
import { FigureImage } from '../FigureImage';
import { assetDataUrl, createFigureAsset, dataUrlToCanvas } from '../figureAssets';
import { FigureSizeControl } from '../FigureSizeControl';
import { normalizeFigureScale } from '../model';
import {
  buildFigureRequest,
  candidateFromResponse,
  checkInstruction,
  EXPLANATION_FROM_STEM_HINT,
  FIGURE_INSTRUCTION_MAX,
  makeAiMeta,
  makeImageAiMeta,
  recheckIssues,
  type FigureCandidate,
  type FigureTarget,
} from './aiFigure';
import type { FigureSpec } from './dsl';
import { FigureSketch } from './FigureSketch';
import { FigureDrawingAnim } from './FigureDrawingAnim';
import { renderFigureCanvas } from './render';

type SpecOk = Extract<FigureCandidate, { ok: true }> & {
  engine: 'spec';
  canvas: HTMLCanvasElement;
  instruction: string;
  at: number;
};

type ImageOk = {
  engine: 'image';
  canvas: HTMLCanvasElement;
  prompt: string;
  model: string;
  summary: string;
  instruction: string;
  at: number;
};

type Ok = SpecOk | ImageOk;

interface Props {
  card: QuestionCard;
  parentFigures?: { ref: FigureRef; label: string }[];
  target: FigureTarget;
  /** AI 是否可用（来自健康检查）；不可用时只显示原因，不发请求 */
  aiReady: { ok: boolean; reason?: string; detail?: string; kind?: 'config' | 'net' | 'auth'; imageModel?: string | null };
  onAttach: (target: FigureTarget, ref: FigureRef) => void;
  onCancel: () => void;
  notify: (m: string, k?: 'info' | 'error') => void;
}

function renderSafely(spec: FigureSpec): HTMLCanvasElement | string {
  try {
    return renderFigureCanvas(spec);
  } catch (e) {
    return `渲染失败：${e instanceof Error ? e.message : String(e)}`;
  }
}

export function AiFigurePanel({ card, parentFigures = [], target, aiReady, onAttach, onCancel, notify }: Props) {
  const q = card.question;
  const current = target === 'stem' ? q.figure?.image : q.explanationFigure;
  const stemAi = q.figure?.image?.ai;
  // 调整的起点：本目标已有规则 AI 图（含复用的父题 AI 图）；解析图可以从题图的绘图描述出发
  const baseSpec: FigureSpec | undefined = current?.ai?.spec ?? (target === 'explanation' ? stemAi?.spec : undefined);
  const baseLabel = current?.ai?.spec ? '当前的 AI 图' : baseSpec ? '题图的绘图描述' : '';

  const [engine, setEngine] = useState<'spec' | 'image'>(() => (current?.ai?.engine === 'image' ? 'image' : 'spec'));
  const [sketch, setSketch] = useState<string>();
  const [parentId, setParentId] = useState<string>();
  const parent = parentFigures.find(c => c.ref.assetId === parentId);
  const parentSpec = engine === 'spec' ? parent?.ref.ai?.spec : undefined;
  const [aspect, setAspect] = useState<ImageFigureAspect>('4:3');
  const [instruction, setInstruction] = useState(target === 'explanation' && !current?.ai && stemAi?.spec ? EXPLANATION_FROM_STEM_HINT : '');
  const [busy, setBusy] = useState<null | 'gen' | 'save'>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<Ok | null>(null);
  const [scale, setScale] = useState(() => normalizeFigureScale(current?.scale));
  const [checked, setChecked] = useState(false);
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), []);

  const chk = checkInstruction(instruction, target);
  const prevSpec = result?.engine === 'spec' ? result.spec : baseSpec;
  const imageModelName = aiReady.imageModel ?? null;
  const canRunSpec = aiReady.ok;
  const canRunImage = Boolean(imageModelName) && aiReady.kind !== 'net' && aiReady.kind !== 'auth';
  const canRun = (parentId ? !!parent : sketch !== '') && (engine === 'image' ? canRunImage : canRunSpec);

  const switchEngine = (next: 'spec' | 'image') => {
    if (busy || next === engine) return;
    setEngine(next);
    setError(null);
  };

  const run = async (mode: 'fresh' | 'adjust') => {
    if (!canRun || busy || chk.errors.length) return;
    if (engine === 'spec' && mode === 'adjust' && !instruction.trim()) {
      setError('请先写一句调整要求，例如「把点 D 标在 BC 中点」「去掉网格」「x 轴范围到 6」。');
      return;
    }
    abort.current?.abort();
    const ac = new AbortController();
    abort.current = ac;
    setBusy('gen');
    setError(null);
    try {
      let referenceImage = sketch;
      if (parent) {
        referenceImage = parentSpec ? undefined : await assetDataUrl(parent.ref.assetId) ?? undefined;
        if (ac.signal.aborted) return;
        if (!parentSpec && !referenceImage) throw new Error('无法读取父图，请重新挂图或取消勾选「参考父图」。');
      }
      const referenceKind = parent ? 'parent' as const : undefined;
      if (engine === 'image') {
        const base = buildFigureRequest(card, target, { requestId: uid('ig'), instruction });
        const res = await generateImageFigure(
          {
            requestId: base.requestId,
            target: base.target,
            question: base.question,
            subject: base.subject,
            grade: base.grade,
            figureConditions: base.figureConditions,
            instruction: base.instruction,
            aspect,
            referenceImage,
            referenceKind,
          },
          ac.signal,
        );
        const canvas = await dataUrlToCanvas(res.imageDataUrl);
        setResult({
          engine: 'image',
          canvas,
          prompt: res.prompt,
          model: res.model,
          summary: res.summary,
          instruction,
          at: Date.now(),
        });
        setChecked(false);
      } else {
        const input = buildFigureRequest(card, target, { requestId: uid('fg'), instruction, previous: mode === 'adjust' ? prevSpec : undefined });
        const res = await generateFigure({ ...input, referenceImage, referenceKind, parentSpec }, ac.signal);
        const c = candidateFromResponse(res, q, target);
        if (!c.ok) {
          setError(c.message);
          return;
        }
        const canvas = renderSafely(c.spec);
        if (typeof canvas === 'string') {
          setError(canvas);
          return;
        }
        setResult({ ...c, engine: 'spec', canvas, instruction, at: Date.now() });
        setChecked(false);
      }
    } catch (e) {
      if (e instanceof ApiFailure && e.code === 'ABORTED') return;
      const f = e instanceof ApiFailure ? e : new ApiFailure('ERROR', e instanceof Error ? e.message : String(e));
      setError(`${f.message}${friendlyHint(f.code) ? ' ' + friendlyHint(f.code) : ''}`);
      showModelError({ task: engine === 'image' ? 'AI 生图配图' : 'AI 矢量配图', error: f });
    } finally {
      if (abort.current === ac) {
        abort.current = null;
        setBusy(null);
      }
    }
  };

  const accept = async () => {
    if (!result || !checked || busy) return;
    setBusy('save');
    try {
      const ref = await createFigureAsset(result.canvas, { origin: 'ai', originRef: card.id });
      if (result.engine === 'image') {
        ref.ai = makeImageAiMeta({ prompt: result.prompt, model: result.model, summary: result.summary }, target, result.instruction, result.at, Date.now());
      } else {
        // 采用前按题目当前文字再检查一次（老师可能刚改过题干）
        const issues = recheckIssues(result.spec, q, target);
        ref.ai = makeAiMeta({ ...result, issues }, target, result.instruction, result.at, Date.now());
      }
      if (scale !== 1) ref.scale = scale;
      onAttach(target, ref);
    } catch (e) {
      notify(`挂图失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    } finally {
      setBusy(null);
    }
  };

  const strict = result?.engine === 'spec' ? result.issues.filter((i) => i.level === 'strict') : [];
  const info = result?.engine === 'spec' ? result.issues.filter((i) => i.level === 'info') : [];
  const what = target === 'stem' ? '题图' : '解析图';

  return (
    <div className="fig-ai">
      <div className="sec-head">
        <h3>AI 生图 · {what}</h3>
        <button
          className="link-btn"
          onClick={() => {
            abort.current?.abort();
            onCancel();
          }}
        >
          取消
        </button>
      </div>

      <div className="fig-engine-bar">
        <SegGroup aria-label="生图方式">
          <button type="button" className={engine === 'spec' ? 'is-on' : ''} disabled={!!busy} onClick={() => switchEngine('spec')}>
            规则矢量图
          </button>
          <button type="button" className={engine === 'image' ? 'is-on' : ''} disabled={!!busy} onClick={() => switchEngine('image')}>
            生图模型
          </button>
        </SegGroup>
        {engine === 'image' && imageModelName && (
          <span className="fig-engine-pill" title={`当前生图模型：${imageModelName}`}>
            <strong>{imageModelName}</strong>
            <button type="button" className="link-btn" onClick={() => ui.openSettings('models')}>
              更换
            </button>
          </span>
        )}
      </div>

      <p className="muted small">
        {engine === 'spec' ? (
          <>
            AI 读题后写出一份「绘图描述」（点、线、坐标轴、函数、统计图、电路元件等），由本机按规则精确绘制。
            {target === 'stem' ? '题图只画题干条件，不画答案和辅助线。' : '解析图只进教师版和答案区，可画辅助线。'}
          </>
        ) : (
          <>
            调用已配置的生图模型直接绘制高清白底配图，适合实验装置、实物情境与多学科插画。
            {target === 'stem' ? '提示词会自动约束不泄露答案。' : '解析图模式允许绘制辅助线与过程标注。'}
          </>
        )}
      </p>

      {engine === 'spec' && !aiReady.ok && (
        <div className="notice warn small">
          <b>{aiReady.reason ?? 'AI 服务不可用'}</b>
          {aiReady.detail && <p>{aiReady.detail}</p>}
        </div>
      )}

      {engine === 'image' && !imageModelName && (
        <div className="notice info small">
          <b>尚未配置专用生图模型</b>
          <div className="actions" style={{ marginTop: 6 }}>
            <button type="button" className="btn-primary btn-sm" onClick={() => ui.openSettings('models')}>
              去配置生图模型
            </button>
          </div>
        </div>
      )}

      {engine === 'image' && imageModelName && (aiReady.kind === 'net' || aiReady.kind === 'auth') && (
        <div className="notice warn small">
          <b>{aiReady.reason ?? 'AI 服务不可用'}</b>
          {aiReady.detail && <p>{aiReady.detail}</p>}
        </div>
      )}

      {engine === 'image' && imageModelName && (
        <div className="fig-aspect-row">
          <span className="muted small">画幅比例</span>
          <SegGroup aria-label="画幅比例">
            {(['4:3', '1:1', '16:9'] as const).map((a) => (
              <button key={a} type="button" className={aspect === a ? 'is-on' : ''} disabled={!!busy} onClick={() => setAspect(a)}>
                {a === '4:3' ? '4:3 横图' : a === '1:1' ? '1:1 方图' : '16:9 宽图'}
              </button>
            ))}
          </SegGroup>
        </div>
      )}

      {(parentFigures.length > 0 || parentId) && (
        <div className="figure-sketch">
          <label>
            <input type="checkbox" checked={!!parentId} disabled={!!busy} onChange={e => {
              setParentId(e.target.checked ? parentFigures[0]?.ref.assetId : undefined);
              setError(null);
              setChecked(false);
            }} />
            参考父图 <span className="muted small">沿用构图，按本题条件重画</span>
          </label>
          {parentId && (parent ? <>
            {parentFigures.length > 1 && (
              <Select ariaLabel="选择父图" value={parentId} disabled={!!busy}
                onChange={id => { setParentId(id); setError(null); setChecked(false); }}
                options={parentFigures.map(c => ({ value: c.ref.assetId, label: c.label }))} />
            )}
            <FigureImage assetId={parentId} width={parent.ref.width} height={parent.ref.height} maxH={150} label={parent.label} />
            <p className="muted small">生成时将发送本题和{parentSpec ? '父图的绘图描述' : '所选父图'}，不发送手绘草图。请核对新图的数值和标注。</p>
          </> : <p className="notice warn small">父图已变更，请取消勾选后重新选择。</p>)}
        </div>
      )}
      <div hidden={!!parentId}>
        <FigureSketch engine={engine} disabled={!!busy || !!parentId} onChange={setSketch} />
      </div>

      {busy === 'gen' ? (
        <FigureDrawingAnim engine={engine} onStop={() => abort.current?.abort()} />
      ) : result ? (
        <div className="fig-ai-preview">
          <PreviewCanvas canvas={result.canvas} scale={scale} />
          <FigureSizeControl value={scale} onChange={setScale} disabled={!!busy} label={`${what}尺寸`} />
          {result.summary && <p className="small">{result.summary}</p>}
          {result.engine === 'image' ? (
            <details className="fig-prompt-details">
              <summary>查看生图提示词（{result.model}）</summary>
              <p>{result.prompt}</p>
            </details>
          ) : (
            <>
              {result.assumptions.length > 0 && (
                <div className="small">
                  <span className="muted">AI 作图时的取舍：</span>
                  <ul className="fig-ai-list">
                    {result.assumptions.map((a, i) => (
                      <li key={i}>{a}</li>
                    ))}
                  </ul>
                </div>
              )}
              {strict.map((i, k) => (
                <div key={'s' + k} className="notice error small">
                  图与记号不一致：{i.message}
                </div>
              ))}
              {info.map((i, k) => (
                <div key={'i' + k} className="notice warn small">
                  {i.message}
                </div>
              ))}
            </>
          )}
        </div>
      ) : engine === 'spec' && baseSpec ? (
        <p className="muted small">将以{baseLabel}为起点：写一句调整要求后点「按要求调整」，或点「生成」从头画。</p>
      ) : null}

      <label className="field-label small">
        {engine === 'image' ? '画面与风格要求（可选，一句话）' : result || baseSpec ? '调整要求（可选，一句话）' : '补充要求（可选）'}
        <textarea
          className="field"
          rows={2}
          maxLength={FIGURE_INSTRUCTION_MAX}
          value={instruction}
          disabled={!!busy}
          placeholder={
            engine === 'image'
              ? '例如：简约黑白线条试卷插画；俯视图视角；画出烧杯、酒精灯与温度计；不要文字标注。请勿填写学生姓名等个人信息'
              : '例如：把 D 画在 BC 的中点；x 轴范围到 6；去掉网格；标出 ∠B 的度数（只能标题干给出的）。请勿填写学生姓名等个人信息'
          }
          onChange={(e) => setInstruction(e.target.value)}
        />
      </label>
      {chk.errors.map((m) => (
        <span key={m} className="notice error small">
          {m}
        </span>
      ))}
      {chk.notes.map((m) => (
        <span key={m} className="notice info small">
          {m}
        </span>
      ))}
      {error && <div className="notice error small">{error}</div>}

      <div className="actions">
        <button className="btn-primary btn-sm" disabled={!canRun || !!busy || chk.errors.length > 0} onClick={() => void run('fresh')}>
          {busy === 'gen' ? (
            <>
              <span className="spinner on-dark" /> 正在生成…
            </>
          ) : parent ? (
            '参考父图生成'
          ) : sketch !== undefined ? (
            engine === 'image' ? '参考草图生成' : '识别并精修草图'
          ) : result ? (
            '重新生成'
          ) : engine === 'image' ? (
            '用生图模型生成'
          ) : (
            '生成'
          )}
        </button>
        {engine === 'spec' && (result?.engine === 'spec' || baseSpec) && (
          <button className="btn-plain btn-sm" disabled={!canRun || !!busy || chk.errors.length > 0 || !instruction.trim()} onClick={() => void run('adjust')}>
            按要求调整
          </button>
        )}
      </div>

      {result && (
        <>
          <label className="review-check">
            <input type="checkbox" checked={checked} disabled={!!busy} onChange={(e) => setChecked(e.target.checked)} />
            {target === 'stem'
              ? '我已核对：图上的内容、数值与标注都与题干一致，且没有泄露答案或题干未给出的条件'
              : '我已核对：图与解析一致'}
          </label>
          <div className="actions">
            <button className="btn-primary btn-sm" disabled={!checked || !!busy} onClick={() => void accept()}>
              {busy === 'save' ? '正在保存…' : `采用为${what}`}
            </button>
            <span className="muted small">{current ? `会替换当前${what}（旧图保留在版本历史中）` : ''}</span>
          </div>
        </>
      )}
    </div>
  );
}

function PreviewCanvas({ canvas, scale = 1 }: { canvas: HTMLCanvasElement; scale?: number }) {
  const s = normalizeFigureScale(scale);
  const maxH = Math.round(240 * s);
  const ratio = canvas.width > 0 && canvas.height > 0 ? canvas.width / canvas.height : 4 / 3;
  const maxWidth = s < 1 ? `min(${Math.round(maxH * ratio)}px, ${Math.round(s * 100)}%)` : `${Math.round(maxH * ratio)}px`;
  return (
    <canvas
      className="fig-ai-canvas"
      style={{ maxWidth, maxHeight: maxH }}
      role="img"
      aria-label="AI 生图预览"
      ref={(c) => {
        if (!c) return;
        c.width = canvas.width;
        c.height = canvas.height;
        c.getContext('2d')?.drawImage(canvas, 0, 0);
      }}
    />
  );
}
