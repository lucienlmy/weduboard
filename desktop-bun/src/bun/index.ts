// WeduBoard Electrobun 2.0 桌面教研工作台主进程（Bun + 系统原生 WebView，零 Electron / 零多余进程）。
// 直接在 Bun 进程内启动 Fastify + node:sqlite 教研后端，并通过受桌面令牌保护的本地路由与原生 WebView 联动。
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import Electrobun, { ApplicationMenu, BrowserWindow, GlobalShortcut, PATHS, Screen, Updater, Utils } from "electrobun/main";
import type { UpdateStatusEntry } from "electrobun/main";
import { writeFile } from "node:fs/promises";
import { exportData } from "../../../server/src/storage/backup.ts";
import type { Repo } from "../../../server/src/storage/repo.ts";
import { identify } from "../../../server/src/auth.ts";
import { startServer } from "../../../server/src/start.ts";
import rootPkg from "../../../package.json";
import { registerPaperExport } from "./paperExport.ts";
import { buildPreloadScript } from "./preload.ts";

const APP_VERSION = rootPkg.version;

const devUrl = process.env["WEDUBOARD_DEV_URL"]?.trim();
const desktopToken = randomBytes(32).toString("hex");
const preloadJs = buildPreloadScript(desktopToken, process.platform);

function resolvePaths() {
	// 打包后资源位于 Resources/app/web-dist；开发态直接回退到仓库 web/dist 与 data/
	const bundledCandidates = [
		path.join(PATHS.RESOURCES_FOLDER, "app", "web-dist"),
		path.resolve(import.meta.dir, "..", "web-dist"),
	];
	const bundledWeb = bundledCandidates.find((p) => existsSync(path.join(p, "index.html")));
	const repoRoot = path.resolve(import.meta.dir, "..", "..", "..");
	const devWeb = path.join(repoRoot, "web", "dist");
	const isPackaged = Boolean(bundledWeb);

	const webDist = bundledWeb ?? devWeb;
	// Vite 开发模式沿用桌面版数据目录，避免切换开发方式后看不到原有配置。
	const dataDir = isPackaged || devUrl
		? path.join(Utils.paths.appData, "WeduBoard")
		: path.join(repoRoot, "data");
	mkdirSync(dataDir, { recursive: true });

	const dbPath = !isPackaged && process.env["WEDUBOARD_DB_PATH"]?.trim()
		? path.resolve(repoRoot, process.env["WEDUBOARD_DB_PATH"].trim())
		: path.join(dataDir, "weduboard.sqlite");

	return { isPackaged, webDist, dataDir, dbPath };
}

type DesktopEventListener = (event: string, payload: unknown) => void;
const desktopListeners = new Set<DesktopEventListener>();
const desktopStreamClosers = new Set<() => void>();

function closeAllDesktopStreams() {
	for (const close of [...desktopStreamClosers]) {
		try {
			close();
		} catch {
			/* ignore */
		}
	}
	desktopStreamClosers.clear();
	desktopListeners.clear();
}

function broadcastDesktopEvent(event: string, payload: unknown) {
	for (const fn of desktopListeners) {
		try {
			fn(event, payload);
		} catch {
			/* ignore dead client */
		}
	}
}

let serverPort = 0;
let mainWindow: BrowserWindow | null = null;
let projectorWindow: BrowserWindow | null = null;
let allowExit = false;
let exitConfirmPending = false;
let shutdownFn: (() => Promise<void>) | null = null;

async function performConfirmedExit() {
	allowExit = true;
	exitConfirmPending = false;
	closeAllDesktopStreams();
	if (shutdownFn) {
		await Promise.race([
			shutdownFn().catch(() => undefined),
			new Promise<void>((resolve) => setTimeout(resolve, 1500)),
		]);
	}
	if (mainWindow) {
		const win = mainWindow;
		mainWindow = null;
		try {
			win.close();
		} catch {
			/* ignore */
		}
	}
	Utils.quit(0);
}

