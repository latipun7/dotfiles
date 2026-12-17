// Optional Windows integration. Never load native bindings in check or dry-run mode.
import { createRequire } from 'node:module';

const STYLE = -20;
const TOOL = 0x80;
const APP = 0x40000;
const marker = Buffer.from('GlazeScratchpad.Switcher.v1\0', 'utf16le');

function user32() {
  const ffi = createRequire(import.meta.url)('node:ffi');
  const signature = (result: string, ...args: string[]) => ({
    return: result,
    arguments: ['pointer', ...args],
  });
  return ffi.dlopen('user32.dll', {
    GetClassNameW: signature('int32', 'buffer', 'int32'),
    IsWindowVisible: signature('int32'),
    IsIconic: signature('int32'),
    GetWindowLongW: signature('int32', 'int32'),
    SetWindowLongW: signature('int32', 'int32', 'int32'),
    GetPropW: signature('pointer', 'buffer'),
    SetPropW: signature('int32', 'buffer', 'pointer'),
    RemovePropW: signature('pointer', 'buffer'),
    SetWindowPos: signature(
      'int32',
      'pointer',
      'int32',
      'int32',
      'int32',
      'int32',
      'uint32',
    ),
    GetTopWindow: signature('pointer'),
    GetWindow: signature('pointer', 'uint32'),
  }).functions;
}

export function createSwitcher() {
  const api = user32();
  const { DwmGetWindowAttribute } = createRequire(import.meta.url)(
    'node:ffi',
  ).dlopen('dwmapi.dll', {
    DwmGetWindowAttribute: {
      return: 'int32',
      arguments: ['pointer', 'uint32', 'buffer', 'uint32'],
    },
  }).functions;
  const owned = new Set<bigint>();
  function terminal(h: bigint) {
    const buf = Buffer.alloc(512);
    const n = api.GetClassNameW(h, buf, 256);
    return (
      buf.toString('utf16le', 0, n * 2) === 'CASCADIA_HOSTING_WINDOW_CLASS'
    );
  }
  function set(h: bigint, style: number) {
    api.SetWindowLongW(h, STYLE, style);
    // FRAMECHANGED without moving, resizing, activating or changing Z order.
    return (
      api.GetWindowLongW(h, STYLE) === style &&
      api.SetWindowPos(h, 0n, 0, 0, 0, 0, 0x37)
    );
  }
  function restore(h: bigint) {
    const saved = api.GetPropW(h, marker);
    if ((saved !== 1n && saved !== 2n) || !terminal(h)) return;
    const style = api.GetWindowLongW(h, STYLE);
    if (!style || !set(h, (style & ~(TOOL | APP)) | (saved === 2n ? APP : 0)))
      return;
    api.RemovePropW(h, marker);
    owned.delete(h);
    return true;
  }
  function exclude(handle: number) {
    const h = BigInt(handle);
    if (!terminal(h)) return;
    const style = api.GetWindowLongW(h, STYLE);
    if (!style) return;
    const saved = api.GetPropW(h, marker);
    if (!saved) {
      if (style & TOOL || !api.SetPropW(h, marker, style & APP ? 2n : 1n))
        return;
    } else if (saved !== 1n && saved !== 2n) return;
    owned.add(h);
    const next = (style | TOOL) & ~APP;
    if (next !== style && !set(h, next)) restore(h);
  }
  function release() {
    for (const h of owned) restore(h);
    owned.clear();
  }
  return {
    isUncloaked(handle: number, minimized: boolean) {
      const h = BigInt(handle);
      if (
        !terminal(h) ||
        !api.IsWindowVisible(h) ||
        Boolean(api.IsIconic(h)) !== minimized
      )
        return false;
      const cloak = Buffer.alloc(4);
      const DWMWA_CLOAKED = 14;
      return (
        DwmGetWindowAttribute(h, DWMWA_CLOAKED, cloak, cloak.length) === 0 &&
        cloak.readUInt32LE() === 0
      );
    },
    sync(handles: number[]) {
      // Tool windows may stay shell-cloaked across workspace switches.
      for (const h of owned) {
        if (handles.includes(Number(h))) continue;
        if (!api.GetPropW(h, marker)) owned.delete(h);
        else restore(h);
      }
      for (const handle of handles) exclude(handle);
    },
    release,
    restoreAll() {
      // Recover marked HWNDs even if GlazeWM no longer manages them after a crash.
      const seen = new Set<bigint>();
      let h = api.GetTopWindow(0n);
      while (h && !seen.has(h)) {
        seen.add(h);
        h = api.GetWindow(h, 2);
      }
      return [...seen].filter(restore).length;
    },
  };
}
