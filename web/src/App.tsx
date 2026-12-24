import { Studio } from './creation/Studio';
import { openStudio } from './creation/api';
import { BackupDialog } from './ui/BackupDialog';
import { SUBJECTS, type SubjectId } from './subjects/subjects';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CanvasView } from './board/CanvasView';
import type { Interaction } from './board/interaction';
import { store } from './board/store';
import { useStore } from './board/useStore';
import type { TextEl, Tool, Vec } from './board/types';
import { screenToWorld, zoomAt } from './board/camera';
import { elementsBBox, isEmptyBBox, textElWithSize } from './board/geometry';
import { uid } from './lib/id';
import { useLocal, useOnline } from './lib/useLocal';
import { createBoard, flushAutosave, switchToBoard, useAutosave } from './persistence/autosave';
import { db, onStorageNotice, probe, useSyncStatus } from './persistence/storage';
import type { BoardSession } from './board/store';
import { Tutorial, TourPrompt } from './tutorial/Tutorial';
import { exampleSelected, writingIds, makeTutorialBoard, tutorialQuestions, tutorialRecognition, TUTORIAL_BANNER } from './tutorial/script';
import { emptyPractice, type Lesson } from './tutorial/TourPractice';
import type { TutorialScript } from './ai/genSession';
import { Icon } from './ui/icons';
import { Toolbar, TOOL_KEYS } from './ui/Toolbar';
import { BoardSwitcher } from './ui/BoardSwitcher';
import { TextEditor } from './ui/TextEditor';
import { Menu } from './ui/Menu';
import { SettingsPopover } from './ui/SettingsPopover';
import { ModelStatus } from './ai/ModelStatus';
import { SaveStatus } from './ui/SaveStatus';
import { Toasts, useToasts } from './ui/Toast';
import { aiAvailability, chooseAiSetup, type HealthState } from './ai/AiStatus';
import { checkLatestVersion, getHealth, ApiFailure, setAccessCode, type LatestVersionInfo } from './ai/api';
import { CardLayer } from './cards/CardLayer';
import { CardMenu, BranchPop } from './cards/CardPopovers';
import { QuickBar, SessionBar } from './ai/QuickBar';
import { ConfirmChips } from './ai/ConfirmChips';
import { closeSession, configureSession, sessionBusy, sessionFor, useGenSession } from './ai/genSession';
import { Drawer } from './inspector/Drawer';
import { BankDrawer } from './bank/BankDrawer';
import { BankImportPill } from './bank/BankImportPill';
import { bankImportProgressPct, bankImportStore, useBankImport } from './bank/importStore';
import { KnowledgeDrawer } from './knowledge/KnowledgeDrawer';
import { KnowledgeGraphModal } from './knowledge/KnowledgeGraphModal';
import { FigureStudio } from './figures/ai/FigureStudio';
import { ComposeDialog } from './ai/ComposeDialog';
import { MultiSelBar } from './cards/MultiSelBar';
import { RevealOverlay } from './fx/RevealOverlay';
import { Workspace } from './exam/Workspace';
import { ui, useUi } from './ui/uiStore';
import { PRESENT_TOOLS, examEntryVisible, selectionBarVisible, viewEnv } from './ui/display';
import { basketBadge } from './exam/basket';
import { ContextMenuHost } from './ui/ContextMenu';
import { openCanvasMenu, setBoardMenuDeps } from './ui/boardMenus';
import { arrangeSelection, clipToken, copySelection, duplicateSelection, hasClip, pasteClip, selectAll } from './board/boardActions';
import { CLIP_MARK, isOurClip } from './board/arrange';
import { exportPng } from './export/png';
import { hiddenCardIds } from './cards/collapse';
import { exportPdf, prepareCardFigures, type PdfKind } from './export/pdf';
import { askChoice, askConfirm, ChoiceHost } from './ui/ChoiceDialog';
import { ModelErrorHost } from './ui/ModelErrorDialog';
import { UpdateNotice } from './ui/UpdateNotice';
import { FIGURE_ISSUE_TEXT } from './figures/model';
import type { MenuAction } from './ui/Menu';
import { flushPaper, initPapers, usePaperState } from './exam/paperStore';
import { insertImageFiles } from './images/insert';
import { ACCEPT_ATTR } from './images/imageFormat';
import { hasFiles, imageFilesFrom } from './images/importImage';
import { SettingsDialog } from './harness/SettingsDialog';
import { CommandBar } from './harness/CommandBar';
import { BackgroundRunPill } from './harness/BackgroundRunPill';
import { harnessRunStore, useHarnessRun } from './harness/runStore';
import { teachingContextStore, useTeachingContexts } from './harness/contextStore';
import { dataUrlToPngFile, getDesktopBridge, isProjectorMode, useDualScreenSync, type DesktopUpdateState } from './harness/desktopBridge';

const TEXT_SIZE = 28;

const TUTORIAL_SCRIPT: TutorialScript = { banner: TUTORIAL_BANNER, recognize: tutorialRecognition, questions: tutorialQuestions };

