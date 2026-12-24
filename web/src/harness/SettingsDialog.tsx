import { useCallback, useEffect, useMemo, useState } from 'react';
import { SUBJECTS, SUBJECT_IDS, type SubjectId } from '../subjects/subjects';
import { useStore } from '../board/useStore';
import { Select, Switch } from '../ui/controls';
import type { SettingsTarget } from '../ui/uiStore';
import { askConfirm } from '../ui/ChoiceDialog';
import { Icon } from '../ui/icons';
import { SegGroup } from '../ui/Segmented';
import {
  deleteTeachingContext,
  getModelSettings,
  removeProvider,
  saveModelRouting,
  saveProvider,
  saveTeachingContext,
  scanProviderModels,
  testModelConnection,
  type AiProviderView,
  type AiRoutingConfig,
  type ModelSettingsResponse,
  type ProviderPreset,
  type SlotBinding,
  type TeachingContextItem,
} from './api';
import { FirstAiSetup, setupError } from './FirstAiSetup';
import { TokenUsagePanel } from './TokenUsagePanel';
import { teachingContextStore } from './contextStore';
import { SocialPanel } from '../ui/SocialPanel';

const QUICK_PRESET_IDS = new Set(['openai-compat', 'dashscope', 'deepseek', 'volcengine', 'ollama', 'qwen-image']);

interface Props {
  initialTab: SettingsTarget;
  onClose: () => void;
  onChanged: () => void;
  notify: (msg: string, kind?: 'info' | 'error') => void;
}

const CONTEXT_TEMPLATES: Record<
  SubjectId,
  { name: string; grade: string; textbook: string; allowedScope: string; forbiddenPoints: string[]; styleRules: string }[]
> = {
  math: [
    {
      name: '八下 · 勾股定理阶段（严禁超纲）',
      grade: '八年级',
      textbook: '人教版八年级下册 第十七章',
      allowedScope: '全等三角形、轴对称、整式与分式、二次根式、勾股定理及逆定理',
      forbiddenPoints: ['锐角三角函数', '相似三角形', '二次函数', '余弦定理', '一元二次方程求根公式'],
      styleRules: '几何解答题必须按全等/勾股分步书写推导过程，严禁出现 sin/cos 或相似比。',
    },
    {
      name: '八下 · 一次函数专题',
      grade: '八年级',
      textbook: '人教版八年级下册 第十九章',
      allowedScope: '平面直角坐标系、函数概念、正比例函数与一次函数图象性质、待定系数法',
      forbiddenPoints: ['二次函数', '反比例函数', '导数斜率公式', '两点间距离公式直接套用'],
      styleRules: '涉及图象交点与面积问题优先结合坐标轴截距分步设分。',
    },
    {
      name: '九上 · 一元二次方程与圆基础',
      grade: '九年级',
      textbook: '人教版九年级上册',
      allowedScope: '一元二次方程解法与根的判别式、韦达定理、旋转、圆的基本性质与切线',
      forbiddenPoints: ['解析几何圆方程', '三角函数和差公式', '四点共圆竞赛定理'],
      styleRules: '压轴小问注意分类讨论，给分点清晰。',
    },
  ],
  physics: [
    {
      name: '八下 · 力学与压强浮力阶段',
      grade: '八年级',
      textbook: '人教版八年级物理下册',
      allowedScope: '重力、弹力、摩擦力、二力平衡、压强、液体压强、阿基米德原理与浮沉条件',
      forbiddenPoints: ['动量定理', '机械能守恒定律', '斜面上力的正交分解三角函数'],
      styleRules: '计算题必须写出原始公式、代入带单位数据，g 默认取 10 N/kg。',
    },
    {
      name: '九年级 · 欧姆定律与电功率',
      grade: '九年级',
      textbook: '人教版九年级物理全一册',
      allowedScope: '串并联电路规律、电压电阻、欧姆定律、电功与电功率、焦耳定律',
      forbiddenPoints: ['闭合电路欧姆定律（电源内阻）', '基尔霍夫定律', '交流电有效值'],
      styleRules: '实验探究题强调控制变量法表述规范与电表量程选择分析。',
    },
  ],
  chemistry: [
    {
      name: '九上 · 化学方程式初学阶段',
      grade: '九年级',
      textbook: '人教版九年级化学上册 第五单元',
      allowedScope: '空气与氧气、水与微观粒子、化学式与化合价、质量守恒定律、简单化学方程式书写与计算',
      forbiddenPoints: ['酸碱中和滴定', '离子方程式', '氧化还原电子转移配平', '物质的量（mol）'],
      styleRules: '利用化学方程式计算严格按「设、方、关、比、算、答」六步规范书写，提供相对原子质量。',
    },
    {
      name: '九下 · 酸碱盐综合复习',
      grade: '九年级',
      textbook: '人教版九年级化学下册',
      allowedScope: '金属活动性顺序、溶液溶解度、常见酸碱盐性质与复分解反应条件、物质鉴别除杂',
      forbiddenPoints: ['化学平衡常数', '水解平衡', '原电池电极反应式'],
      styleRules: '推断与实验探究题需明确实验现象（沉淀颜色、气泡）与结论的对应关系。',
    },
  ],
};

type SlotKey = 'default' | 'vision' | 'reasoning' | 'fast' | 'image';

