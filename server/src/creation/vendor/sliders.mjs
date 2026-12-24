// SPDX-License-Identifier: Apache-2.0
// Shared by the sandbox viewer and standalone HTML. Keep native range semantics.
const range = 'input[type="range"][data-edu-slider]';
const track = `
  box-sizing:border-box!important;
  height:var(--edu-track)!important;
  border:0!important;
  border-radius:999px!important;
  box-shadow:none!important;
  background:linear-gradient(var(--edu-direction,90deg),var(--edu-accent) var(--edu-center),var(--edu-rest) var(--edu-center))!important;
`;
const thumb = `
  appearance:none!important;
  -webkit-appearance:none!important;
  box-sizing:border-box!important;
  width:var(--edu-diameter)!important;
  height:var(--edu-diameter)!important;
  border-radius:50%!important;
  border:3px solid var(--edu-accent)!important;
  background:#fff!important;
  box-shadow:0 0 0 var(--edu-halo,0px) color-mix(in srgb,var(--edu-accent) 17%,transparent)!important;
  transition:box-shadow .12s ease;
`;

export const sliderTheme = `<style>
@media (forced-colors:none) {
  ${range} {
    appearance:none!important;
    -webkit-appearance:none!important;
    height:30px!important;
    box-sizing:border-box!important;
    padding:0!important;
    border:0!important;
    background:transparent!important;
    box-shadow:none!important;
    vertical-align:middle;
    cursor:pointer;
    --edu-diameter:18px;
    --edu-track:6px;
    --edu-accent:var(--slider-accent,var(--edu-color,#087f74));
    --edu-rest:#d8e2e8;
  }
  ${range}[data-edu-slider="dark"] {
    --edu-rest:#26374a;
  }
  ${range}:dir(rtl) { --edu-direction:270deg }
  ${range}::-webkit-slider-runnable-track { ${track} }
  ${range}::-moz-range-track { ${track} }
  ${range}::-moz-range-progress { background:transparent!important }
  ${range}::-webkit-slider-thumb { ${thumb} margin-top:calc((var(--edu-track) - var(--edu-diameter)) / 2)!important }
  ${range}::-moz-range-thumb { ${thumb} }
  ${range}:enabled:hover { --edu-halo:5px }
  ${range}:enabled:active { --edu-halo:3px;cursor:grabbing }
  ${range}:focus-visible { outline:2px solid var(--edu-accent)!important;outline-offset:2px;border-radius:8px }
  ${range}:disabled { cursor:not-allowed;opacity:.52 }
  @media (pointer:coarse) { ${range} { height:44px!important } }
  @media (prefers-reduced-motion:reduce) {
    ${range}::-webkit-slider-thumb { transition:none!important }
    ${range}::-moz-range-thumb { transition:none!important }
  }
}
</style>
<script>
(()=>{
  const sliders=new Map();
  function update(el) {
    const min=el.min===''?0:Number(el.min),max=el.max===''?100:Number(el.max);
    const ratio=max>min?Math.min(1,Math.max(0,(el.valueAsNumber-min)/(max-min))):0;
    if(sliders.get(el)===ratio)return;
    sliders.set(el,ratio);
    el.style.setProperty('--edu-fill',ratio*100+'%');
    // The thumb travels between the two semicircle centers.
    el.style.setProperty('--edu-center','calc(var(--edu-fill) + var(--edu-diameter) * '+(0.5-ratio)+')');
  }
  // Programmatic changes (playback, reset, second display) do not emit input.
  // Keep a single frame callback and stop when there are no sliders.
  let pending=false;
  function refresh() {
    for(const el of sliders.keys()){
      if(!el.isConnected||el.type!=='range')sliders.delete(el);
      else update(el);
    }
    pending=sliders.size>0;
    if(pending)requestAnimationFrame(refresh);
  }
  function setup(el) {
    if(sliders.has(el)||el.hasAttribute('data-native-slider'))return;
    const css=getComputedStyle(el);
    if(css.writingMode.startsWith('vertical')||el.getAttribute('orient')==='vertical')return;
    let dark=false;
    for(let p=el.parentElement;p;p=p.parentElement){
      const rgb=getComputedStyle(p).backgroundColor.match(/[0-9.]+/g);
      if(!rgb||rgb.length<3||Number(rgb[3])<.5)continue;
      dark=.2126*rgb[0]+.7152*rgb[1]+.0722*rgb[2]<130;
      break;
    }
    const accent=css.accentColor;
    el.style.setProperty('--edu-color',accent&&accent!=='auto'?accent:dark?'#52ddc7':'#087f74');
    el.dataset.eduSlider=dark?'dark':'light';
    update(el);
    if(!pending){
      pending=true;
      requestAnimationFrame(refresh);
    }
  }
  function scan(node) {
    if(node.matches?.('input[type="range"]'))setup(node);
    node.querySelectorAll?.('input[type="range"]').forEach(setup);
  }
  addEventListener('DOMContentLoaded',()=>{
    scan(document);
    new MutationObserver(records=>{
      for(const record of records) for(const node of record.addedNodes) scan(node);
    }).observe(document.body,{childList:true,subtree:true});
    document.addEventListener('input',e=>{if(sliders.has(e.target))update(e.target)},true);
  });
})();
</script>`;
