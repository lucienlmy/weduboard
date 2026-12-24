import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { identify } from "../../../server/src/auth.ts";

type PickFolder = () => Promise<{ ok: boolean; path?: string; canceled?: boolean; message?: string }>;

function isPdfName(name: unknown): name is string {
	return typeof name === "string" && !name.startsWith(".") && name.endsWith(".pdf") && !/[\x00-\x1f/\\:*?"<>|]/.test(name);
}

export function registerPaperExport(app: FastifyInstance, pickFolder: PickFolder) {
	// 仅桌面端注册。目录由原生对话框决定，每个文件只允许写入一次。
	let active: { id: string; dir: string; names: Map<number, string>; expires: number } | undefined;
	app.post<{ Body: { names?: string[] } }>("/api/data/paper-export/pick", async (req, reply) => {
		identify(req);
		const names = req.body?.names;
		if (!Array.isArray(names) || !names.length || names.length > 3 || !names.every(isPdfName)) {
			return reply.code(400).send({ ok: false });
		}
		const folder = await pickFolder();
		if (!folder.path) return folder;
		const id = randomUUID();
		active = { id, dir: folder.path, names: new Map(names.entries()), expires: Date.now() + 30 * 60_000 };
		return { ok: true, path: folder.path, id };
	});

	app.register(async (scope) => {
		const bodyLimit = 128 * 1024 * 1024;
		scope.addContentTypeParser("application/pdf", { parseAs: "buffer", bodyLimit }, (_req, body, done) => done(null, body));
		scope.post<{ Body: Buffer; Params: { index: string } }>("/api/data/paper-export/save/:index", { bodyLimit }, async (req) => {
			identify(req);
			const index = Number(req.params.index);
			const name = active?.names.get(index);
			if (!active || req.headers["x-paper-export"] !== active.id || Date.now() > active.expires || !name) {
				return { ok: false, message: "请重新选择试卷保存目录。" };
			}
			if (!Buffer.isBuffer(req.body) || req.body.toString("ascii", 0, 5) !== "%PDF-") {
				return { ok: false, message: "试卷 PDF 格式无效。" };
			}
			const dir = active.dir;
			active.names.delete(index);
			if (!active.names.size) active = undefined;
			for (let i = 0; ; i++) {
				const file = i ? name.slice(0, -4) + ` (${i}).pdf` : name;
				try {
					await writeFile(path.join(dir, file), req.body, { flag: "wx", mode: 0o600 });
					return { ok: true };
				} catch (e) {
					if ((e as NodeJS.ErrnoException).code === "EEXIST") continue;
					return { ok: false, message: "无法保存试卷，请检查文件夹权限和剩余空间。" };
				}
			}
		});
	});
}