export function App() {
  const [tool, setTool] = useState<Tool>('hand');
  const [color, setColor] = useLocal('color', '#1d1d1f');
  const [size, setSize] = useLocal('size', 4);
  const [penOnly, setPenOnly] = useLocal('penOnly', false);
  const [showLinks, setShowLinks] = useLocal('showLinks', true);
  const u = useUi();
  const projector = useMemo(() => isProjectorMode(), []);
  const present = projector || u.present;
  const setPresent = (v: boolean | ((x: boolean) => boolean)) => {
    if (projector) return;
    ui.setPresent(typeof v === 'function' ? v(ui.get().present) : v);
  };
  useDualScreenSync(projector);
  const env = viewEnv(u.present);
  const boardSubject = useStore((s) => s.board.subject);
  const { items: subjectContexts, active: activeContext } = useTeachingContexts(boardSubject);
  const harnessRun = useHarnessRun();
  const bankImport = useBankImport();
  const session = useGenSession();
  const paperState = usePaperState();
  const [backupOpen, setBackupOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [desktopUpdate, setDesktopUpdate] = useState<DesktopUpdateState | null>(null);
  const [webUpdate, setWebUpdate] = useState<LatestVersionInfo | null>(null);
  const [textEdit, setTextEdit] = useState<{ world: Vec; existing?: TextEl } | null>(null);
  const interactionRef = useRef<Interaction | null>(null);
  const online = useOnline();
  const { toasts, notify } = useToasts();
  const { state: saveState, retry: retryLoad } = useAutosave(
    (title) => notify(`临时画布上的内容已另存为「${title}」（菜单 › 板书列表）`),
    (msg, kind) => notify(msg, kind),
  );
  // 服务器存储的同步提示：冲突时两份都保留、某项改动被服务器拒绝、离线改动补发完成
  useEffect(
    () =>
      onStorageNotice((n) => {
        if (n.kind === 'conflict')
          notify(`这${n.what === 'board' ? '块板书' : '份试卷'}在别的窗口或设备上也被修改过：两份都已保留，对方的版本另存为「${n.copyTitle}」`);
        else if (n.kind === 'dropped') notify(n.message, 'error');
        else if (n.kind === 'synced') notify(`已连接服务器：离线期间的 ${n.count} 项改动已同步`);
      }),
    [notify],
  );
  const sync = useSyncStatus();
  const [codeInput, setCodeInput] = useState('');
  const [setupSkipped, setSetupSkipped] = useState(false);
  const [health, setHealth] = useState<HealthState>({ status: 'checking' });

  const refreshHealth = useCallback(() => {
    setHealth({ status: 'checking' });
    getHealth()
      .then((info) => setHealth({ status: 'ok', info }))
      .catch((e) => setHealth({ status: 'error', failure: e instanceof ApiFailure ? e : new ApiFailure('NETWORK', String(e)) }));
  }, []);
  useEffect(() => {
    if (navigator.onLine && !store.board.tutorial) {
      void teachingContextStore.refresh(boardSubject);
    }
  }, [boardSubject]);

  useEffect(() => {
    if (projector) return;
    const bridge = getDesktopBridge();
    if (!bridge?.onUpdateStatus) return;
    void bridge.getUpdateState?.().then(setDesktopUpdate).catch(() => undefined);
    return bridge.onUpdateStatus((next) => setDesktopUpdate(next));
  }, [projector]);

  // 进入软件时静默检查最新版本（正式桌面端走原生 Updater；浏览器/开发态通过 /api/version/latest 检查）
  const desktopUpdateReadyState = desktopUpdate === null ? null : desktopUpdate.supported;
  useEffect(() => {
    if (projector || !online || store.board.tutorial) return;
    const bridge = getDesktopBridge();
    if (bridge && desktopUpdateReadyState === null) return;
    if (bridge && desktopUpdateReadyState === true) return;
    let cancelled = false;
    void checkLatestVersion().then((info) => {
      if (!cancelled && info?.ok) setWebUpdate(info);
    });
    return () => {
      cancelled = true;
    };
  }, [projector, online, desktopUpdateReadyState]);

  // 退出软件二次确认：桌面端监听主窗口关闭与退出指令；浏览器端使用 beforeunload 提醒
  useEffect(() => {
    if (projector) return;
    const bridge = getDesktopBridge();
    if (bridge?.onConfirmExit) {
      let confirming = false;
      return bridge.onConfirmExit(() => {
        if (confirming) return;
        confirming = true;
        const hasActiveTask =
          harnessRunStore.get().running ||
          bankImportStore.get().job?.status === 'running' ||
          sessionBusy();
        void askConfirm({
          title: '确定要退出 WeduBoard 吗？',
          message: hasActiveTask
            ? '当前有正在进行的 AI 任务或未保存的出题草稿，退出将中断任务。确定要退出吗？'
            : '当前板书与试卷会自动保存在本机，确定要退出软件吗？',
          confirmLabel: '确认退出',
          danger: true,
        })
          .then(async (ok) => {
            if (ok) {
              await flushAutosave().catch(() => undefined);
              await flushPaper().catch(() => undefined);
            }
            await bridge.respondExitConfirm?.(ok).catch(() => undefined);
          })
          .finally(() => {
            confirming = false;
          });
      });
    }
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [projector]);

  useEffect(() => {
    if (projector) return;
    const bridge = getDesktopBridge();
    if (!bridge?.onQuickGrabImage) return;
    return bridge.onQuickGrabImage(({ dataUrl, source }) => {
      void dataUrlToPngFile(dataUrl, `grab-${Date.now()}.png`).then((f) => {
        void runInsertRef.current([f]);
        notify(source === 'clipboard' ? '已将剪贴板题目截图置入白板，套索圈选即可出变式' : '已将屏幕快照置入白板，套索圈选局部即可出题');
      });
    });
  }, [projector, notify]);

  useEffect(() => {
    const onCmdKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (present || store.board.tutorial) return;
        ui.setCommandOpen(!ui.get().commandOpen);
      }
    };
    window.addEventListener('keydown', onCmdKey);
    return () => window.removeEventListener('keydown', onCmdKey);
  }, [present]);

  useEffect(() => {
    refreshHealth();
    const t = setInterval(() => {
      // 演示教程期间不发任何网络请求（含健康检查）
      if (navigator.onLine && !store.board.tutorial) refreshHealth();
    }, 60_000);
    return () => clearInterval(t);
  }, [refreshHealth]);
  useEffect(() => {
    if (online && !store.board.tutorial) refreshHealth();
  }, [online, refreshHealth]);
  const aiReady = aiAvailability(health, online);
  // 出题会话（白板上的浮条 / 草稿 / 检查器共用）需要的外部依赖
  const healthRef = useRef(health);
  healthRef.current = health;
  const onlineRef = useRef(online);
  onlineRef.current = online;
  useEffect(() => {
    configureSession({ notify, gate: () => aiAvailability(healthRef.current, onlineRef.current), refreshHealth });
  }, [notify, refreshHealth]);
  useEffect(() => {
    bankImportStore.configure(notify);
  }, [notify]);
  useEffect(() => {
    if (online && !store.board.tutorial && !projector) {
      void bankImportStore.refresh();
    }
  }, [online, projector]);

  const [exporting, setExporting] = useState(false);
  const runExport = async (label: string, fn: () => Promise<void>) => {
    if (exporting) return;
    setExporting(true);
    setMenuOpen(false);
    notify(`正在${label}…`);
    try {
      await fn();
      notify(`${label}完成`);
    } catch (e) {
      notify(`${label}失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    } finally {
      setExporting(false);
    }
  };
  /** 题目 PDF：导出前列出缺图的题，老师选择仍导出（标注缺图）或排除；不会静默缺图 */
  const runCardPdf = async (kind: PdfKind) => {
    const label = kind === 'teacher' ? '导出教师版 PDF' : '导出学生版 PDF';
    setMenuOpen(false);
    let cards = store.board.cards;
    // 有题卡被收起时问一次：收起只是白板上的显示状态，题目 PDF 默认仍包含全部题
    const hidden = hiddenCardIds();
    if (hidden.size) {
      const v = await askChoice({
        title: `有 ${hidden.size} 道题在白板上已收起`,
        message: '收起只影响白板显示。导出题目 PDF 时：',
        options: [
          { value: 'all', label: `包含全部 ${cards.length} 题`, kind: 'primary' },
          { value: 'visible', label: `只导出白板上可见的 ${cards.length - hidden.size} 题` },
        ],
      });
      if (!v) return;
      if (v === 'visible') cards = cards.filter((c) => !hidden.has(c.id));
    }
    let figs: Awaited<ReturnType<typeof prepareCardFigures>>;
    try {
      figs = await prepareCardFigures(cards, kind);
    } catch (e) {
      notify(`${label}失败：${e instanceof Error ? e.message : String(e)}`, 'error');
      return;
    }
    if (figs.issues.length) {
      const v = await askChoice({
        title: `有 ${figs.issues.length} 题缺图`,
        message: '这些题需要配图但没有可用的题图。可以先取消、在题卡「编辑」里挂图；或选择：',
        list: figs.issues.map((i) => `题卡 ${i.index + 1}：${FIGURE_ISSUE_TEXT[i.reason]}`),
        options: [
          { value: 'mark', label: '仍导出，逐题标注缺图', kind: 'primary' },
          { value: 'exclude', label: '排除这些题后导出' },
        ],
      });
      if (!v) return;
      if (v === 'exclude') {
        const drop = new Set(figs.issues.map((i) => cards[i.index].id));
        cards = cards.filter((c) => !drop.has(c.id));
        if (!cards.length) {
          notify('排除缺图的题后没有可导出的题目', 'error');
          return;
        }
      }
    }
    const urls = figs.urls;
    void runExport(label, () => exportPdf(kind, cards, urls));
  };
  const cardsCount = store.board.cards.length;
  const unreviewed = store.board.cards.filter((c) => !c.reviewed).length;
  const exportActions: MenuAction[] = [
    { label: '整板导出 PNG', hint: '含笔迹与题卡（题卡不含答案；与白板一致，不含已收起的题卡）', onClick: () => runExport('导出 PNG', () => exportPng({ includeCards: true })), disabled: exporting },
    {
      label: '题目 PDF · 学生版',
      hint: cardsCount ? `${cardsCount} 题，无答案与解析` : '白板上还没有题卡',
      onClick: () => void runCardPdf('student'),
      disabled: exporting || !cardsCount,
    },
    {
      label: '题目 PDF · 教师版',
      hint: cardsCount ? `含答案与解析${unreviewed ? `；${unreviewed} 题待审核，将标注` : ''}` : '白板上还没有题卡',
      onClick: async () => {
        if (
          unreviewed &&
          !(await askConfirm({
            title: '导出教师版 PDF',
            message: `有 ${unreviewed} 题尚未核对答案，仍要导出教师版吗？（会标注「待审核」）`,
            confirmLabel: '仍要导出',
          }))
        ) {
          return;
        }
        void runCardPdf('teacher');
      },
      disabled: exporting || !cardsCount,
    },
  ];

  // ---------- 演示教程（临时白板，与真实板书和真实 AI 隔离） ----------
  const [tourActive, setTourActive] = useState(false);
  const [practice, setPractice] = useState(emptyPractice);
  const openLesson = (panel: Lesson) => {
    if (!store.board.cards.some((card) => card.tutorial)) {
      notify('先圈选例题，识别出题后点「全部保留」');
      return;
    }
    setPractice((prev) => ({ ...prev, panel: prev.panel === panel ? null : panel }));
  };
  const [tourBusy, setTourBusy] = useState(false);
  const [tourPrompted, setTourPrompted] = useLocal('tourPrompted', false);
  const tourOrig = useRef<{ session: BoardSession; tool: Tool } | null>(null);

  const resetTransientUi = () => {
    closeSession();
    ui.closeDrawer();
    ui.setExamOpen(false);
    ui.setBankOpen(false);
    ui.setKnowledgeOpen(false);
    ui.setCardMenu(null);
    ui.setBranchPop(null);
    setPresent(false);
    setMenuOpen(false);
    setTextEdit(null);
    store.setHighlights([]);
  };

  const restartTour = () => {
    resetTransientUi();
    setPractice(emptyPractice);
    ui.setCardSel([]);
    store.load(makeTutorialBoard());
    setTool('pen');
    setTourKey((k) => k + 1);
  };
  const [tourKey, setTourKey] = useState(0);

  const startTour = async () => {
    setTourPrompted(true);
    if (tourActive) {
      restartTour();
      return;
    }
    if (saveState.kind === 'loading' || tourBusy) return;
    setTourBusy(true);
    try {
      // 先把原板书未保存的改动写入 IndexedDB，再在内存中保留整个会话（含撤销/重做历史）
      await flushAutosave();
      await flushPaper().catch(() => undefined);
      tourOrig.current = { session: store.exportSession(), tool };
      restartTour();
      setTourActive(true);
    } catch (e) {
      notify(`无法开始教程：${e instanceof Error ? e.message : String(e)}`, 'error');
    } finally {
      setTourBusy(false);
    }
  };

  const endTour = async (keep: boolean) => {
    const orig = tourOrig.current;
    if (keep && store.board.tutorial) {
      try {
        const { tutorial: _t, ...rest } = store.board;
        void _t;
        // 防御：演示板上即使出现插图也不写入真实库（教程中本就禁止插图）
        await db.putBoard({ ...rest, elements: rest.elements.filter((el) => el.kind !== 'image'), id: uid('b_'), title: '演示教程示例（可删除）', updatedAt: Date.now() });
        notify('演示板已存入板书列表（菜单 › 板书列表），可随时删除');
      } catch (e) {
        notify(`保存演示板失败：${e instanceof Error ? e.message : String(e)}`, 'error');
      }
    }
    resetTransientUi();
    setPractice(emptyPractice);
    ui.setCardSel([]);
    try {
      if (orig) {
        store.importSession(orig.session);
        setTool(orig.tool);
      } else {
        const last = await db.getMeta<string>('lastBoardId');
        if (last) await switchToBoard(last);
        else await createBoard();
      }
    } catch (e) {
      notify(`恢复原板书失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    }
    tourOrig.current = null;
    setTourActive(false);
    if (!keep) notify('已返回你的白板');
  };

  const toggleExam = () => {
    if (tourActive || store.board.tutorial) return openLesson('exam');
    setMenuOpen(false);
    ui.setExamOpen(!ui.get().examOpen);
  };

  const openEdit = (id: string) => ui.open({ kind: 'card', id });
  const openTree = (id: string | null) => {
    setMenuOpen(false);
    ui.open({ kind: 'tree', focus: id });
  };

  // ---------- 插入图片（文件选择 / 拖放 / 粘贴；只在本机处理与保存） ----------
  const imageInputRef = useRef<HTMLInputElement>(null);
  const [imageBusy, setImageBusy] = useState(false);
  const [dropHint, setDropHint] = useState(false);
  const imageBlockReason = (): string | null => {
    if (present) return '投屏模式下不能插入图片';
    if (tourActive || store.board.tutorial) return '演示教程的临时白板不支持插入图片（不会把图片存进你的板书库）。退出教程后再插入。';
    if (saveState.kind === 'loading') return '正在读取本机板书，请稍候再插入图片';
    return null;
  };
  const runInsertImages = async (files: File[], at?: Vec) => {
    if (!files.length) return;
    const block = imageBlockReason();
    if (block) {
      notify(block, 'error');
      return;
    }
    if (imageBusy) {
      notify('上一批图片仍在处理中…');
      return;
    }
    setImageBusy(true);
    if (files.length > 1 || files[0].size > 2_000_000) notify('正在处理图片…');
    try {
      const r = await insertImageFiles(files, at);
      for (const e of r.errors) notify(e, 'error');
      if (r.inserted) {
        setTool('select');
        notify(
          `已插入 ${r.inserted} 张图片（拖动角点可等比缩放，Delete 删除）` +
            (r.memoryOnly ? '。注意：当前是临时画布，图片暂未保存，数据库恢复后会随临时内容一起另存' : ''),
        );
      }
    } finally {
      setImageBusy(false);
    }
  };
  const runInsertRef = useRef(runInsertImages);
  runInsertRef.current = runInsertImages;
  const openImagePicker = () => {
    const block = imageBlockReason();
    if (block) notify(block, 'error');
    else imageInputRef.current?.click();
  };

  useEffect(() => {
    const isFieldTarget = (t: EventTarget | null) => t instanceof HTMLElement && !!t.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]');
    const isOverlayTarget = (t: EventTarget | null) =>
      t instanceof HTMLElement &&
      !!t.closest('.choice-backdrop, .prov-modal-backdrop, .drawer, .workspace, .menu, .settings-pop, .bank-dropzone');
    const hasBlockingOverlay = () => !!document.querySelector('.choice-backdrop, .prov-modal-backdrop, .workspace');
    // 粘贴：只接管「剪贴板里有图片文件、且焦点不在输入框、且没有模态弹窗/工作台遮挡」的情况；文字粘贴完全不处理
    const onPaste = (e: ClipboardEvent) => {
      if (e.defaultPrevented || isFieldTarget(e.target) || isFieldTarget(document.activeElement) || hasBlockingOverlay()) return;
      // 刚从白板复制的笔迹/图形：粘贴到原位置旁边（系统剪贴板里是我们写入的标记）
      if (hasClip() && isOurClip(e.clipboardData?.getData('text/plain'), clipToken())) {
        e.preventDefault();
        pasteClip(null);
        return;
      }
      const files = imageFilesFrom(e.clipboardData).filter((f) => f.type.startsWith('image/'));
      if (!files.length) return;
      e.preventDefault();
      void runInsertRef.current(files);
    };
    // 拖放：只响应从系统拖入的文件（画布/题卡上的指针拖动不会产生 drag 事件）。
    // 文件落在页面任何位置都阻止浏览器默认的「打开该文件」，以免整页跳走、丢失未保存内容；
    // 但当模态弹窗（如「录入题库」）、抽屉或组卷工作台在前方时，绝不穿透落入背后的画板。
    let depth = 0;
    const onDragEnter = (e: DragEvent) => {
      if (!hasFiles(e.dataTransfer)) return;
      if (hasBlockingOverlay() || isOverlayTarget(e.target)) {
        depth = 0;
        setDropHint(false);
        return;
      }
      depth++;
      setDropHint(true);
    };
    const onDragOver = (e: DragEvent) => {
      if (!hasFiles(e.dataTransfer)) return;
      e.preventDefault();
      const blocked = isFieldTarget(e.target) || hasBlockingOverlay() || isOverlayTarget(e.target);
      if (blocked) setDropHint(false);
      if (e.dataTransfer && !(e.target instanceof HTMLElement && e.target.closest('.bank-dropzone'))) {
        e.dataTransfer.dropEffect = blocked ? 'none' : 'copy';
      }
    };
    const onDragLeave = (e: DragEvent) => {
      if (!hasFiles(e.dataTransfer)) return;
      depth = Math.max(0, depth - 1);
      if (!depth) setDropHint(false);
    };
    const onDrop = (e: DragEvent) => {
      if (!hasFiles(e.dataTransfer)) return;
      e.preventDefault();
      depth = 0;
      setDropHint(false);
      if (isFieldTarget(e.target) || hasBlockingOverlay() || isOverlayTarget(e.target)) return;
      const files = imageFilesFrom(e.dataTransfer);
      const canvas = document.querySelector('.board-canvas');
      const r = canvas?.getBoundingClientRect();
      const at = r ? screenToWorld(store.board.viewport, { x: e.clientX - r.left, y: e.clientY - r.top }) : undefined;
      void runInsertRef.current(files, at);
    };
    window.addEventListener('paste', onPaste);
    // 复制 / 剪切：选区里有白板元素、焦点不在输入框时接管，系统剪贴板只写一个标记
    const onCopy = (e: ClipboardEvent, cut: boolean) => {
      if (isFieldTarget(e.target) || isFieldTarget(document.activeElement) || !store.selection.size) return;
      if (window.getSelection()?.toString()) return;
      const n = copySelection(false);
      if (!n) return;
      e.clipboardData?.setData('text/plain', CLIP_MARK + clipToken());
      e.preventDefault();
      if (cut) store.commitRemove(store.selection);
    };
    const onCopyEv = (e: ClipboardEvent) => onCopy(e, false);
    const onCutEv = (e: ClipboardEvent) => onCopy(e, true);
    window.addEventListener('copy', onCopyEv);
    window.addEventListener('cut', onCutEv);
    window.addEventListener('dragenter', onDragEnter);
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('dragleave', onDragLeave);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('paste', onPaste);
      window.removeEventListener('copy', onCopyEv);
      window.removeEventListener('cut', onCutEv);
      window.removeEventListener('dragenter', onDragEnter);
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('dragleave', onDragLeave);
      window.removeEventListener('drop', onDrop);
    };
  }, []);

  useStore((s) => s.version); // 任一变化重绘 UI（撤销按钮、缩放比例、选区条）
  const viewport = store.board.viewport;
  const selection = store.selection;
  const onTutorialBoard = tourActive && !!store.board.tutorial;
  const showTourPrompt =
    !tourPrompted && !tourActive && !present && (saveState.kind === 'fresh' || saveState.kind === 'restored') && store.board.elements.length === 0 && store.board.cards.length === 0;

  // 首次提示：老师已经开始书写则视为不需要，不再打扰
  useEffect(() => {
    if (!tourPrompted && !tourActive && saveState.kind !== 'loading' && store.board.elements.length > 0) setTourPrompted(true);
  });

  const options = useMemo(
    () => ({ tool, color, size, penOnly: !onTutorialBoard && penOnly, readOnly: saveState.kind === 'loading' }),
    [tool, color, size, penOnly, saveState.kind, onTutorialBoard],
  );

  const onPenDetected = useCallback(() => {
    if (!penOnly && !store.board.tutorial) {
      setPenOnly(true);
      notify('检测到触控笔：手指将只用于平移和缩放（可在菜单 › 设置中关闭）');
    }
  }, [penOnly, setPenOnly, notify]);

  const onTextRequest = useCallback((world: Vec, existing?: TextEl) => setTextEdit({ world, existing }), []);

  const commitText = (text: string) => {
    const edit = textEdit;
    setTextEdit(null);
    if (!edit) return;
    const trimmed = text.replace(/\s+$/, '');
    if (edit.existing) {
      if (!trimmed) store.commitRemove([edit.existing.id]);
      else if (trimmed !== edit.existing.text) store.commitUpdate([textElWithSize({ ...edit.existing, text: trimmed })]);
      return;
    }
    if (!trimmed) return;
    store.commitAdd([
      textElWithSize({ id: uid('t_'), kind: 'text', x: edit.world.x, y: edit.world.y, text: trimmed, color, fontSize: TEXT_SIZE, createdAt: Date.now() }),
    ]);
  };

  const zoomBy = (dir: 1 | -1 | 0) => {
    const vp = store.board.viewport;
    const anchor = { x: window.innerWidth / 2, y: window.innerHeight / 2 };
    store.setViewport(zoomAt(vp, anchor, dir === 0 ? 1 : vp.zoom * (dir > 0 ? 1.25 : 0.8)));
  };

  // ---------- 键盘快捷键 ----------
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      if (target.closest('input, textarea, [contenteditable="true"], select')) return;
      const mod = e.ctrlKey || e.metaKey;
      if (e.key === ' ') {
        interactionRef.current?.setSpace(e.type === 'keydown');
        e.preventDefault();
        return;
      }
      if (e.type !== 'keydown') return;
      if (mod && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) store.redo();
        else store.undo();
      } else if (mod && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        store.redo();
      } else if (mod && (e.key === '=' || e.key === '+')) {
        e.preventDefault();
        zoomBy(1);
      } else if (mod && e.key === '-') {
        e.preventDefault();
        zoomBy(-1);
      } else if (mod && e.key === '0') {
        e.preventDefault();
        zoomBy(0);
      } else if (mod && e.key.toLowerCase() === 'd' && store.selection.size) {
        e.preventDefault();
        duplicateSelection();
      } else if (mod && e.key.toLowerCase() === 'a' && !present) {
        e.preventDefault();
        selectAll();
      } else if (mod && (e.key === ']' || e.key === '[') && store.selection.size) {
        e.preventDefault();
        arrangeSelection(e.key === ']' ? 'front' : 'back');
      } else if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
        // 键盘打开右键菜单：有选区时在选区中心，否则在画布中央
        e.preventDefault();
        const canvas = document.querySelector('.board-canvas') as HTMLCanvasElement | null;
        if (!canvas) return;
        const r = canvas.getBoundingClientRect();
        const sel = store.selection.size ? elementsBBox(store.getElements(store.selection)) : null;
        const vp = store.board.viewport;
        const x = sel ? r.left + ((sel.minX + sel.maxX) / 2 - vp.x) * vp.zoom : r.left + r.width / 2;
        const y = sel ? r.top + ((sel.minY + sel.maxY) / 2 - vp.y) * vp.zoom : r.top + r.height / 2;
        const hit = sel ? [...store.selection][0] : null;
        openCanvasMenu(x, y, hit, r, true);
      } else if ((e.key === 'Delete' || e.key === 'Backspace') && store.selection.size) {
        e.preventDefault();
        store.commitRemove(store.selection);
      } else if (e.key === 'Escape') {
        if (present) setPresent(false);
        else {
          store.setSelection([]);
          ui.setCardSel([]);
        }
      } else if (!mod && !e.altKey && TOOL_KEYS[e.key.toLowerCase()]) {
        const t = TOOL_KEYS[e.key.toLowerCase()];
        if (!present || PRESENT_TOOLS.includes(t)) setTool(t);
      }
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('keyup', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('keyup', onKey);
    };
  }, [present, setTool]);

  useEffect(() => {
    if (present && !PRESENT_TOOLS.includes(tool)) setTool('pen');
  }, [present, tool, setTool]);

  // 试卷篮：启动后读取当前试卷（工具条徽标、题卡上的「卷 N」）
  useEffect(() => {
    if (saveState.kind !== 'loading') void initPapers();
  }, [saveState.kind]);
  // 换板书：草稿属于原板书，丢弃；检查器里白板相关的层关闭
  useEffect(
    () =>
      store.subscribe((k) => {
        if (k !== 'load') return;
        closeSession();
        ui.dropWhere((e) => e.kind !== 'item');
        ui.setCardMenu(null);
        ui.setBranchPop(null);
      }),
    [],
  );
  // 投屏下关闭组卷工作台
  useEffect(() => {
    if (!examEntryVisible(env) && u.examOpen) ui.setExamOpen(false);
  }, [env, u.examOpen]);

  // ---------- 选区出题条 ----------
  const selBox = selection.size ? elementsBBox(store.getElements(selection)) : null;
  const selIds = useMemo(() => [...selection], [selection]);
  const selSession = selection.size ? sessionFor(selIds) : null;
  const showQuick =
    !!selBox && !(selIds.length === 1 && store.getElement(selIds[0])?.kind === 'creation') &&
    (!onTutorialBoard || exampleSelected(writingIds(store.board), selection)) &&
    !isEmptyBBox(selBox) &&
    selectionBarVisible({ hasSelection: true, readOnly: saveState.kind === 'loading' }) &&
    !u.examOpen &&
    !(selSession && selSession.stage === 'confirming' && !selSession.confirm?.manual);
  const examAllowed = examEntryVisible(env) && !tourActive;

  setBoardMenuDeps({
    env,
    aiReady: onTutorialBoard ? { ok: true } : aiReady,
    notify,
    examAllowed,
    readOnly: saveState.kind === 'loading',
    onEdit: openEdit,
    onTree: openTree,
    onInsertImage: openImagePicker,
    onExportSelectionPng: () => runExport('导出选区 PNG', () => exportPng({ elementIds: [...store.selection], includeCards: false })),
    onGenerateFromSelection: () => window.dispatchEvent(new CustomEvent('wb:quick-generate')),
    onOpenExam: () => {
      if (!ui.get().examOpen) toggleExam();
    },
  });

  const bankImportJob = bankImport.job;
  const bankImportStatus: 'idle' | 'running' | 'paused' | 'done' | 'failed' = !bankImportJob
    ? 'idle'
    : bankImportJob.status === 'running'
      ? 'running'
      : bankImportJob.status === 'paused'
        ? 'paused'
        : bankImport.unreadDone
          ? bankImportJob.status === 'failed' || bankImportJob.stats.failedFiles > 0
            ? 'failed'
            : 'done'
          : 'idle';
  const bankImportPct = bankImportJob ? bankImportProgressPct(bankImportJob) : undefined;
  const bankImportTitle = bankImportJob
    ? bankImportStatus === 'running'
      ? `题库导入中：「${bankImportJob.folderName}」${bankImportJob.stats.doneFiles}/${bankImportJob.stats.selectedFiles} 文件，已入库 ${bankImportJob.stats.importedQuestions} 题（${bankImportPct}%）`
      : bankImportStatus === 'paused'
        ? `题库导入已暂停：「${bankImportJob.folderName}」${bankImportJob.stats.doneFiles}/${bankImportJob.stats.selectedFiles} 文件，点击打开题库继续`
        : bankImportStatus === 'failed'
          ? `题库导入结束（${bankImportJob.stats.failedFiles} 个失败）：「${bankImportJob.folderName}」已入库 ${bankImportJob.stats.importedQuestions} 题`
          : bankImportStatus === 'done'
            ? `题库导入已完成：「${bankImportJob.folderName}」共入库 ${bankImportJob.stats.importedQuestions} 题`
            : undefined
    : undefined;

  return (
    <div className={`app ${present ? 'is-present' : ''} ${tourActive ? 'is-touring' : ''} env-${env}`}>
      <CanvasView present={present} onInk={() => setTool('pen')} options={options} onPenDetected={onPenDetected} onTextRequest={onTextRequest} interactionRef={interactionRef} onCanvasMenu={(x, y, hit, rect) => openCanvasMenu(x, y, hit, rect)} />

      <CardLayer env={env} showLinks={showLinks} aiReady={onTutorialBoard ? { ok: true } : aiReady} interactionRef={interactionRef} onEdit={openEdit} onTree={openTree} />

      {textEdit && (
        <TextEditor
          world={textEdit.world}
          viewport={viewport}
          fontSize={textEdit.existing?.fontSize ?? TEXT_SIZE}
          color={textEdit.existing?.color ?? color}
          initial={textEdit.existing?.text ?? ''}
          onCommit={commitText}
          onCancel={() => setTextEdit(null)}
        />
      )}

      {showQuick && selBox && (
        <QuickBar
          ids={selIds}
          bbox={selBox}
          env={env}
          health={health}
          online={online}
          onRefreshHealth={refreshHealth}
          tutorial={onTutorialBoard ? TUTORIAL_SCRIPT : undefined}
          notify={notify}
          exporting={exporting}
          onExportPng={() => runExport('导出选区 PNG', () => exportPng({ elementIds: [...store.selection], includeCards: false }))}
        />
      )}
      {session && session.origin.kind === 'board' && session !== selSession && !u.examOpen && <SessionBar s={session} env={env} avail={onTutorialBoard ? { ok: true } : aiReady} />}
      {session && !u.examOpen && <ConfirmChips s={session} env={env} aiOk={onTutorialBoard || aiReady.ok} />}
      {u.cardMenu && !u.examOpen && (
        <CardMenu cardId={u.cardMenu} aiReady={onTutorialBoard ? { ok: false, reason: '演示教程中不使用 AI' } : aiReady} notify={notify} onEdit={openEdit} onTree={openTree} examAllowed={examAllowed} />
      )}
      {u.branchPop && !u.examOpen && <BranchPop cardId={u.branchPop} aiReady={aiReady} notify={notify} big={env !== 'desk'} />}

      {!setupSkipped && !present && !store.board.elements.some(e => e.kind === 'creation') && !projector && !tourActive && !store.board.tutorial &&
        !u.examOpen && !u.settingsTab && !settingsOpen && !menuOpen && aiReady.kind === 'config' && (
          <section className="board-ai-setup" aria-label="配置 AI">
            <div className="board-ai-symbol"><Icon name="spark" size={26} /></div>
            <h2>还没有配置 AI</h2>
            <div className="board-ai-actions">
              <button type="button" className="btn-ghost" onClick={() => setSetupSkipped(true)}>暂时跳过</button>
              <button type="button" className="btn-primary" onClick={chooseAiSetup}>
                立即配置 AI <Icon name="chevronRight" size={17} />
              </button>
            </div>
          </section>
        )}
      <Toolbar
        leftSlot={!present ? <BoardSwitcher tourActive={tourActive} notify={notify} /> : undefined}
        settingsOpen={settingsOpen}
        onSettingsToggle={() => {
          if (tourActive) {
            notify('演示教程进行中：退出教程后再调整设置');
            return;
          }
          setMenuOpen(false);
          setSettingsOpen((v) => !v);
        }}
        hasActiveGuard={Boolean(activeContext)}
        aiConfigured={aiReady.ok}
        settingsSlot={
          <SettingsPopover
            onBackup={() => setBackupOpen(true)}
            open={settingsOpen && !present && !tourActive}
            onClose={() => setSettingsOpen(false)}
            aiConfigured={aiReady.ok}
            subject={boardSubject}
            onChangeSubject={(sid: SubjectId) => {
              if (sid === boardSubject) return;
              if (onTutorialBoard) return notify('演示教程中不切换学科');
              store.setSubject(sid);
              notify(`本板书改为${SUBJECTS[sid].label}：之后出题、识别、知识点目录与作图都按${SUBJECTS[sid].label}（已有题卡不变）`);
            }}
            contexts={subjectContexts}
            activeContext={activeContext}
            onActivateContext={(cid) => {
              if (onTutorialBoard) return notify('演示教程中不使用教学护栏');
              if (!cid) {
                void teachingContextStore.activate(boardSubject, null).then(() => notify('已停用教学进度护栏'));
              } else {
                void teachingContextStore.activate(boardSubject, cid).then((act) => {
                  if (act) notify(`已切换至护栏「${act.name}」`);
                });
              }
            }}
            onOpenModels={() => aiReady.kind === 'config' ? chooseAiSetup() : ui.openSettings('models')}
            onOpenContexts={() => ui.openSettings('contexts')}
            onOpenAbout={() => ui.openSettings('about')}
            onTutorial={() => void startTour()}
            onMoreMenu={() => setMenuOpen(true)}
          />
        }
        tool={tool}
        color={color}
        size={size}
        canUndo={store.canUndo()}
        canRedo={store.canRedo()}
        zoom={viewport.zoom}
        present={present}
        onTool={setTool}
        onColor={setColor}
        onSize={setSize}
        onUndo={() => store.undo()}
        onRedo={() => store.redo()}
        onZoom={zoomBy}
        menuOpen={menuOpen}
        onMenu={() => {
          if (tourActive) notify('演示教程进行中：退出教程后再使用菜单（板书、导出、设置）');
          else {
            setSettingsOpen(false);
            setMenuOpen((v) => !v);
          }
        }}
        onPresent={() => {
          setSettingsOpen(false);
          setMenuOpen(false);
          setPresent((v) => !v);
        }}
        onExam={toggleExam}
        examActive={tourActive ? practice.panel === 'exam' : u.examOpen}
        examCount={basketBadge(tourActive ? practice.paper.length : paperState.paper?.items.length ?? 0)}
        showExam={examEntryVisible(env)}
        onBank={() => {
          if (tourActive) openLesson('bank');
          else ui.setBankOpen(!u.bankOpen);
        }}
        bankActive={tourActive ? practice.panel === 'bank' : u.bankOpen}
        bankImportStatus={tourActive ? 'idle' : bankImportStatus}
        bankImportPct={bankImportPct}
        bankImportTitle={tourActive ? undefined : bankImportTitle}
        onCreation={!tourActive && !onTutorialBoard && !present ? () => openStudio() : undefined}
        onKnowledge={() => {
          if (tourActive) openLesson('knowledge');
          else ui.setKnowledgeOpen(!u.knowledgeOpen);
        }}
        knowledgeActive={tourActive ? practice.panel === 'knowledge' : u.knowledgeOpen}
        onInsertImage={openImagePicker}
        onCompose={() => (onTutorialBoard ? notify('演示教程中不使用 AI 出题：退出教程后再试') : ui.openCompose({}))}
        onCommand={() => {
          if (tourActive || onTutorialBoard) notify('演示教程中不使用教研编排台');
          else ui.setCommandOpen(true);
        }}
        commandStatus={harnessRun.running ? 'running' : harnessRun.proposal ? 'ready' : 'idle'}
      />
      <input
        ref={imageInputRef}
        type="file"
        accept={ACCEPT_ATTR}
        multiple
        hidden
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          e.target.value = '';
          void runInsertImages(files);
        }}
      />
      {dropHint && !present && (
        <div className="drop-hint" aria-hidden="true">
          <div>松手即可插入图片（只保存在本机）</div>
        </div>
      )}

      {backupOpen && <BackupDialog onClose={() => setBackupOpen(false)} saveFailed={saveState.kind === 'error' || paperState.save === 'error'} />}
      {menuOpen && !present && !tourActive && (
        <Menu
          onBackup={() => setBackupOpen(true)}
          onClose={() => setMenuOpen(false)}
          penOnly={penOnly}
          onPenOnly={setPenOnly}
          showLinks={showLinks}
          onShowLinks={setShowLinks}
          exportActions={exportActions}
          notify={notify}
          onTutorial={() => void startTour()}
          onExam={toggleExam}
          onTree={() => openTree(null)}
        />
      )}

      {u.examOpen && !tourActive && <Workspace onClose={() => ui.setExamOpen(false)} notify={notify} aiReady={aiReady} />}
      <Drawer env={env} health={health} online={online} onRefreshHealth={refreshHealth} aiReady={onTutorialBoard ? { ok: false, reason: '演示教程中不使用 AI' } : aiReady} notify={notify} examAllowed={examAllowed} />

      {!present && (
        <div className="board-status">
          <div className="board-status-row">
            <SaveStatus state={saveState} online={online} tutorial={!!store.board.tutorial} />
            {!store.board.tutorial && online && health.status === 'ok' && <ModelStatus info={health.info} />}
            {!tourActive && !store.board.tutorial && (
              <button
                type="button"
                className="board-credit-btn"
                title="作者 WY · 开源软件（AGPL-3.0）· 闭源商用请先取得授权 · 点击查看关于"
                aria-label="作者 WY，点击查看关于与许可说明"
                onClick={() => ui.openSettings('about')}
              >
                WY
              </button>
            )}
          </div>
        </div>
      )}
      {saveState.kind === 'unavailable' && !store.board.tutorial && (
        <div className="db-alert" role="alert">
          <div className="db-alert-text">
            <strong>{saveState.ready ? '原板书已可打开' : '暂时无法读取已保存的板书和试卷'}</strong>
            <span>{saveState.message}</span>
            <span>现在是临时画布：可以正常书写，但不会自动保存，也不会改动你原来的数据。数据库一旦可读：若临时画布还是空的，会自动打开原板书；若已写了内容，会提示你打开，临时内容另存为新板书。</span>
          </div>
          {sync.mode === 'error' && /体验码/.test(sync.message ?? '') && (
            <form
              className="code-form"
              onSubmit={(e) => {
                e.preventDefault();
                setAccessCode(codeInput.trim());
                void probe().then(() => retryLoad());
              }}
            >
              <input className="ui-input" value={codeInput} placeholder="体验码" autoComplete="off" onChange={(e) => setCodeInput(e.target.value)} aria-label="体验码" />
              <button className="btn-plain btn-sm" type="submit">
                确定
              </button>
            </form>
          )}
          <button className="btn-primary btn-sm" onClick={() => void probe().finally(retryLoad)}>
            {saveState.ready ? '打开原板书' : '重试读取'}
          </button>
        </div>
      )}
      {showTourPrompt && <TourPrompt onStart={() => void startTour()} onSkip={() => setTourPrompted(true)} />}
      {tourActive && <Tutorial key={tourKey} tool={tool} onTool={setTool} practice={practice} setPractice={setPractice} onExit={(keep) => void endTour(keep)} onRestart={restartTour} />}
      {u.compose && !present && <ComposeDialog req={u.compose} aiReady={onTutorialBoard ? { ok: false, reason: '演示教程中不使用 AI' } : aiReady} notify={notify} />}
      {!present && !onTutorialBoard && <BankDrawer aiReady={aiReady} notify={notify} />}
      {!present && !onTutorialBoard && <KnowledgeDrawer aiReady={aiReady} notify={notify} />}
      {!present && !onTutorialBoard && <KnowledgeGraphModal aiReady={aiReady} notify={notify} />}
      {u.cardSel.length > 0 && !tourActive && !present && !u.examOpen && <MultiSelBar ids={u.cardSel} aiOk={!onTutorialBoard && aiReady.ok} examAllowed={examAllowed} notify={notify} />}
      {u.studio && !present && <FigureStudio req={u.studio} aiReady={onTutorialBoard ? { ok: false, reason: '演示教程中不使用 AI' } : aiReady} notify={notify} />}
      {u.settingsTab && !present && (
        <SettingsDialog
          initialTab={u.settingsTab}
          onClose={() => ui.closeSettings()}
          onChanged={() => refreshHealth()}
          notify={notify}
        />
      )}
      {u.commandOpen && !present && !onTutorialBoard && (
        <CommandBar
          aiReady={aiReady}
          onClose={() => ui.setCommandOpen(false)}
          notify={notify}
        />
      )}
      <div className="bg-status-dock">
        {!present && !onTutorialBoard && <Studio select={() => setTool('select')} />}
        <BankImportPill hidden={present || onTutorialBoard} />
        <BackgroundRunPill hidden={present || onTutorialBoard} />
      </div>
      <UpdateNotice
        desktopUpdate={desktopUpdate}
        webUpdate={webUpdate}
        hidden={present || tourActive || onTutorialBoard || projector}
        notify={notify}
      />
      <RevealOverlay env={env} />
      <ChoiceHost />
      <ModelErrorHost notify={notify} />
      <ContextMenuHost />
      <Toasts toasts={toasts} />
    </div>
  );
}
