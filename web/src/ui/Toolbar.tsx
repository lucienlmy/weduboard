import type { ReactNode } from 'react';
import type { Tool } from '../board/types';
import { Icon } from './icons';
import { PRESENT_TOOLS as PRESENT_TOOL_LIST } from './display';

export const COLORS = ['#1d1d1f', '#2b59c3', '#c8382e', '#2e7d4f', '#b8691b'];
export const SIZES = [2, 4, 8];

const TOOLS: { tool: Tool; label: string; key: string }[] = [
  { tool: 'hand', label: '平移（也可按住空格拖动）', key: 'H' },
  { tool: 'select', label: '选择 / 拖动', key: 'V' },
  { tool: 'pen', label: '画笔', key: 'P' },
  { tool: 'eraser', label: '橡皮（整笔擦除）', key: 'E' },
  { tool: 'lasso', label: '套索圈选', key: 'L' },
  { tool: 'line', label: '直线', key: 'I' },
  { tool: 'arrow', label: '箭头', key: 'A' },
  { tool: 'rect', label: '矩形', key: 'R' },
  { tool: 'ellipse', label: '椭圆', key: 'O' },
  { tool: 'text', label: '文本', key: 'T' },
];

export const TOOL_KEYS: Record<string, Tool> = Object.fromEntries(TOOLS.map((t) => [t.key.toLowerCase(), t.tool]));

// 投屏时可用：画笔、橡皮、套索（课堂上圈选出题）、平移
const PRESENT_TOOLS: readonly Tool[] = PRESENT_TOOL_LIST;

interface Props {
  leftSlot?: ReactNode;
  settingsSlot?: ReactNode;
  settingsOpen?: boolean;
  onSettingsToggle?: () => void;
  hasActiveGuard?: boolean;
  aiConfigured?: boolean;
  tool: Tool;
  color: string;
  size: number;
  canUndo: boolean;
  canRedo: boolean;
  zoom: number;
  present: boolean;
  onTool: (t: Tool) => void;
  onColor: (c: string) => void;
  onSize: (s: number) => void;
  onUndo: () => void;
  onRedo: () => void;
  onZoom: (dir: 1 | -1 | 0) => void;
  menuOpen: boolean;
  onMenu: () => void;
  onPresent: () => void;
  onExam: () => void;
  examActive: boolean;
  /** 当前试卷题数（试卷篮徽标） */
  examCount: string;
  showExam: boolean;
  onBank?: () => void;
  bankActive?: boolean;
  bankImportStatus?: 'idle' | 'running' | 'paused' | 'done' | 'failed';
  bankImportPct?: number;
  bankImportTitle?: string;
  onCreation?: () => void;
  onKnowledge?: () => void;
  knowledgeActive?: boolean;
  onInsertImage: () => void;
  /** 按知识点出题 / 综合题 */
  onCompose: () => void;
  /** 打开 ⌘K 教研任务编排台 */
  onCommand?: () => void;
  commandStatus?: 'idle' | 'running' | 'ready';
}