const SLOT_DEFS: {
  key: SlotKey;
  routingKey: 'defaultSlot' | 'visionSlot' | 'reasoningSlot' | 'fastSlot' | 'imageSlot';
  short: string;
  title: string;
  tag: string;
  desc: string;
  emptyLabel: string;
  unsetText: string;
}[] = [
  {
    key: 'default',
    routingKey: 'defaultSlot',
    short: '主模型',
    title: '主模型',
    tag: '默认兜底',
    desc: '其余对话类槽位未单独指定时自动沿用',
    emptyLabel: '自动（使用首个可用模型或 .env）',
    unsetText: '未配置',
  },
  {
    key: 'vision',
    routingKey: 'visionSlot',
    short: '识图',
    title: '板书 / 截屏识别',
    tag: 'Vision',
    desc: '拍照录题与板书识图优先使用多模态模型',
    emptyLabel: '跟随主模型',
    unsetText: '未配置',
  },
  {
    key: 'reasoning',
    routingKey: 'reasoningSlot',
    short: '命题',
    title: '理科命题与编排',
    tag: 'Reasoning',
    desc: '出题、变式生成、规则绘图与试卷规划',
    emptyLabel: '跟随主模型',
    unsetText: '未配置',
  },
  {
    key: 'fast',
    routingKey: 'fastSlot',
    short: '验算',
    title: '盲算验算与知识点',
    tag: 'Fast',
    desc: 'Verifier 独立重算校对与知识点归类',
    emptyLabel: '跟随主模型',
    unsetText: '未配置',
  },
  {
    key: 'image',
    routingKey: 'imageSlot',
    short: '生图',
    title: 'AI 文生图配图',
    tag: 'Image · 可选',
    desc: '不回退文本模型；未启用时使用规则矢量绘图',
    emptyLabel: '不启用（仅使用规则矢量图）',
    unsetText: '未启用（使用规则矢量图）',
  },
];

const IMAGE_ONLY_MODEL_RE =
  /(dall-e|gpt-image|qwen-image|flux|kolors|cogview|seedream|wanx|wan\d+\.\d+-(?:t2i|image)|stable-diffusion|sdxl|imagen|midjourney|jimeng|ideogram|recraft)/i;

function isImageOnlyModel(model: string): boolean {
  return IMAGE_ONLY_MODEL_RE.test((model || '').trim());
}

function shortEndpoint(url: string): string {
  try {
    const u = new URL(url);
    const path = u.pathname.replace(/\/+$/, '');
    return path && path !== '/' ? `${u.host}${path}` : u.host;
  } catch {
    return url;
  }
}

function slotValue(s: SlotBinding | null): string {
  return s ? `${s.providerId}::${s.model}` : '';
}

function parseSlotValue(v: string): SlotBinding | null {
  if (!v) return null;
  const idx = v.indexOf('::');
  if (idx <= 0) return null;
  return { providerId: v.slice(0, idx), model: v.slice(idx + 2) };
}