function requestExitConfirmation(trigger: "close" | "quit") {
	if (allowExit || exitConfirmPending) return;
	exitConfirmPending = true;
	if (desktopListeners.size > 0 && mainWindow) {
		try {
			mainWindow.focus();
		} catch {
			/* ignore */
		}
		broadcastDesktopEvent("confirm-exit", { trigger });
		return;
	}
	void Utils.showMessageBox({
		type: "question",
		title: "退出 WeduBoard",
		message: "确定要退出 WeduBoard 吗？",
		detail: "当前板书和试卷数据会自动保存在本机。",
		buttons: ["退出", "取消"],
		defaultId: 1,
		cancelId: 1,
	})
		.then(({ response }) => {
			if (response === 0) {
				void performConfirmedExit();
			} else {
				exitConfirmPending = false;
			}
		})
		.catch(() => {
			exitConfirmPending = false;
		});
}

function targetUrl(query = ""): string {
	const base = devUrl || `http://127.0.0.1:${serverPort}/`;
	if (!query) return base;
	return base.includes("?") ? `${base}&${query}` : `${base}?${query}`;
}

function toggleProjectorWindow(): { open: boolean; externalDisplay: boolean } {
	if (projectorWindow) {
		const win = projectorWindow;
		projectorWindow = null;
		try {
			win.close();
		} catch {
			/* already closed */
		}
		broadcastDesktopEvent("projector-changed", { open: false });
		return { open: false, externalDisplay: false };
	}

	const primary = Screen.getPrimaryDisplay();
	const displays = Screen.getAllDisplays();
	const external = displays.find((d) => d.id !== primary.id);
	const bounds = external
		? external.bounds
		: {
				x: (primary.workArea.x || 0) + 72,
				y: (primary.workArea.y || 0) + 56,
				width: Math.min(1280, Math.max(960, primary.workArea.width - 120)),
				height: Math.min(800, Math.max(640, primary.workArea.height - 100)),
			};

	const win = new BrowserWindow({
		title: "WeduBoard · 学生投屏副屏",
		url: targetUrl("projector=1"),
		preload: preloadJs,
		frame: {
			x: Math.round(bounds.x),
			y: Math.round(bounds.y),
			width: Math.round(bounds.width),
			height: Math.round(bounds.height),
		},
	});

	if (external) {
		try {
			win.setFullScreen(true);
		} catch {
			/* ignore fullscreen rejection */
		}
	}

	win.on("close", () => {
		if (projectorWindow === win) {
			projectorWindow = null;
			broadcastDesktopEvent("projector-changed", { open: false });
		}
	});

	projectorWindow = win;
	broadcastDesktopEvent("projector-changed", { open: true });
	return { open: true, externalDisplay: Boolean(external) };
}

async function readOrCaptureClipboardPng(): Promise<{ png: Uint8Array; source: "clipboard" | "screen" } | null> {
	const existing = Utils.clipboardReadImage();
	if (existing && existing.byteLength > 0) {
		return { png: existing, source: "clipboard" };
	}

	// macOS 下若剪贴板为空，直接拉起系统交互式框选截屏（直接截到剪贴板，比整屏截图更精准）
	if (process.platform === "darwin") {
		try {
			const proc = Bun.spawn(["screencapture", "-i", "-c"], { stdout: "ignore", stderr: "ignore" });
			await proc.exited;
			const captured = Utils.clipboardReadImage();
			if (captured && captured.byteLength > 0) {
				return { png: captured, source: "screen" };
			}
		} catch {
			/* ignore screencapture failure */
		}
	}

	return null;
}

async function performQuickGrab(): Promise<{ ok: boolean; source?: "clipboard" | "screen"; message?: string }> {
	const hit = await readOrCaptureClipboardPng();
	if (!hit) {
		return {
			ok: false,
			message:
				process.platform === "darwin"
					? "未获取到截图（已取消框选或剪贴板为空）。"
					: "请先用系统截图工具（如 Win+Shift+S）将题目截图复制到剪贴板，再按 Ctrl+Shift+X 一键入板。",
		};
	}

	const dataUrl = `data:image/png;base64,${Buffer.from(hit.png).toString("base64")}`;
	try {
		mainWindow?.activate();
	} catch {
		/* ignore */
	}
	broadcastDesktopEvent("quick-grab-image", { dataUrl, source: hit.source });
	return { ok: true, source: hit.source };
}

