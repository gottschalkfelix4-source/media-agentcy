import { execFile } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execute = promisify(execFile);

// A bounded decode sample is a warning signal, never proof that a file should be removed.
export async function checkFile(root: string, file: string) {
  try {
    const base = await realpath(root);
    const target = await realpath(file);
    const relative = path.relative(base, target);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative) || !(await stat(target)).isFile())
      return 'Dateipfad außerhalb des Prüfverzeichnisses';
    if (!/\.(mkv|mp4|mov|avi|m4v|webm)$/i.test(target)) return 'Dateiformat nicht geprüft';
    await execute('ffmpeg', [
      '-nostdin','-v','error','-xerror','-threads','1','-protocol_whitelist','file',
      '-format_whitelist','matroska,webm,mov,mp4,m4a,3gp,3g2,mj2,avi','-i',target,
      '-map','0:v:0','-map','0:a:0?','-t','10','-f','null','-',
    ], { windowsHide:true, timeout:30000, maxBuffer:65536 });
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'Datei oder FFmpeg nicht gefunden' : 'Dekodierprobe fehlgeschlagen';
  }
}
