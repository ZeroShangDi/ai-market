import { chooseAndroidDocument } from '../../../../container/shared/android-document-picker';
import { MAX_ATTACHMENT_SIZE, type DraftAttachment } from './chat-draft';

/** Own a copy, so releasing a camera/gallery draft can never delete the user's source image. */
export function copyChatImage(path: string, size: number): Promise<DraftAttachment> {
  return new Promise((resolve, reject) => {
    if (typeof plus === 'undefined' || !plus.io) { reject(new Error('图片缓存不可用')); return; }
    const fail = () => reject(new Error('图片暂存失败，请重新选择'));
    plus.io.resolveLocalFileSystemURL(path, (source: any) => {
      plus.io.requestFileSystem(plus.io.PRIVATE_DOC, (filesystem: any) => {
        filesystem.root.getDirectory('chat-drafts', { create: true }, (directory: any) => {
          const name = String(source.name || 'image.jpg');
          source.copyTo(directory, `${Date.now()}-${Math.random().toString(36).slice(2, 10)}-${name}`, (copy: any) => {
            const dispose = () => { try { copy.remove(() => {}, () => {}); } catch { /* Best effort private cache cleanup. */ } };
            resolve({ path: copy.toLocalURL(), type: 'image', name, mime: /\.png$/i.test(name) ? 'image/png' : 'image/jpeg', size, dispose });
          }, fail);
        }, fail);
      }, fail);
    }, fail);
  });
}

/** SAF document URIs are copied to a private temporary file for the existing upload transport. */
export async function pickAndroidChatFile(): Promise<DraftAttachment | undefined> {
  if (typeof plus === 'undefined' || plus.os?.name !== 'Android') throw new Error('当前平台暂不支持文件选择');
  return chooseAndroidDocument(MAX_ATTACHMENT_SIZE,
    name => !!name && name.length <= 120 && !/[\\/\r\n\x00]/.test(name), (android, uri, name) => {
      let input: any, output: any, source: any, target: any, file: any, directory: any;
      const remove = () => {
        for (const item of [file, directory]) if (item) { try { android.invoke(item, 'delete'); } catch { /* Best effort private cache cleanup. */ } }
      };
      try {
        const activity = android.runtimeMainActivity();
        const resolver = android.invoke(activity, 'getContentResolver');
        const parsed = android.invoke('android.net.Uri', 'parse', uri);
        const mime = String(android.invoke(resolver, 'getType', parsed) || 'application/octet-stream');
        directory = android.invoke('java.io.File', 'createTempFile', 'chat-attachment-', '.draft', android.invoke(activity, 'getCacheDir'));
        if (!android.invoke(directory, 'delete') || !android.invoke(directory, 'mkdir')) throw new Error('无法创建附件缓存');
        file = android.newObject('java.io.File', directory, name);
        input = android.invoke(resolver, 'openInputStream', parsed);
        if (!input) throw new Error('文件无法读取');
        source = android.invoke('java.nio.channels.Channels', 'newChannel', input);
        output = android.newObject('java.io.FileOutputStream', file);
        target = android.invoke(output, 'getChannel');
        let size = 0;
        while (size <= MAX_ATTACHMENT_SIZE) {
          const copied = Number(android.invoke(target, 'transferFrom', source, size, MAX_ATTACHMENT_SIZE + 1 - size));
          if (!Number.isFinite(copied) || copied < 0) throw new Error('文件读取失败');
          if (!copied) break;
          size += copied;
        }
        if (!size) throw new Error('不能发送空文件');
        if (size > MAX_ATTACHMENT_SIZE) throw new Error('附件不能超过 25 MB');
        return { path: String(android.invoke(file, 'getAbsolutePath')), type: 'file', name, mime, size, dispose: remove };
      } catch (error) { remove(); throw error; }
      finally {
        for (const handle of [target, source, output, input]) if (handle) { try { android.invoke(handle, 'close'); } catch { /* May already be closed by its channel. */ } }
      }
    });
}