export function Toolbar(p: Props) {
  const showStyle = p.tool === 'pen' || p.tool === 'text' || ['line', 'arrow', 'rect', 'ellipse'].includes(p.tool);

  if (p.present) {
    const tools = TOOLS.filter((t) => PRESENT_TOOLS.includes(t.tool));
    return (
      <div className="toolbar toolbar--min" role="toolbar" aria-label="白板工具">
        <div className="tb-group">
          {tools.map((t) => (
            <button
              key={t.tool}
              className={`tb-btn ${p.tool === t.tool ? 'is-active' : ''}`}
              title={`${t.label}（${t.key}）`}
              aria-label={t.label}
              aria-pressed={p.tool === t.tool}
              data-tour={`tool-${t.tool}`}
              onClick={() => p.onTool(t.tool)}
            >
              <Icon name={t.tool} />
            </button>
          ))}
        </div>
        {showStyle && (
          <>
            <span className="tb-sep" />
            <div className="tb-group">
              {COLORS.map((c) => (
                <button
                  key={c}
                  className={`tb-swatch ${p.color === c ? 'is-active' : ''}`}
                  style={{ ['--sw' as string]: c }}
                  title="颜色"
                  aria-label={`颜色 ${c}`}
                  onClick={() => p.onColor(c)}
                />
              ))}
            </div>
          </>
        )}
        <span className="tb-sep" />
        <div className="tb-group">
          <button className="tb-btn" title="撤销（Ctrl+Z）" aria-label="撤销" disabled={!p.canUndo} onClick={p.onUndo}>
            <Icon name="undo" />
          </button>
          <button className="tb-btn" title="重做（Ctrl+Shift+Z）" aria-label="重做" disabled={!p.canRedo} onClick={p.onRedo}>
            <Icon name="redo" />
          </button>
        </div>
        <span className="tb-sep" />
        <button
          data-tour="present"
          className="tb-btn is-active"
          title="退出投屏（Esc）"
          aria-label="退出投屏"
          onClick={p.onPresent}
        >
          <Icon name="exit" />
        </button>
      </div>
    );
  }

  return (
    <>
      <div className="top-chrome">
        <div className="top-chrome-left">{p.leftSlot}</div>

        <div className="toolbar-island toolbar-draw" role="toolbar" aria-label="绘图工具">
          <div className="tb-group">
            {TOOLS.slice(0, 5).map((t) => (
              <button
                key={t.tool}
                className={`tb-btn ${p.tool === t.tool ? 'is-active' : ''}`}
                title={`${t.label}（${t.key}）`}
                aria-label={t.label}
                aria-pressed={p.tool === t.tool}
                data-tour={`tool-${t.tool}`}
                onClick={() => p.onTool(t.tool)}
              >
                <Icon name={t.tool} size={18} />
              </button>
            ))}
          </div>
          <span className="tb-sep" />
          <div className="tb-group">
            {TOOLS.slice(5).map((t) => (
              <button
                key={t.tool}
                className={`tb-btn ${p.tool === t.tool ? 'is-active' : ''}`}
                title={`${t.label}（${t.key}）`}
                aria-label={t.label}
                aria-pressed={p.tool === t.tool}
                data-tour={`tool-${t.tool}`}
                onClick={() => p.onTool(t.tool)}
              >
                <Icon name={t.tool} size={18} />
              </button>
            ))}
            <button
              className="tb-btn"
              title="插入图片（PNG / JPEG / WebP / GIF，也可拖入或粘贴；只存本机）"
              aria-label="插入图片"
              data-tour="insert-image"
              onClick={p.onInsertImage}
            >
              <Icon name="image" size={18} />
            </button>
          </div>
        </div>

        <div className="toolbar-island toolbar-actions" role="toolbar" aria-label="教研与设置">
          <button
            className="tb-btn tb-labeled tb-compose"
            title="按知识点出题：不需要板书原题；也可以选几道题融合成综合题"
            aria-label="按知识点出题"
            onClick={p.onCompose}
          >
            <Icon name="spark" size={15} />
            <span>出题</span>
          </button>
          {p.showExam && (
            <button
              className={`tb-btn tb-labeled tb-exam ${p.examActive ? 'is-active' : ''}`}
              data-tour="exam"
              title="组卷工作台：把题卡排成试卷，实时纸面预览，导出学生版/教师版 PDF"
              aria-label="组卷"
              aria-pressed={p.examActive}
              onClick={p.onExam}
            >
              <Icon name="paper" size={15} />
              <span>组卷</span>
              {p.examCount && <span className="tb-badge">{p.examCount}</span>}
            </button>
          )}
          {p.onBank && (
            <button
              className={`tb-btn tb-labeled ${p.bankActive || p.bankImportStatus === 'running' ? 'is-active' : ''}`}
              title={p.bankImportTitle || '题库：收藏好题、AI 基于题库母题出题与智能组卷'}
              data-tour="bank"
              aria-label="题库"
              aria-pressed={p.bankActive}
              onClick={p.onBank}
            >
              {p.bankImportStatus === 'running' ? (
                <>
                  <span className="spinner" style={{ width: 12, height: 12 }} />
                  <span>导入中</span>
                  {typeof p.bankImportPct === 'number' && <span className="tb-badge">{p.bankImportPct}%</span>}
                </>
              ) : (
                <>
                  <Icon name="bank" size={15} />
                  <span>题库</span>
                  {p.bankImportStatus === 'done' && <span className="tb-status-dot is-ok" aria-hidden="true" />}
                  {(p.bankImportStatus === 'paused' || p.bankImportStatus === 'failed') && (
                    <span className="tb-status-dot is-warn" aria-hidden="true" />
                  )}
                </>
              )}
            </button>
          )}
          {p.onCreation && <button className="tb-btn tb-labeled" title="制作互动课件，打开课件库" aria-label="AI 创作" onClick={p.onCreation}><Icon name="spark" size={15}/><span>AI 创作</span></button>}
          {p.onKnowledge && (
            <button
              className={`tb-btn tb-labeled ${p.knowledgeActive ? 'is-active' : ''}`}
              title="知识点管理：全局知识点库、当前白板知识点，支持 AI 识别与出题自动收录"
              data-tour="knowledge"
              aria-label="知识点管理"
              aria-pressed={p.knowledgeActive}
              onClick={p.onKnowledge}
            >
              <Icon name="tag" size={15} />
              <span>知识点</span>
            </button>
          )}
          {p.onCommand && (
            <button
              className={`tb-btn tb-labeled tb-cmd-btn ${p.commandStatus === 'running' ? 'is-active' : ''}`}
              title={
                p.commandStatus === 'running'
                  ? '教研台正在后台编排中，点击查看实时进度'
                  : p.commandStatus === 'ready'
                    ? '教研台有待确认的编排提案，点击查看采纳'
                    : '教研编排台（⌘K / Ctrl+K）：跨板书、题库、试卷多步组卷与教研技能'
              }
              aria-label="教研编排台"
              onClick={p.onCommand}
            >
              {p.commandStatus === 'running' ? (
                <>
                  <span className="spinner" style={{ width: 12, height: 12 }} />
                  <span>编排中</span>
                </>
              ) : (
                <>
                  <span>教研台</span>
                  {p.commandStatus === 'ready' ? (
                    <span className="tb-status-dot is-guard" aria-hidden="true" />
                  ) : (
                    <kbd className="tb-kbd">⌘K</kbd>
                  )}
                </>
              )}
            </button>
          )}
          <span className="tb-sep" />
          <button
            type="button"
            className={`tb-btn tb-labeled ${p.menuOpen ? 'is-active' : ''}`}
            data-menu-toggle
            title="查看和切换板书、导出、备份及偏好设置"
            aria-expanded={p.menuOpen}
            aria-haspopup="dialog"
            onClick={p.onMenu}
          >
            <Icon name="folder" size={15} />
            <span>板书管理</span>
            <Icon name="chevron" size={13} />
          </button>
          <button
            data-tour="present"
            className="tb-btn"
            title="投屏：全班可见时用——答案不直接显示（已核对题可揭示，任何题可按住查看），控件放大"
            aria-label="投屏模式"
            onClick={p.onPresent}
          >
            <Icon name="present" size={18} />
          </button>
          <div className="tb-settings-wrap">
            <button
              type="button"
              data-settings-toggle
              className={`tb-btn tb-labeled tb-settings-btn ${p.settingsOpen ? 'is-active' : ''} ${p.hasActiveGuard ? 'is-guarded' : ''}`}
              title="设置：AI 模型与路由、教学进度护栏、板书学科"
              aria-label="设置"
              aria-expanded={p.settingsOpen}
              aria-haspopup="dialog"
              onClick={p.onSettingsToggle}
            >
              <Icon name="settings" size={15} />
              <span>设置</span>
              {(p.hasActiveGuard || !p.aiConfigured) && (
                <span className={`tb-status-dot ${p.hasActiveGuard ? 'is-guard' : 'is-warn'}`} aria-hidden="true" />
              )}
              <Icon name="chevron" size={13} />
            </button>
          </div>
          {p.settingsSlot}
        </div>
      </div>

      {showStyle && (
        <div className="toolbar-style-dock" role="toolbar" aria-label="画笔颜色与线宽">
          <div className="tb-group">
            {COLORS.map((c) => (
              <button
                key={c}
                className={`tb-swatch ${p.color === c ? 'is-active' : ''}`}
                style={{ ['--sw' as string]: c }}
                title="颜色"
                aria-label={`颜色 ${c}`}
                onClick={() => p.onColor(c)}
              />
            ))}
          </div>
          <span className="tb-sep" />
          <div className="tb-group">
            {SIZES.map((s) => (
              <button
                key={s}
                className={`tb-size ${p.size === s ? 'is-active' : ''}`}
                title={`线宽 ${s}`}
                aria-label={`线宽 ${s}`}
                onClick={() => p.onSize(s)}
              >
                <span style={{ width: s + 3, height: s + 3 }} />
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="canvas-dock" role="toolbar" aria-label="历史与缩放">
        <div className="tb-group">
          <button className="tb-btn tb-btn-sm" title="撤销（Ctrl+Z）" aria-label="撤销" disabled={!p.canUndo} onClick={p.onUndo}>
            <Icon name="undo" size={16} />
          </button>
          <button className="tb-btn tb-btn-sm" title="重做（Ctrl+Shift+Z）" aria-label="重做" disabled={!p.canRedo} onClick={p.onRedo}>
            <Icon name="redo" size={16} />
          </button>
        </div>
        <span className="tb-sep" />
        <div className="tb-group">
          <button className="tb-btn tb-btn-sm" title="缩小（Ctrl+-）" aria-label="缩小" onClick={() => p.onZoom(-1)}>
            <Icon name="minus" size={15} />
          </button>
          <button className="tb-zoom" title="重置为 100%" onClick={() => p.onZoom(0)}>
            {Math.round(p.zoom * 100)}%
          </button>
          <button className="tb-btn tb-btn-sm" title="放大（Ctrl+=）" aria-label="放大" onClick={() => p.onZoom(1)}>
            <Icon name="plus" size={15} />
          </button>
        </div>
      </div>
    </>
  );
}