async function pickLocalFolder(prompt = "选择要录入的题库文件夹"): Promise<{ ok: boolean; path?: string; canceled?: boolean; message?: string }> {
	try {
		const openDialog = (Utils as unknown as { openFileDialog?: (opts: Record<string, unknown>) => Promise<string[]> }).openFileDialog;
		if (typeof openDialog === "function") {
			const picked = await openDialog({
				canChooseFiles: false,
				canChooseDirectory: true,
				allowsMultipleSelection: false,
			});
			if (Array.isArray(picked) && picked[0]) {
				return { ok: true, path: picked[0] };
			}
			return { ok: false, canceled: true };
		}
	} catch {
		/* 回退系统目录选择器 */
	}

	if (process.platform === "darwin") {
		try {
			const proc = Bun.spawn(
				["osascript", "-e", `POSIX path of (choose folder with prompt "${prompt}")`],
				{ stdout: "pipe", stderr: "pipe" },
			);
			const stdout = await new Response(proc.stdout).text();
			const code = await proc.exited;
			if (code === 0 && stdout.trim()) {
				return { ok: true, path: stdout.trim().replace(/\/+$/, "") || "/" };
			}
			return { ok: false, canceled: true };
		} catch (e) {
			return { ok: false, message: e instanceof Error ? e.message : String(e) };
		}
	}

	return { ok: false, message: "当前平台暂不支持原生目录选择，请直接使用浏览器目录选择。" };
}

const externalLinks = new Set([
	...["conic", "func", "float", "atom", "earth", "cell", "waves", "periodic"].map((slug) => "https://wedulab.com/labs/" + slug),
	"https://platform.deepseek.com/",
	"https://platform.deepseek.com/api_keys",
	"https://api-docs.deepseek.com/zh-cn/quick_start/pricing/",
	"https://x.com/akokoi1",
	"https://weduboard.com",
	"https://weduboard.com/",
	"https://github.com/wy51ai/weduboard",
	"https://github.com/wy51ai/weduboard/releases",
	"https://gitcode.com/wy51ai/weduboard",
	"https://gitcode.com/wy51ai/weduboard/releases",
]);

interface DesktopUpdateSnapshot {
	supported: boolean;
	currentVersion: string;
	channel: string;
	baseUrl: string;
	status: string;
	message: string;
	updateAvailable: boolean;
	updateReady: boolean;
	latestVersion: string;
	progress: number | null;
	usedPatchPath: boolean;
	error: string;
	checkedAt: number | null;
}

let isPackagedRuntime = false;
let updateSnapshot: DesktopUpdateSnapshot = {
	supported: false,
	currentVersion: APP_VERSION,
	channel: "dev",
	baseUrl: "",
	status: "idle",
	message: "",
	updateAvailable: false,
	updateReady: false,
	latestVersion: "",
	progress: null,
	usedPatchPath: false,
	error: "",
	checkedAt: null,
};

function describeUpdateStatus(entry: UpdateStatusEntry): string {
	switch (entry.status) {
		case "checking":
			return "正在检查新版本…";
		case "no-update":
			return "当前已是最新版本";
		case "update-available":
			return "发现新版本，可进行应用内增量更新";
		case "download-starting":
		case "downloading":
		case "fetching-patch":
		case "downloading-patch":
		case "downloading-full-bundle":
		case "download-progress": {
			const kind = entry.status === "downloading-patch" || entry.details?.usedPatchPath ? "增量补丁" : "更新包";
			return `正在下载${kind}…`;
		}
		case "applying-patch":
		case "decompressing":
		case "extracting":
			return "正在应用增量补丁并校验…";
		case "download-complete":
		case "patch-chain-complete":
			return "新版本已准备就绪，重启后立即生效";
		case "applying":
		case "replacing-app":
		case "launching-new-version":
			return "正在重启并切换到新版本…";
		case "error":
			return entry.details?.errorMessage || entry.message || "检查或下载更新失败";
		default:
			return entry.message || "";
	}
}

function updateAndBroadcast(patch: Partial<DesktopUpdateSnapshot>) {
	updateSnapshot = { ...updateSnapshot, ...patch };
	broadcastDesktopEvent("updater-status", updateSnapshot);
}

