import { sliderTheme } from '../../../server/src/creation/vendor/sliders.mjs';
import { useEffect, useRef, useState } from 'react';
export type Linear = { type: 'linear'; k: number; b: number; ref: null | [number, number] };
export function validState(s: Linear) {
  const ok = (n: number) => Number.isFinite(n) && Math.abs(n) <= 5;
  return (
    s?.type === 'linear' &&
    ok(s.k) &&
    ok(s.b) &&
    (s.ref === null || (Array.isArray(s.ref) && s.ref.length === 2 && s.ref.every(ok)))
  );
}
export function Frame({
  html,
  exit,
  onState,
  onRatio,
  onThumbnail,
  state,
}: {
  html: string;
  exit?: () => void;
  onState?: (s: Linear) => void;
  state?: Linear;
  onThumbnail?: (blob: Blob | null) => void;
  onRatio?: (ratio:number)=>void;
}) {
  const ref = useRef<HTMLIFrameElement>(null);
  const [error, setError] = useState('');
  const handlers = useRef({ exit, onState, state, onRatio, onThumbnail });
  handlers.current = { exit, onState, state, onRatio, onThumbnail };
  useEffect(() => {
    const listen = (e: MessageEvent) => {
      if (!ref.current || e.source !== ref.current.contentWindow || e.origin !== 'null') return;
      const h = handlers.current;
      if (e.data?.type === 'thumbnail') {
        const blob = e.data.blob;
        h.onThumbnail?.(blob instanceof Blob && blob.type === 'image/jpeg' && blob.size <= 512000 ? blob : null);
      }
      if (e.data?.type === 'size') {
        const ratio = e.data.width / e.data.height;
        if (Number.isFinite(ratio) && ratio > 0) h.onRatio?.(ratio);
      }
      if (e.data?.type === 'error') setError(String(e.data.message).slice(0, 240));
      if (e.data?.type === 'escape') h.exit?.();
      if (validState(e.data))
        h.onState?.({
          type: 'linear',
          k: e.data.k,
          b: e.data.b,
          ref: e.data.ref ? [e.data.ref[0], e.data.ref[1]] : null,
        });
      if (e.data?.type === 'ready' && h.state) ref.current.contentWindow?.postMessage(h.state, '*');
    };
    window.addEventListener('message', listen);
    return () => window.removeEventListener('message', listen);
  }, []);
  useEffect(() => {
    if (state) ref.current?.contentWindow?.postMessage(state, '*');
  }, [state]);
  return (
    <>
      <iframe
        className="lesson-frame"
        ref={ref}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        title="互动演示"
        src="/lesson-frame.html"
        onLoad={() => ref.current?.contentWindow?.postMessage({ type: 'init', html: sliderTheme + html, capture: !!onThumbnail }, '*')}
      />
      {error && (
        <div className="lesson-error" role="alert">
          演示运行异常 · {error}
        </div>
      )}
    </>
  );
}
