import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Progress } from './api';

export function progressLabel(live?: Progress) {
  if (!live) return '正在提交需求';
  if (live.repair) return '正在修复课件';
  if (live.chars) return '正在编写互动页面';
  return live.attempts > 1 ? '正在重新请求模型' : '等待模型返回';
}

function Answer({ text }: { text: string }) {
  const view = useRef<HTMLPreElement>(null);
  useLayoutEffect(() => {
    const node = view.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [text]);
  return (
    <div className="gen-answer">
      <pre ref={view} aria-label="模型实时回答"><span>{text}<i /></span></pre>
    </div>
  );
}

export function LessonParticles() {
  return (
    <svg className="lesson-particles" viewBox="0 0 96 40" aria-hidden="true">
      {Array.from({ length: 36 }, (_, i) => (
        <circle key={i} cx="0" cy="20" r={0.8 + (i % 4) * 0.32}
          fill={i % 7 ? '#0b9d87' : '#efa93d'}
          style={{ animationDelay: `-${i * 0.137}s`, transformOrigin: `0 ${(i * 13) % 39}px` }} />
      ))}
      <path d="M78 11 L92 20 L78 29 Z" fill="#08786a" />
    </svg>
  );
}

export function Generation({ live, prompt, checking }: { live?: Progress; prompt: string; checking: boolean }) {
  const [now, tick] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => tick(Date.now()), 500);
    return () => clearInterval(timer);
  }, []);
  const seconds = live ? Math.max(0, Math.floor((now - live.started) / 1000)) : 0;
  const current = checking ? 3 : live?.repair || live?.chars ? 2 : live ? 1 : 0;
  const title = checking ? '正在载入已检查的课件' : progressLabel(live);
  return (
    <div className="generation">
      <div className="gen-sheet">
        <div className="gen-top"><span>互动课件 · {live?.attempts && live.attempts > 1 ? '第 ' + live.attempts + ' 次请求' : '快速生成'}</span>
          <LessonParticles />
          <time>{String(Math.floor(seconds / 60)).padStart(2,'0')}:{String(seconds % 60).padStart(2,'0')}</time>
        </div>
        <div className="gen-model">
          <span title={live?.model}>{live?.model || '正在连接模型'}</span>
          <strong title="从请求开始计算的平均输出速度，≈ 表示估算值">
            {live?.speed == null ? '—' : (live.estimated ? '≈ ' : '') + live.speed.toFixed(1)} token/s
          </strong>
        </div>
        {live?.preview ? <Answer text={live.preview} /> : <svg className="gen-plot" viewBox="0 0 440 126" aria-hidden="true">
          <path d="M20 105 H424 M44 9 V118" stroke="#b3ccc7" fill="none"/>
          <path d="M44 98 C124 99 134 20 217 20 S320 98 403 98" stroke="#bfded8" fill="none" strokeWidth="3"/>
          <path className="gen-wave" d="M44 98 C124 99 134 20 217 20 S320 98 403 98" stroke="#09836f" strokeWidth="4" fill="none" pathLength="100" strokeLinecap="round"/>
          <path d="M217 20 V105" stroke="#73b4a8" strokeDasharray="4 4"/>
          <circle cx="217" cy="20" r="6" fill="#efad50" stroke="white" strokeWidth="2"/>
          <circle cx="44" cy="98" r="4" fill="#08786a"/><circle cx="403" cy="98" r="4" fill="#08786a"/>
        </svg>}
        <h2 role="status">{title}</h2>
        <p>{prompt}</p>
        <ol>{['提交需求','连接模型','生成页面','校验与保存'].map((s,i) =>
          <li key={s} className={i === current ? 'active' : i < current ? 'done' : ''}>
            <span>{i<current?'✓':i+1}</span>{s}
          </li>)}</ol>
        <div className="gen-info">
          {checking ? '已完成脚本检查和离线打包' : live?.chars ? <>已接收 <b>{live.chars.toLocaleString()}</b> 个字符</> : '收到正文后将实时显示模型回答'}
        </div>
        <small>可以收起面板继续写板书，完成后会在白板底部提醒。</small>
      </div>
    </div>
  );
}
