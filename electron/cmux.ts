import { openSync, readSync, closeSync, realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

function isCmuxLauncher(path: string, provider: 'claude' | 'codex') {
  let fd: number | undefined;
  try {
    const actual = realpathSync(path);
    if ([resolve(path), actual].some(p => new RegExp(`/cmux-cli-shims/(?:[^/]+/)?${provider}$`).test(p) || p.endsWith(`/cmux-${provider}-wrapper`))) return true;
    const declared = process.env[provider === 'codex' ? 'CMUX_CODEX_WRAPPER_SHIM' : 'CMUX_CLAUDE_WRAPPER_SHIM'];
    if (declared) {
      if (resolve(path) === resolve(declared)) return true;
      try { if (actual === realpathSync(declared)) return true; } catch {}
    }
    if (!statSync(actual).isFile()) return false;
    fd = openSync(actual, 'r');
    const header = Buffer.alloc(4096), size = readSync(fd, header, 0, header.length, 0);
    return new RegExp(`^# cmux ${provider} wrapper\\b`, 'm').test(header.toString('utf8', 0, size));
  } catch { return false; }
  finally { if (fd !== undefined) closeSync(fd); }
}

export const isCmuxCodexLauncher = (path: string) => isCmuxLauncher(path, 'codex');
export const isCmuxClaudeLauncher = (path: string) => isCmuxLauncher(path, 'claude');
