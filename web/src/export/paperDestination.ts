import { getDesktopBridge } from '../harness/desktopBridge';
import { request } from '../persistence/api';
import { askConfirm } from '../ui/ChoiceDialog';
import { downloadBlob } from './download';

interface PaperDestination {
  folder?: string;
  save: (index: number, pdf: Blob) => Promise<void>;
}

async function saveInFolder(dir: FileSystemDirectoryHandle, name: string, pdf: Blob) {
  // 同一分钟内重复导出时保留旧文件。
  for (let i = 0; ; i++) {
    const file = i ? name.slice(0, -4) + ` (${i}).pdf` : name;
    try {
      await dir.getFileHandle(file);
    } catch (e) {
      if (!(e instanceof DOMException) || e.name !== 'NotFoundError') throw e;
      const handle = await dir.getFileHandle(file, { create: true });
      const stream = await handle.createWritable();
      await stream.write(pdf);
      await stream.close();
      return;
    }
  }
}

/** 在排版前从点击事件中调用，整套试卷共用同一目录。取消时不再触发下载。 */
export async function pickPaperDestination(names: string[]): Promise<PaperDestination | null> {
  if (getDesktopBridge()) {
    const res = await request('/paper-export/pick', { method: 'POST', json: { names }, timeoutMs: 600_000 });
    const picked = await res.json();
    if (picked.canceled) return null;
    if (!picked.ok || !picked.path || !picked.id) throw new Error(picked.message || '无法选择试卷保存目录');
    return {
      folder: picked.path,
      async save(index, pdf) {
        const result = await request(`/paper-export/save/${index}`, {
          method: 'POST',
          headers: { 'X-Paper-Export': picked.id },
          body: pdf,
          contentType: 'application/pdf',
          timeoutMs: 120_000,
        });
        const saved = await result.json();
        if (!saved.ok) throw new Error(saved.message || '保存试卷失败');
      },
    };
  }

  const browser = window as Window & {
    showDirectoryPicker?: (opts: { mode: 'readwrite'; id: string }) => Promise<FileSystemDirectoryHandle>;
  };
  if (browser.showDirectoryPicker) {
    try {
      const dir = await browser.showDirectoryPicker({ mode: 'readwrite', id: 'paper-export' });
      return {
        folder: dir.name,
        async save(index, pdf) {
          try {
            await saveInFolder(dir, names[index], pdf);
          } catch {
            throw new Error(`无法保存到「${dir.name}」，请检查文件夹权限和剩余空间。`);
          }
        },
      };
    } catch (e) {
      if (e instanceof DOMException && e.name === 'AbortError') return null;
      throw new Error('无法访问所选文件夹，请重新选择并允许浏览器写入。');
    }
  }

  const ok = await askConfirm({
    title: '使用浏览器下载试卷',
    message: '当前浏览器不支持直接选择保存文件夹。文件将按浏览器的下载设置保存，可在下载记录中查看位置。',
    confirmLabel: '继续下载',
  });
  return ok ? { save: async (index, pdf) => downloadBlob(pdf, names[index]) } : null;
}