async function initUpdaterState(isPackaged: boolean) {
	isPackagedRuntime = isPackaged;
	if (!isPackaged) {
		updateSnapshot = {
			...updateSnapshot,
			supported: false,
			channel: "dev",
			status: "idle",
			message: "开发模式下不执行应用内热更新",
		};
		return;
	}
	try {
		const local = await Updater.getLocalInfo();
		updateSnapshot = {
			...updateSnapshot,
			supported: Boolean(local.baseUrl),
			currentVersion: local.version || APP_VERSION,
			channel: local.channel || "stable",
			baseUrl: local.baseUrl || "",
			status: "idle",
			message: local.baseUrl ? "" : "未配置更新源地址",
		};
	} catch (err) {
		updateSnapshot = {
			...updateSnapshot,
			supported: false,
			error: err instanceof Error ? err.message : String(err),
		};
		return;
	}

	Updater.onStatusChange((entry) => {
		const info = Updater.updateInfo();
		const progress =
			typeof entry.details?.progress === "number"
				? Math.max(0, Math.min(100, Math.round(entry.details.progress)))
				: updateSnapshot.progress;
		const ready =
			info.updateReady ||
			entry.status === "download-complete" ||
			entry.status === "patch-chain-complete";
		updateAndBroadcast({
			status: entry.status,
			message: describeUpdateStatus(entry),
			updateAvailable: info.updateAvailable || updateSnapshot.updateAvailable,
			updateReady: ready,
			latestVersion: info.version || updateSnapshot.latestVersion,
			progress: ready ? 100 : progress,
			usedPatchPath: Boolean(
				entry.details?.usedPatchPath ||
					entry.status === "downloading-patch" ||
					entry.status === "applying-patch" ||
					updateSnapshot.usedPatchPath,
			),
			error: entry.status === "error" ? entry.details?.errorMessage || entry.message || "更新失败" : "",
		});
	});
}

async function runCheckForUpdate(silent = false): Promise<DesktopUpdateSnapshot> {
	if (!isPackagedRuntime || !updateSnapshot.supported) {
		return {
			...updateSnapshot,
			message: isPackagedRuntime ? "未配置更新源地址" : "当前为开发运行环境，请使用正式安装包体验应用内热更新",
		};
	}
	updateAndBroadcast({ status: "checking", message: "正在检查新版本…", error: "" });
	try {
		const info = await Updater.checkForUpdate();
		if (info.error) {
			updateAndBroadcast({
				status: silent ? "idle" : "error",
				error: silent ? "" : info.error,
				message: silent ? "" : `检查更新失败：${info.error}`,
				checkedAt: Date.now(),
			});
			return updateSnapshot;
		}
		updateAndBroadcast({
			status: info.updateReady ? "download-complete" : info.updateAvailable ? "update-available" : "no-update",
			updateAvailable: info.updateAvailable,
			updateReady: info.updateReady,
			latestVersion: info.version || updateSnapshot.currentVersion,
			message: info.updateReady
				? `新版本 v${info.version} 已就绪，点击重启即可生效`
				: info.updateAvailable
					? `发现新版本 v${info.version}（当前 v${updateSnapshot.currentVersion}）`
					: "当前已是最新版本",
			error: "",
			checkedAt: Date.now(),
		});
		return updateSnapshot;
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		updateAndBroadcast({
			status: silent ? "idle" : "error",
			error: silent ? "" : msg,
			message: silent ? "" : `检查更新失败：${msg}`,
			checkedAt: Date.now(),
		});
		return updateSnapshot;
	}
}

async function runDownloadUpdate(): Promise<DesktopUpdateSnapshot> {
	if (!isPackagedRuntime || !updateSnapshot.supported) {
		return updateSnapshot;
	}
	updateAndBroadcast({ status: "downloading", message: "正在下载增量更新…", progress: 0, error: "" });
	try {
		await Updater.downloadUpdate();
		const info = Updater.updateInfo();
		updateAndBroadcast({
			status: info.updateReady ? "download-complete" : updateSnapshot.status,
			updateAvailable: info.updateAvailable || updateSnapshot.updateAvailable,
			updateReady: info.updateReady || true,
			latestVersion: info.version || updateSnapshot.latestVersion,
			progress: 100,
			message: `新版本 v${info.version || updateSnapshot.latestVersion} 已下载完成，点击重启立即生效`,
			error: "",
		});
		return updateSnapshot;
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		updateAndBroadcast({
			status: "error",
			error: msg,
			message: `下载更新失败：${msg}`,
		});
		return updateSnapshot;
	}
}