export function SettingsDialog({ initialTab, onClose, onChanged, notify }: Props) {
  const boardSubject = useStore((s) => s.board.subject);
  const [tab, setTab] = useState(initialTab);
  const modelsTab = tab === 'models' || tab === 'setup' || tab === 'manual';
  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  // ---------- 模型路由状态 ----------
  const [data, setData] = useState<ModelSettingsResponse | null>(null);
  const [loadingModels, setLoadingModels] = useState(true);
  const [providerMode, setProviderMode] = useState<'guided' | 'manual' | null>(null);
  const guided = providerMode === 'guided';
  const starter = initialTab !== 'manual' && !data?.resolved.default && data?.presets.find((preset) => preset.id === 'deepseek');
  const [editingProvId, setEditingProvId] = useState<string | null>(null);
  const providerTitle = guided ? '三步开通 AI' : editingProvId ? '编辑模型服务' : '添加模型服务';
  const [activePresetId, setActivePresetId] = useState<string | null>(null);
  const [provName, setProvName] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [allowEmptyKey, setAllowEmptyKey] = useState(false);
  const [selectedModel, setSelectedModel] = useState('');
  const [modelChoices, setModelChoices] = useState<string[]>([]);
  const [testing, setTesting] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [savingProv, setSavingProv] = useState(false);
  const [probeMsg, setProbeMsg] = useState<{ ok: boolean; text: string } | null>(null);

  // ---------- 教学上下文状态 ----------
  const [ctxSubject, setCtxSubject] = useState<SubjectId>(boardSubject);
  const [contexts, setContexts] = useState<TeachingContextItem[]>([]);
  const [editingCtxId, setEditingCtxId] = useState<string | null>(null);
  const [ctxName, setCtxName] = useState('');
  const [ctxGrade, setCtxGrade] = useState('八年级');
  const [ctxTextbook, setCtxTextbook] = useState('');
  const [ctxScope, setCtxScope] = useState('');
  const [ctxForbidden, setCtxForbidden] = useState('');
  const [ctxStyle, setCtxStyle] = useState('');
  const [ctxAutoFig, setCtxAutoFig] = useState(true);
  const [ctxRepairs, setCtxRepairs] = useState(2);
  const [savingCtx, setSavingCtx] = useState(false);

  const loadModels = useCallback(async () => {
    setLoadingModels(true);
    try {
      const res = await getModelSettings();
      setData(res);
    } catch (e) {
      notify(`读取模型设置失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    } finally {
      setLoadingModels(false);
    }
  }, [notify]);

  const loadContexts = useCallback(
    async (subj: SubjectId) => {
      try {
        await teachingContextStore.refresh(subj);
        const list = teachingContextStore.get().itemsBySubject[subj] ?? [];
        setContexts(list);
      } catch (e) {
        notify(`读取教学护栏失败：${e instanceof Error ? e.message : String(e)}`, 'error');
      }
    },
    [notify],
  );

  useEffect(() => {
    void loadModels();
  }, [loadModels]);

  useEffect(() => {
    void loadContexts(ctxSubject);
  }, [ctxSubject, loadContexts]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (document.querySelector('.ui-menu, .choice-backdrop--top')) return;
      if (providerMode) {
        if (!savingProv && !testing && !scanning) {
          setProviderMode(null);
          setApiKey('');
          setProbeMsg(null);
        }
        return;
      }
      onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, providerMode, savingProv, testing, scanning]);

  const allSlotOptions = useMemo(() => {
    const out: { value: string; label: string }[] = [];
    for (const p of data?.providers ?? []) {
      for (const m of p.models) {
        out.push({ value: `${p.id}::${m}`, label: `${p.name} · ${m}` });
      }
    }
    return out;
  }, [data]);

  const providerSlots = useMemo(() => {
    const map = new Map<string, { key: SlotKey; short: string; warn?: boolean }[]>();
    if (!data) return map;
    for (const def of SLOT_DEFS) {
      const r = data.resolved[def.key];
      if (!r || r.source !== 'db') continue;
      const warn = def.key === 'vision' && data.visionCapability?.supportsVision === false;
      const list = map.get(r.providerId) ?? [];
      list.push({ key: def.key, short: def.short, warn });
      map.set(r.providerId, list);
    }
    return map;
  }, [data]);

  const quickPresets = (data?.presets ?? []).filter((pr) => QUICK_PRESET_IDS.has(pr.id));
  const presetOptions = useMemo(() => [
    { value: '', label: '自定义 OpenAI 兼容服务' },
    ...(data?.presets ?? []).map((pr) => ({
      value: pr.id,
      label: pr.name,
      hint: (pr.category === 'image' || pr.id.endsWith('-image') ? 'AI 生图' : '对话 / 识图') + ' · ' + pr.id,
    })),
  ], [data]);
  const activePreset = useMemo(
    () => (activePresetId ? (data?.presets ?? []).find((pr) => pr.id === activePresetId) ?? null : null),
    [data, activePresetId],
  );

  const modelOptions = useMemo(() => {
    const merged: string[] = [];
    const seen = new Set<string>();
    const push = (m: string) => {
      const t = m.trim();
      if (!t || seen.has(t)) return;
      seen.add(t);
      merged.push(t);
    };
    push(selectedModel);
    for (const m of modelChoices) push(m);
    return merged.map((m) => ({ value: m, label: m }));
  }, [selectedModel, modelChoices]);

  const applyPreset = (p?: ProviderPreset) => {
    setActivePresetId(p?.id ?? null);
    setProvName(p?.name ?? '');
    setBaseUrl(p?.baseUrl ?? '');
    setApiKey('');
    setAllowEmptyKey(p?.allowEmptyKey ?? false);
    setModelChoices(p?.suggestedModels ?? []);
    setSelectedModel(p?.suggestedModels[0] ?? '');
    setProbeMsg(null);
  };

  const openAddProvider = (preset?: ProviderPreset, mode: 'manual' | 'guided' = 'manual') => {
    setEditingProvId(null);
    applyPreset(preset);
    setProviderMode(mode);
  };

  useEffect(() => {
    if ((tab !== 'setup' && tab !== 'manual') || loadingModels) return;
    setTab('models');
    if (tab === 'manual' && data) openAddProvider();
    else if (starter) openAddProvider(starter, 'guided');
  }, [tab, loadingModels, starter, data]);

  const openEditProvider = (p: AiProviderView) => {
    setEditingProvId(p.id);
    setActivePresetId(null);
    setProvName(p.name);
    setBaseUrl(p.baseUrl);
    setApiKey('');
    setAllowEmptyKey(p.allowEmptyKey);
    const isImg = isImageOnlyModel(p.models[0] ?? '');
    const normBase = p.baseUrl.replace(/\/+$/, '');
    const matchedPreset =
      data?.presets.find((pr) => pr.baseUrl.replace(/\/+$/, '') === normBase && (pr.category === 'image') === isImg) ??
      data?.presets.find((pr) => pr.baseUrl.replace(/\/+$/, '') === normBase);
    const choices = [...new Set([...p.models, ...(matchedPreset?.suggestedModels ?? [])])];
    setModelChoices(choices);
    setSelectedModel(p.models[0] ?? choices[0] ?? '');
    setProbeMsg(null);
    setProviderMode('manual');
  };

  const closeProvModal = () => {
    if (savingProv || testing || scanning) return;
    setProviderMode(null);
    setApiKey('');
    setProbeMsg(null);
  };

  const handleScan = async () => {
    setScanning(true);
    setProbeMsg(null);
    try {
      const res = await scanProviderModels({
        providerId: editingProvId ?? undefined,
        baseUrl,
        apiKey: apiKey.trim() || undefined,
        allowEmptyKey,
      });
      if (!res.models.length) {
        setProbeMsg({ ok: false, text: '连接成功，但该服务端未返回任何已安装模型。' });
      } else {
        setModelChoices(res.models);
        setSelectedModel((prev) => (prev && res.models.includes(prev) ? prev : res.models[0]));
        setProbeMsg({
          ok: true,
          text: `已从${res.source === 'ollama' ? '本机 Ollama' : '接口'}自动发现 ${res.models.length} 个模型，可在上方下拉框中搜索并单选`,
        });
      }
    } catch (e) {
      setProbeMsg({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setScanning(false);
    }
  };

  const handleTest = async () => {
    const model = selectedModel.trim();
    if (!model) {
      setProbeMsg({ ok: false, text: '请先选择或扫描一个模型。' });
      return;
    }
    setTesting(true);
    setProbeMsg(null);
    try {
      const res = await testModelConnection({
        providerId: editingProvId ?? undefined,
        baseUrl,
        apiKey: apiKey.trim() || undefined,
        allowEmptyKey,
        model,
      });
      if (res.ok) {
        setProbeMsg({ ok: true, text: `连通正常（${res.latencyMs} ms）· 模型响应：${res.replyPreview}` });
      } else {
        setProbeMsg({ ok: false, text: res.error ?? '连接测试失败' });
      }
    } catch (e) {
      setProbeMsg({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setTesting(false);
    }
  };

  const handleSaveProvider = async () => {
    const model = selectedModel.trim();
    if (!provName.trim() || !baseUrl.trim() || !model) {
      notify('请填写供应商名称、接口地址并选择一个模型', 'error');
      return;
    }
    setSavingProv(true);
    try {
      if (guided) {
        setProbeMsg(null);
        const key = apiKey.trim();
        if (!key.startsWith('sk-') || /[\s*•…]/.test(key) || key.length <= 3) {
          setProbeMsg({ ok: false, text: '请粘贴以 sk- 开头的完整密钥。若只能看到星号，请重新创建。' });
          return;
        }
        try {
          const result = await testModelConnection({ baseUrl, apiKey: key, model });
          if (!result.ok) {
            setProbeMsg({ ok: false, text: setupError(result.error ?? '') });
            return;
          }
        } catch (e) {
          setProbeMsg({ ok: false, text: setupError(e instanceof Error ? e.message : String(e)) });
          return;
        }
      }
      await saveProvider({
        id: editingProvId ?? undefined,
        name: provName.trim(),
        baseUrl: baseUrl.trim(),
        apiKey: editingProvId && !apiKey.trim() ? undefined : apiKey.trim(),
        allowEmptyKey,
        models: [model],
      });
      const wasEditing = Boolean(editingProvId);
      setApiKey('');
      setEditingProvId(null);
      setProbeMsg(null);
      setProviderMode(null);
      await loadModels();
      onChanged();
      notify(guided ? 'AI 已连接，回到白板圈选一道题即可试用' : wasEditing ? '模型服务配置已更新' : '模型服务已加密保存并生效');
    } catch (e) {
      if (guided) {
        setProbeMsg({ ok: false, text: '测试成功，但未能确认保存。请重新打开设置检查是否已添加。' });
        return;
      }
      notify(`保存失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    } finally {
      setSavingProv(false);
    }
  };

  const updateRouting = async (patch: Partial<AiRoutingConfig>) => {
    if (!data) return;
    const next: AiRoutingConfig = { ...data.routing, ...patch };
    try {
      await saveModelRouting(next);
      await loadModels();
      onChanged();
      notify('模型路由已更新');
    } catch (e) {
      notify(`更新路由失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    }
  };

  const fillContextForm = (c: TeachingContextItem) => {
    setEditingCtxId(c.id);
    setCtxName(c.name);
    setCtxSubject(c.subject);
    setCtxGrade(c.grade);
    setCtxTextbook(c.textbook);
    setCtxScope(c.allowedScope);
    setCtxForbidden(c.forbiddenPoints.join('、'));
    setCtxStyle(c.styleRules);
    setCtxAutoFig(c.autoFigure);
    setCtxRepairs(c.maxRepairs);
  };

  const resetContextForm = () => {
    setEditingCtxId(null);
    setCtxName('');
    setCtxGrade('八年级');
    setCtxTextbook('');
    setCtxScope('');
    setCtxForbidden('');
    setCtxStyle('');
    setCtxAutoFig(true);
    setCtxRepairs(2);
  };

  const handleSaveContext = async (activateNow: boolean) => {
    if (!ctxName.trim()) {
      notify('请填写教学进度卡名称（如「八下·勾股定理阶段」）', 'error');
      return;
    }
    setSavingCtx(true);
    try {
      const forbiddenPoints = ctxForbidden
        .split(/[,，、\n]/)
        .map((s) => s.trim())
        .filter(Boolean);
      const res = await saveTeachingContext({
        id: editingCtxId ?? undefined,
        name: ctxName.trim(),
        subject: ctxSubject,
        grade: ctxGrade.trim(),
        textbook: ctxTextbook.trim(),
        allowedScope: ctxScope.trim(),
        forbiddenPoints,
        styleRules: ctxStyle.trim(),
        autoFigure: ctxAutoFig,
        maxRepairs: ctxRepairs,
        isActive: activateNow,
      });
      teachingContextStore.setItems(ctxSubject, res.items);
      setContexts(res.items);
      resetContextForm();
      notify(activateNow ? `已保存并启用「${res.context.name}」护栏` : `已保存「${res.context.name}」`);
    } catch (e) {
      notify(`保存失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    } finally {
      setSavingCtx(false);
    }
  };

  return (
    <div className="choice-backdrop" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="harness-modal" role="dialog" aria-label="教研工作台与模型设置">
        <header className="harness-modal-head">
          <div>
            <h3>教研工作台设置</h3>
            <p className="muted small">本地加密存储凭据 · 按角色分工路由模型 · 考纲进度护栏自动防超纲</p>
          </div>
          <div className="harness-head-right">
            <SegGroup role="tablist" aria-label="设置页签">
              <button role="tab" aria-selected={modelsTab} className={modelsTab ? 'is-on' : ''} onClick={() => setTab('models')}>
                模型与路由
              </button>
              <button role="tab" aria-selected={tab === 'usage'} className={tab === 'usage' ? 'is-on' : ''} onClick={() => setTab('usage')}>
                Token 用量
              </button>
              <button role="tab" aria-selected={tab === 'contexts'} className={tab === 'contexts' ? 'is-on' : ''} onClick={() => setTab('contexts')}>
                教学进度与超纲护栏
              </button>
              <button role="tab" aria-selected={tab === 'about'} className={tab === 'about' ? 'is-on' : ''} onClick={() => setTab('about')}>
                关注与关于
              </button>
            </SegGroup>
            <button className="btn-plain btn-sm" onClick={onClose}>
              关闭
            </button>
          </div>
        </header>

        <div className="harness-modal-body">
          {tab === 'about' ? <SocialPanel notify={notify} /> : tab === 'usage' ? <TokenUsagePanel /> : modelsTab ? (
            loadingModels ? (
              <div className="harness-empty">正在读取本机模型配置…</div>
            ) : (
              <div className="models-layout">
                {/* 1. 顶部优先展示：已添加的模型服务 */}
                <section className="harness-card models-section">
                  <div className="models-sec-head">
                    <div className="models-sec-title">
                      <span className="models-sec-icon">
                        <Icon name="cpu" size={16} />
                      </span>
                      <div>
                        <h4>
                          已添加的模型服务
                          <span className="count-pill">{data?.providers.length ?? 0}</span>
                        </h4>
                        <p className="muted small">密钥加密存于本机数据库；点击卡片操作即可切换主模型、编辑或删除</p>
                      </div>
                    </div>
                    <button type="button" className="btn-plain btn-sm" onClick={() => openAddProvider()}>
                      <Icon name="plus" size={14} strokeWidth={2.2} /> 手动添加模型服务
                    </button>
                  </div>

                  {(starter || !data?.providers.length) && (
                    <div className="prov-empty-card">
                      <div className="prov-empty-art">
                        <Icon name="cpu" size={24} />
                      </div>
                      {starter ? (
                        <>
                          <strong>第一次用 AI 出题？</strong>
                          <p>跟着提示开通 DeepSeek，粘贴一次密钥就能识别板书、出题和组卷。只用白板无需开通。</p>
                          <button type="button" className="btn-primary btn-sm" onClick={() => openAddProvider(starter, 'guided')}>
                            三步开通 AI
                          </button>
                        </>
                      ) : (
                        <strong>{data?.resolved.default ? '正在使用服务端配置的模型' : '尚未添加模型服务'}</strong>
                      )}
                      {quickPresets.length > 0 && (
                        <div className="prov-empty-presets">
                          <span className="muted small">或从常用服务模板快速开始：</span>
                          <div className="preset-pills is-centered">
                            {quickPresets.map((pr) => (
                              <button
                                key={pr.id}
                                type="button"
                                className="preset-pill"
                                title={pr.hint}
                                onClick={() => openAddProvider(pr)}
                              >
                                {pr.allowEmptyKey ? `⚡ ${pr.name}` : pr.name}
                              </button>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                  {!!data?.providers.length && (
                    <div className="prov-grid">
                      {data!.providers.map((p) => {
                        const slots = providerSlots.get(p.id) ?? [];
                        const isPrimary = data?.resolved.default?.source === 'db' && data.resolved.default.providerId === p.id;
                        const isImageBound = data?.resolved.image?.source === 'db' && data.resolved.image.providerId === p.id;
                        const isInUse = slots.length > 0;
                        const firstModel = p.models[0] ?? '';
                        const imageModel = isImageOnlyModel(firstModel);
                        return (
                          <div key={p.id} className={`prov-card ${isInUse ? 'is-in-use' : ''}`}>
                            <div className="prov-card-top">
                              <div className="prov-card-name">
                                <span className={`prov-dot ${isInUse ? 'is-on' : ''}`} />
                                <strong title={p.name}>{p.name}</strong>
                              </div>
                              <div className="prov-card-actions">
                                {imageModel ? (
                                  !isImageBound && firstModel && (
                                    <button
                                      type="button"
                                      className="prov-act-btn is-accent"
                                      title="设为 AI 文生图配图模型"
                                      onClick={() => void updateRouting({ imageSlot: { providerId: p.id, model: firstModel } })}
                                    >
                                      设为生图模型
                                    </button>
                                  )
                                ) : (
                                  !isPrimary && firstModel && (
                                    <button
                                      type="button"
                                      className="prov-act-btn is-accent"
                                      title="设为默认主模型"
                                      onClick={() => void updateRouting({ defaultSlot: { providerId: p.id, model: firstModel } })}
                                    >
                                      设为主模型
                                    </button>
                                  )
                                )}
                                <button type="button" className="prov-act-btn" title="编辑配置" onClick={() => openEditProvider(p)}>
                                  <Icon name="edit" size={13} /> 编辑
                                </button>
                                <button
                                  type="button"
                                  className="prov-act-btn is-danger"
                                  title="删除模型服务"
                                  aria-label={`删除 ${p.name}`}
                                  onClick={async () => {
                                    const ok = await askConfirm({
                                      title: '删除模型服务',
                                      message: `确定删除「${p.name}」吗？绑定到该服务的槽位会自动回退到其他可用模型。`,
                                      confirmLabel: '删除',
                                      danger: true,
                                    });
                                    if (!ok) return;
                                    try {
                                      await removeProvider(p.id);
                                      if (editingProvId === p.id) {
                                        setEditingProvId(null);
                                        setProviderMode(null);
                                        setProbeMsg(null);
                                      }
                                      await loadModels();
                                      onChanged();
                                      notify(`已删除「${p.name}」`);
                                    } catch (e) {
                                      notify(`删除失败：${e instanceof Error ? e.message : String(e)}`, 'error');
                                    }
                                  }}
                                >
                                  <Icon name="trash" size={13} />
                                </button>
                              </div>
                            </div>

                            <div className="prov-card-models">
                              {p.models.map((m) => (
                                <span key={m} className="prov-model-chip" title={m}>
                                  {m}
                                </span>
                              ))}
                            </div>

                            <div className="prov-card-foot">
                              <div className="prov-card-meta" title={`${p.baseUrl} · ${p.allowEmptyKey ? '本地免密' : p.apiKeyMask || '未设密钥'}`}>
                                <span className="prov-endpoint">{shortEndpoint(p.baseUrl)}</span>
                                <span className="dot-sep">·</span>
                                <span className="prov-key">{p.allowEmptyKey ? '本地免密' : p.apiKeyMask || '未设密钥'}</span>
                              </div>
                              <div className="prov-slot-tags">
                                {slots.length > 0 ? (
                                  slots.map((s) => (
                                    <span key={s.key} className={`prov-slot-tag is-${s.key}${s.warn ? ' is-warn' : ''}`}>
                                      {s.short}
                                    </span>
                                  ))
                                ) : (
                                  <span className="prov-slot-tag is-idle">备用</span>
                                )}
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {data?.envFallback.configured && (
                    <div className="env-fallback-bar">
                      <span className="tb-status-dot is-ok" />
                      <span>
                        已检测到环境变量兜底：<code>{data.envFallback.model}</code>（{data.envFallback.apiKeyMask}），未单独配置主模型时自动生效
                      </span>
                    </div>
                  )}
                </section>

                {/* 2. 合并后的统一角色分工与当前生效状态 */}
                <section className="harness-card routing-section">
                  <div className="models-sec-head is-compact">
                    <div className="models-sec-title">
                      <span className="models-sec-icon is-subtle">
                        <Icon name="settings" size={16} />
                      </span>
                      <div>
                        <h4>角色分工与当前生效路由</h4>
                        <p className="muted small">各任务槽位实时展示当前生效模型；对话类槽位未指定时自动沿用「主模型」</p>
                      </div>
                    </div>
                  </div>

                  <div className="slot-table">
                    {SLOT_DEFS.map((def) => {
                      const r = data?.resolved[def.key] ?? null;
                      const visionTextOnly = def.key === 'vision' && Boolean(r) && data?.visionCapability?.supportsVision === false;
                      const statusClass = visionTextOnly ? 'is-warn' : r ? 'is-ok' : def.key === 'image' ? 'is-idle' : 'is-warn';
                      const effectiveText = r
                        ? `${r.providerName} · ${r.model}${r.source === 'env' ? '（.env）' : ''}`
                        : def.unsetText;
                      return (
                        <div key={def.key} className="slot-row">
                          <div className="slot-info">
                            <div className="slot-title-line">
                              <strong>{def.title}</strong>
                              <span className="slot-role-tag">{def.tag}</span>
                            </div>
                            <div className={`slot-effective ${statusClass}`} title={effectiveText}>
                              <span className="slot-status-dot" />
                              <span className="slot-effective-text">
                                {r ? `当前生效：${effectiveText}` : effectiveText}
                              </span>
                            </div>
                            {visionTextOnly && (
                              <div className="slot-warn-hint">
                                当前识图槽位为纯文本模型，暂不支持直接看图（文件夹导入将自动启用本机 OCR 兜底；建议为此槽位绑定多模态模型）
                              </div>
                            )}
                          </div>
                          <div className="slot-control">
                            <Select
                              ariaLabel={def.title}
                              value={slotValue(data?.routing[def.routingKey] ?? null)}
                              options={[{ value: '', label: def.emptyLabel }, ...allSlotOptions]}
                              onChange={(v) => void updateRouting({ [def.routingKey]: parseSlotValue(v) })}
                              size="sm"
                            />
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  <div className="routing-footer">
                    <Switch
                      checked={data?.effectiveSelfCheck ?? true}
                      onChange={(v) => void updateRouting({ selfCheck: v })}
                      label="开启 Verifier 独立盲算与自动修题闭环"
                      hint="生成每道题后不看原答案独立重算比对；发现矛盾自动回炉修正"
                    />
                  </div>
                </section>
              </div>
            )
          ) : (
            <div className="harness-grid">
              <div className="harness-col">
                <div className="harness-card">
                  <div className="sec-head">
                    <h4>当前学科进度护栏</h4>
                    <SegGroup role="radiogroup" aria-label="护栏学科">
                      {SUBJECT_IDS.map((id) => (
                        <button
                          key={id}
                          role="radio"
                          aria-checked={ctxSubject === id}
                          className={ctxSubject === id ? 'is-on' : ''}
                          onClick={() => {
                            setCtxSubject(id);
                            resetContextForm();
                          }}
                        >
                          {SUBJECTS[id].label}
                        </button>
                      ))}
                    </SegGroup>
                  </div>
                  <p className="muted small">
                    启用后，AI 命题、变式与组卷会自动挂载该进度范围，且 Verifier 会在后台自动拦截禁用超纲方法并打回重写。
                  </p>

                  {contexts.length === 0 ? (
                    <div className="harness-empty-inline">当前学科尚未设置教学进度卡，可点击右侧预设一键生成。</div>
                  ) : (
                    <div className="prov-list">
                      {contexts.map((c) => (
                        <div key={c.id} className={`prov-item ${c.isActive ? 'is-active-ctx' : ''}`}>
                          <div>
                            <strong>
                              {c.isActive ? '● ' : ''}
                              {c.name}
                            </strong>
                            <small>
                              {[c.grade, c.textbook].filter(Boolean).join(' · ') || '通用进度'}
                              {c.forbiddenPoints.length ? ` · 禁超纲：${c.forbiddenPoints.join('、')}` : ''}
                            </small>
                          </div>
                          <div className="prov-actions">
                            <button
                              className="btn-plain btn-sm"
                              onClick={() =>
                                void teachingContextStore.activate(ctxSubject, c.isActive ? null : c.id).then(() => loadContexts(ctxSubject))
                              }
                            >
                              {c.isActive ? '停用' : '启用'}
                            </button>
                            <button className="btn-plain btn-sm" onClick={() => fillContextForm(c)}>
                              编辑
                            </button>
                            <button
                              type="button"
                              className="link-btn danger"
                              onClick={async () => {
                                const ok = await askConfirm({
                                  title: '删除教学进度护栏',
                                  message: `确定删除进度护栏「${c.name}」吗？`,
                                  confirmLabel: '删除',
                                  danger: true,
                                });
                                if (!ok) return;
                                try {
                                  await deleteTeachingContext(c.id);
                                  if (editingCtxId === c.id) resetContextForm();
                                  await loadContexts(ctxSubject);
                                  notify(`已删除护栏「${c.name}」`);
                                } catch (e) {
                                  notify(`删除失败：${e instanceof Error ? e.message : String(e)}`, 'error');
                                }
                              }}
                            >
                              删除
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              <div className="harness-col">
                <div className="harness-card">
                  <div className="sec-head">
                    <h4>{editingCtxId ? '编辑教学进度卡' : `新建${SUBJECTS[ctxSubject].label}教学进度卡`}</h4>
                    {editingCtxId && (
                      <button className="link-btn" onClick={resetContextForm}>
                        新建空白
                      </button>
                    )}
                  </div>
                  <div className="preset-pills">
                    {CONTEXT_TEMPLATES[ctxSubject].map((tpl) => (
                      <button
                        key={tpl.name}
                        type="button"
                        className="preset-pill"
                        onClick={() => {
                          setEditingCtxId(null);
                          setCtxName(tpl.name);
                          setCtxGrade(tpl.grade);
                          setCtxTextbook(tpl.textbook);
                          setCtxScope(tpl.allowedScope);
                          setCtxForbidden(tpl.forbiddenPoints.join('、'));
                          setCtxStyle(tpl.styleRules);
                        }}
                      >
                        ＋ {tpl.name}
                      </button>
                    ))}
                  </div>

                  <div className="harness-form-stack">
                    <div className="harness-row-2">
                      <label className="harness-field">
                        <span>进度卡名称</span>
                        <input className="ui-input" value={ctxName} onChange={(e) => setCtxName(e.target.value)} placeholder="如：八下 · 勾股定理阶段" />
                      </label>
                      <label className="harness-field">
                        <span>年级</span>
                        <input className="ui-input" value={ctxGrade} onChange={(e) => setCtxGrade(e.target.value)} placeholder="如：八年级" />
                      </label>
                    </div>
                    <label className="harness-field">
                      <span>教材与章节定位</span>
                      <input className="ui-input" value={ctxTextbook} onChange={(e) => setCtxTextbook(e.target.value)} placeholder="如：人教版八年级下册 第十七章" />
                    </label>
                    <label className="harness-field">
                      <span>已学范围（允许调用的前置知识）</span>
                      <textarea className="ui-input" rows={2} value={ctxScope} onChange={(e) => setCtxScope(e.target.value)} placeholder="如：全等三角形、二次根式、勾股定理" />
                    </label>
                    <label className="harness-field">
                      <span>严禁超纲知识点/解法（顿号或逗号分隔，Verifier 自动拦截）</span>
                      <input
                        className="ui-input"
                        value={ctxForbidden}
                        onChange={(e) => setCtxForbidden(e.target.value)}
                        placeholder="如：锐角三角函数、相似三角形、二次函数"
                      />
                    </label>
                    <label className="harness-field">
                      <span>本班学情与步骤给分规范</span>
                      <textarea className="ui-input" rows={2} value={ctxStyle} onChange={(e) => setCtxStyle(e.target.value)} placeholder="如：解答题按中考采分点分步给分；应用题避免复杂繁分数计算" />
                    </label>
                    <Switch
                      checked={ctxAutoFig}
                      onChange={setCtxAutoFig}
                      label="出题时自动串联确定性几何/函数配图"
                      hint="题目含图形条件时自动生成 FigureSpec 并经几何一致性求解校验后直接附图"
                    />
                    <div className="harness-field">
                      <span>Verifier 发现错题/超纲时的最大自动重修轮数（0–2）</span>
                      <Select
                        ariaLabel="最大自动重修轮数"
                        value={String(ctxRepairs)}
                        options={[
                          { value: '0', label: '0 轮（仅附带警告提示）' },
                          { value: '1', label: '1 轮（标准闭环修正）' },
                          { value: '2', label: '2 轮（严格闭环修正，推荐）' },
                        ]}
                        onChange={(v) => setCtxRepairs(Number(v))}
                      />
                    </div>
                    <div className="harness-actions">
                      <button type="button" className="btn-plain btn-sm" disabled={savingCtx} onClick={() => void handleSaveContext(false)}>
                        仅保存
                      </button>
                      <button type="button" className="btn-primary btn-sm" disabled={savingCtx} onClick={() => void handleSaveContext(true)}>
                        保存并立即启用
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* 新增 / 编辑模型服务弹窗 */}
      {providerMode && (
        <div
          className="prov-modal-backdrop"
          onPointerDown={(e) => {
            if (e.target === e.currentTarget) closeProvModal();
          }}
        >
          <div className="prov-modal" role="dialog" aria-modal="true" aria-label={providerTitle}>
            <header className="prov-modal-head">
              <div>
                <h4>{providerTitle}</h4>
                <p className="muted small">{guided ? 'DeepSeek Flash · 支持识图和出题，已有 DeepSeek 密钥可直接到第 3 步。' : '凭据将加密存储在本地，支持任何 OpenAI 兼容接口及本机 Ollama'}</p>
              </div>
              <button type="button" className="tb-btn tb-btn-sm" aria-label="关闭弹窗" onClick={closeProvModal}>
                <Icon name="close" size={16} />
              </button>
            </header>

            {guided ? (
              <FirstAiSetup
                value={apiKey}
                busy={savingProv}
                error={probeMsg?.text}
                onChange={(key) => {
                  setApiKey(key);
                  setProbeMsg(null);
                }}
              />
            ) : (
            <div className="prov-modal-body">
              {!editingProvId && (data?.presets.length ?? 0) > 0 && (
                <div className="prov-presets-block">
                  <div className="harness-field">
                    <span>服务商预设</span>
                    <Select
                      ariaLabel="服务商预设"
                      value={activePresetId ?? ''}
                      options={presetOptions}
                      searchable
                      searchPlaceholder="搜索服务商名称或标识，如 Kimi、Google、OpenRouter…"
                      disabled={scanning || testing || savingProv}
                      onChange={(id) => {
                        if (id !== (activePresetId ?? '')) applyPreset(data?.presets.find((pr) => pr.id === id));
                      }}
                    />
                  </div>
                  {activePreset?.hint && <p className="prov-preset-hint">{activePreset.hint}</p>}
                </div>
              )}

              <div className="harness-form-stack is-modal">
                <label className="harness-field">
                  <span>显示名称</span>
                  <input
                    className="ui-input"
                    value={provName}
                    onChange={(e) => setProvName(e.target.value)}
                    placeholder="如：通义千问 / DeepSeek / 本机 Ollama"
                    autoFocus
                  />
                </label>
                <label className="harness-field">
                  <span>接口根地址（Base URL）</span>
                  <input
                    className="ui-input is-mono"
                    spellCheck={false}
                    value={baseUrl}
                    onChange={(e) => setBaseUrl(e.target.value)}
                    placeholder="https://.../v1 或 http://127.0.0.1:11434/v1"
                  />
                </label>
                <label className="harness-field">
                  <span>API Key（加密存储于本机，不回传前端）</span>
                  <input
                    className="ui-input"
                    type="password"
                    autoComplete="off"
                    value={apiKey}
                    onChange={(e) => setApiKey(e.target.value)}
                    placeholder={editingProvId ? '留空表示保持原密钥不变' : allowEmptyKey ? '本机免密服务可留空' : 'sk-...'}
                  />
                </label>
                <Switch
                  checked={allowEmptyKey}
                  onChange={setAllowEmptyKey}
                  label="本地免密服务（如 Ollama / LM Studio / vLLM）"
                />
                <div className="harness-field">
                  <div className="sec-head" style={{ marginBottom: 2 }}>
                    <span>选择模型{modelOptions.length > 0 ? `（共 ${modelOptions.length} 个可选）` : ''}</span>
                    <button type="button" className="link-btn" disabled={scanning || !baseUrl.trim()} onClick={() => void handleScan()}>
                      {scanning ? '正在扫描…' : '↻ 扫描服务端模型列表'}
                    </button>
                  </div>
                  <Select
                    ariaLabel="选择模型"
                    value={selectedModel}
                    options={modelOptions}
                    onChange={(v) => {
                      setSelectedModel(v);
                      if (v && !modelChoices.includes(v)) {
                        setModelChoices((prev) => [v, ...prev]);
                      }
                    }}
                    searchable
                    allowCustom
                    searchPlaceholder="搜索模型名，或直接输入自定义模型…"
                    customLabel={(v) => `使用自定义模型「${v}」`}
                    placeholder="点击选择模型，或先扫描服务端"
                  />
                </div>

                {probeMsg && (
                  <div className={`harness-probe ${probeMsg.ok ? 'is-ok' : 'is-err'}`}>
                    {probeMsg.text}
                  </div>
                )}
              </div>
            </div>
            )}

            <footer className="prov-modal-foot">
              {!guided && <button type="button" className="btn-plain btn-sm" disabled={testing || savingProv} onClick={() => void handleTest()}>
                {testing ? '正在探测…' : '测试连通性'}
              </button>}
              <span className="spacer" />
              <button type="button" className="btn-ghost btn-sm" disabled={savingProv} onClick={closeProvModal}>
                取消
              </button>
              <button type="button" className="btn-primary btn-sm" disabled={savingProv || testing || scanning || (guided && !apiKey.trim())} onClick={() => void handleSaveProvider()}>
                {guided ? (savingProv ? '正在测试并保存…' : '测试并启用 AI') : savingProv ? '保存中…' : editingProvId ? '保存修改' : '保存并启用'}
              </button>
            </footer>
          </div>
        </div>
      )}
    </div>
  );
}
