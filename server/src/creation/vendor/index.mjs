// SPDX-License-Identifier: Apache-2.0
import { sliderTheme } from "./sliders.mjs";
// No runtime dependencies. The same document is used by the CLI and WeduBoard.
export function linearDemo(k = 1, b = 0, compare = false) {
  if (![k, b].every((n) => Number.isFinite(n) && Math.abs(n) <= 5))
    throw Error("参数范围为 -5 到 5");
  return `<style>
*{box-sizing:border-box}body{margin:0;padding:clamp(10px,3vw,32px);font:15px system-ui;color:#193841;background:#f6faf9;height:100dvh;display:flex;flex-direction:column;gap:10px}
header,footer,label{display:flex;gap:12px;align-items:center;flex-wrap:wrap}
strong{font-size:20px}output{font:600 18px monospace;color:#08796e;margin-left:auto}
canvas{background:white;border:1px solid #d6e5e0;border-radius:14px;min-height:100px;flex:1;width:100%}
input{accent-color:#08796e;min-width:80px;flex:1}label{flex:1;font-weight:bold}button{border:1px solid #b9d4ce;background:white;color:inherit;border-radius:8px;padding:7px 12px}
</style><header><strong>一次函数</strong>斜率与截距<output></output></header>
<canvas></canvas><footer><label>k<input aria-label="斜率 k" type="range" min="-5" max="5" step="0.1" value="${k}"></label>
<label>b<input aria-label="截距 b" type="range" min="-5" max="5" step="0.1" value="${b}"></label>
${compare ? '<button id="keep">保留对照</button>' : ""}<button id="reset">重置</button></footer>
<script>
const canvas=document.querySelector('canvas'),ctx=canvas.getContext('2d'),[k,b]=document.querySelectorAll('input');
let ref=${compare ? "[1,0]" : "null"};
function draw(){
 const w=canvas.clientWidth,h=canvas.clientHeight,s=Math.max(12,Math.min(w,h)/14),d=Math.min(devicePixelRatio,2);
 canvas.width=w*d;canvas.height=h*d;ctx.scale(d,d);ctx.translate(w/2,h/2);
 function line(x,y,X,Y,c,width){ctx.beginPath();ctx.moveTo(x,y);ctx.lineTo(X,Y);ctx.lineWidth=width;ctx.strokeStyle=c;ctx.stroke()}
 ctx.fillStyle='#556f74';ctx.font='11px system-ui';
 for(let i=-Math.ceil(w/s/2);i<=w/s/2;i++){line(i*s,-h,i*s,h,i?'#e5efee':'#60767c',1);if(i%2===0)ctx.fillText(i,i*s+3,13)}
 for(let i=-Math.ceil(h/s/2);i<=h/s/2;i++){line(-w,-i*s,w,-i*s,i?'#e5efee':'#60767c',1);if(i&&i%2===0)ctx.fillText(i,4,-i*s-3)}
 const plot=(m,n,c)=>line(-w,w*m-n*s,w,-w*m-n*s,c,3);
 if(ref)plot(...ref,'#ea9844');plot(+k.value,+b.value,'#078577');
 ctx.beginPath();ctx.arc(0,-b.value*s,5,0,7);ctx.fillStyle='#078577';ctx.fill();
 const term=+k.value===1?'x':+k.value===-1?'−x':k.value+'x';
 document.querySelector('output').textContent='y = '+(+k.value===0?b.value:term+(+b.value===0?'':(+b.value<0?' − ':' + ')+Math.abs(b.value)));
}
function sync(){draw();parent.postMessage({type:'linear',k:+k.value,b:+b.value,ref},'*')}
k.oninput=b.oninput=sync;
document.querySelector('#reset').onclick=()=>{k.value=k.defaultValue;b.value=b.defaultValue;ref=${compare ? "[1,0]" : "null"};sync()};
const keep=document.querySelector('#keep');if(keep)keep.onclick=()=>{ref=[+k.value,+b.value];sync()};
onmessage=e=>{if(e.source===parent&&e.data?.type==='linear'){k.value=e.data.k;b.value=e.data.b;ref=e.data.ref;draw()}};
new ResizeObserver(draw).observe(canvas);draw();
</script>`;
}

// WeduBoard: removed the per-lesson character limit.
export function validateDemo(html) {
  if (typeof html !== "string" || !html.trim())
    throw Error("演示为空");
  if (!/<(canvas|svg|input|button|select)\b/i.test(html))
    throw Error("请提供可交互的控件或图形");
  if (
    /<(?:base|meta|link|iframe|object|embed|form|a|frame)\b|\b(?:src|href|action)\s*=\s*["']?(?!data:)[^\s"']|\b(?:fetch|open|import|sendBeacon|WebSocket|XMLHttpRequest|location|eval)\s*[(.=]/i.test(
      html,
    )
  )
    throw Error("请移除外部资源、导航或网络访问，仅保留内联样式和脚本");
  return html;
}

export const policy =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'; connect-src 'none'; frame-src 'none'";
export function standalone(html) {
  const content =
    '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta http-equiv="Content-Security-Policy" content="' +
    policy +
    '">' +
    sliderTheme + validateDemo(html);
  const attr = content
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;");
  return (
    '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>EduLab · 互动演示</title><style>body{margin:0}iframe{width:100%;height:100dvh;border:0;display:block}</style><iframe sandbox="allow-scripts" referrerpolicy="no-referrer" srcdoc="' +
    attr +
    '"></iframe>'
  );
}