async function runApplyUpdate(): Promise<{ ok: boolean; message?: string }> {
	if (!isPackagedRuntime || !updateSnapshot.supported) {
		return { ok: false, message: "开发模式不支持自动重启更新" };
	}
	try {
		allowExit = true;
		updateAndBroadcast({ status: "applying", message: "正在替换并重启到新版本…", error: "" });
		await Updater.applyUpdate();
		return { ok: true };
	} catch (err) {
		allowExit = false;
		const msg = err instanceof Error ? err.message : String(err);
		updateAndBroadcast({ status: "error", error: msg, message: `应用更新失败：${msg}` });
		return { ok: false, message: msg };
	}
}

function registerDesktopRoutes(app: FastifyInstance, repo: Repo) {
	registerPaperExport(app, () => pickLocalFolder("选择试卷保存文件夹"));
	app.post("/api/data/backup/save", async (req) => {
		identify(req);
		const folder = await pickLocalFolder("选择备份保存位置");
		if (!folder.path) return folder;
		const file = path.join(folder.path, `WeduBoard-${new Date().toISOString().replace(/:/g, "-")}.backup.json`);
		const json = exportData(repo);
		try {
			await writeFile(file, json, { flag: "wx", mode: 0o600 });
			return { ok: true, path: file };
		} catch {
			return { ok: false, message: "无法写入备份，请检查剩余空间和文件夹权限。" };
		}
	});
	app.post<{ Body: { url?: string } }>("/api/desktop/open-external", async (req, reply) => {
		const url = req.body?.url;
		if (!url || !externalLinks.has(url)) return reply.code(400).send({ ok: false });
		return { ok: Utils.openExternal(url) };
	});
	app.post("/api/desktop/projector/toggle", async () => toggleProjectorWindow());
	app.get("/api/desktop/projector/state", async () => ({ open: Boolean(projectorWindow) }));
	app.post("/api/desktop/quick-grab", async () => performQuickGrab());
	app.post("/api/desktop/pick-folder", async () => pickLocalFolder());
	app.get("/api/desktop/clipboard-text", async () => ({ text: Utils.clipboardReadText() ?? "" }));
	app.get("/api/desktop/update/state", async () => updateSnapshot);
	app.post("/api/desktop/update/check", async () => runCheckForUpdate(false));
	app.post("/api/desktop/update/download", async () => runDownloadUpdate());
	app.post("/api/desktop/update/apply", async () => runApplyUpdate());
	app.post<{ Body: { confirm?: boolean } }>("/api/desktop/exit/respond", async (req) => {
		const confirmed = Boolean(req.body?.confirm);
		if (!confirmed) {
			exitConfirmPending = false;
			return { ok: true, exiting: false };
		}
		setTimeout(() => {
			void performConfirmedExit();
		}, 20);
		return { ok: true, exiting: true };
	});

	app.addHook("preClose", async () => {
		closeAllDesktopStreams();
	});

	app.get("/api/desktop/events", async (_req, reply) => {
		reply.hijack();
		const res = reply.raw;
		res.writeHead(200, {
			"Content-Type": "text/event-stream; charset=utf-8",
			"Cache-Control": "no-cache, no-transform",
			Connection: "keep-alive",
			"X-Accel-Buffering": "no",
		});

		const send: DesktopEventListener = (event, payload) => {
			res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
		};
		desktopListeners.add(send);
		send("projector-changed", { open: Boolean(projectorWindow) });
		if (updateSnapshot.updateAvailable || updateSnapshot.updateReady) {
			send("updater-status", updateSnapshot);
		}

		const ping = setInterval(() => {
			try {
				res.write(": ping\n\n");
			} catch {
				/* ignore */
			}
		}, 20_000);

		let closed = false;
		const cleanup = () => {
			if (closed) return;
			closed = true;
			clearInterval(ping);
			desktopListeners.delete(send);
			desktopStreamClosers.delete(closeStream);
			if (desktopListeners.size === 0 && !allowExit) {
				exitConfirmPending = false;
			}
		};
		const closeStream = () => {
			cleanup();
			try {
				res.end();
			} catch {
				/* ignore */
			}
		};
		desktopStreamClosers.add(closeStream);
		res.on("close", cleanup);
	});
}

function installApplicationMenu() {
	try {
		ApplicationMenu.setApplicationMenu([
			{
				submenu: [
					{ label: "关于 WeduBoard", role: "about" },
					{ type: "separator" },
					{ label: "隐藏 WeduBoard", role: "hide" },
					{ label: "隐藏其他", role: "hideOthers" },
					{ label: "全部显示", role: "showAll" },
					{ type: "separator" },
					{ label: "退出 WeduBoard", role: "quit" },
				],
			},
			{
				label: "编辑",
				submenu: [
					{ label: "撤销", role: "undo" },
					{ label: "重做", role: "redo" },
					{ type: "separator" },
					{ label: "剪切", role: "cut" },
					{ label: "复制", role: "copy" },
					{ label: "粘贴", role: "paste" },
					{ label: "粘贴并匹配样式", role: "pasteAndMatchStyle" },
					{ label: "删除", role: "delete" },
					{ type: "separator" },
					{ label: "全选", role: "selectAll" },
				],
			},
			{
				label: "窗口",
				submenu: [
					{ label: "最小化", role: "minimize" },
					{ label: "缩放", role: "zoom" },
					{ type: "separator" },
					{ label: "关闭窗口", role: "close" },
				],
			},
		]);
	} catch (err) {
		console.warn("[WeduBoard Electrobun] 设置应用菜单失败:", err);
	}
}

async function boot() {
	installApplicationMenu();
	const paths = resolvePaths();
	await initUpdaterState(paths.isPackaged);
	const started = await startServer({
		host: "127.0.0.1",
		port: devUrl ? Number(process.env["WEDUBOARD_API_PORT"] || 0) : 0,
		dbPath: paths.dbPath,
		webDist: paths.webDist,
		desktopToken,
		appVersion: APP_VERSION,
		logger: !paths.isPackaged,
		onRegisterRoutes: registerDesktopRoutes,
	});
	serverPort = started.port;

	const primary = Screen.getPrimaryDisplay();
	const width = Math.min(1440, Math.max(1024, Math.round(primary.workArea.width * 0.9) || 1440));
	const height = Math.min(900, Math.max(680, Math.round(primary.workArea.height * 0.9) || 900));

	mainWindow = new BrowserWindow({
		title: "WeduBoard",
		url: targetUrl(),
		preload: preloadJs,
		frame: { width, height },
	});

	try {
		GlobalShortcut.register("CommandOrControl+Shift+X", () => {
			void performQuickGrab();
		});
	} catch {
		/* 快捷键冲突时降级至菜单入口 */
	}

	// 正式安装版启动后立即静默检查一次增量更新（离线或失败不打扰用户）
	if (paths.isPackaged && updateSnapshot.supported) {
		setTimeout(() => {
			void runCheckForUpdate(true);
		}, 1_500);
	}

	let shutdownPromise: Promise<void> | null = null;
	const shutdown = () => {
		if (shutdownPromise) return shutdownPromise;
		shutdownPromise = (async () => {
			try {
				GlobalShortcut.unregisterAll();
			} catch {
				/* ignore */
			}
			if (projectorWindow) {
				try {
					projectorWindow.close();
				} catch {
					/* ignore */
				}
				projectorWindow = null;
			}
			await started.close().catch(() => undefined);
		})();
		return shutdownPromise;
	};
	shutdownFn = shutdown;

	mainWindow.on("will-close", (event) => {
		if (allowExit) return;
		const ev = event as { response?: { allow: boolean } };
		ev.response = { allow: false };
		setTimeout(() => requestExitConfirmation("close"), 0);
	});

	Electrobun.events.on("before-quit", (event: { response?: { allow: boolean } }) => {
		if (allowExit) return;
		event.response = { allow: false };
		setTimeout(() => requestExitConfirmation("quit"), 0);
	});

	mainWindow.on("close", () => {
		mainWindow = null;
		void shutdown();
	});

	for (const sig of ["SIGINT", "SIGTERM"] as const) {
		process.once(sig, () => {
			allowExit = true;
			void shutdown().finally(() => process.exit(0));
		});
	}
}

void boot().catch((err) => {
	console.error("[WeduBoard Electrobun] 启动失败:", err);
	process.exit(1);
});
