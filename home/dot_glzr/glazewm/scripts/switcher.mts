// Optional Windows integration. Never load native bindings in check or dry-run mode.
import { createRequire } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';
import { pads } from './scratchpads.mts';

const STYLE = -20;
const TOOL = 0x80;
const APP = 0x40000;
const marker = Buffer.from('GlazeScratchpad.Switcher.v1\0', 'utf16le');

// A focus event can precede keyboard transfer. Retry only an unknown owner.
export async function guarded(
  expected: bigint,
  current: () => boolean,
  read: () => { valid: boolean; iconic: boolean; f: bigint },
  commit: () => void,
  wait: (ms: number) => Promise<void> = sleep,
) {
  const deadline = performance.now() + 80;
  for (let attempt = 0; attempt < 8; attempt++) {
    if (!current()) return 'stale';
    const { valid, iconic, f } = read();
    if (!valid) return 'invalid';
    if (iconic) return 'duplicate';
    if (f && f !== expected) return 'changed';
    if (performance.now() >= deadline) break;
    if (f === expected) {
      if (!current()) return 'stale';
      commit();
      return attempt ? 'retry' : 'immediate';
    }
    await wait(4);
  }
  return 'expired';
}

function user32() {
  const ffi = createRequire(import.meta.url)('node:ffi');
  const signature = (result: string, ...args: string[]) => ({
    return: result,
    arguments: ['pointer', ...args],
  });
  return ffi.dlopen('user32.dll', {
    GetClassNameW: signature('int32', 'buffer', 'int32'),
    GetWindowTextW: signature('int32', 'buffer', 'int32'),
    GetForegroundWindow: { return: 'pointer', arguments: [] },
    GetGUIThreadInfo: { return: 'int32', arguments: ['uint32', 'buffer'] },
    GetAncestor: signature('pointer', 'uint32'),
    GetWindowPlacement: signature('int32', 'buffer'),
    SetWindowPlacement: signature('int32', 'buffer'),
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
  function keyboardOwner() {
    const info = Buffer.alloc(72);
    info.writeUInt32LE(info.length);
    const foreground = api.GetForegroundWindow();
    if (!foreground || !api.GetGUIThreadInfo(0, info)) return 0n;
    const focus = info.readBigUInt64LE(16);
    return focus &&
      api.GetAncestor(focus, 2) === foreground &&
      api.GetForegroundWindow() === foreground
      ? foreground
      : 0n;
  }
  function ownsTerm(h: bigint) {
    if (
      !owned.has(h) ||
      !terminal(h) ||
      !api.GetPropW(h, marker) ||
      !(api.GetWindowLongW(h, STYLE) & TOOL)
    )
      return false;
    const title = Buffer.alloc(512);
    const n = api.GetWindowTextW(h, title, 256);
    return !!pads.term.title?.test(title.toString('utf16le', 0, n * 2));
  }
  function placementFor(h: bigint, minimize: boolean) {
    // WINDOWPLACEMENT contains three DWORDs, two POINTs and a RECT.
    const placement = Buffer.alloc(44);
    placement.writeUInt32LE(placement.length);
    if (!api.GetWindowPlacement(h, placement)) return;
    if (!minimize) {
      // Keep rcNormalPosition. GlazeWM, not Windows, will transfer focus.
      const SW_SHOWNOACTIVATE = 4;
      placement.writeUInt32LE(SW_SHOWNOACTIVATE, 8);
      return placement;
    }
    const offscreen = -32000;
    if (
      api.IsIconic(h) &&
      placement.readInt32LE(12) === offscreen &&
      placement.readInt32LE(16) === offscreen
    )
      return;
    const WPF_SETMINPOSITION = 1;
    const SW_SHOWMINNOACTIVE = 7;
    placement.writeUInt32LE(placement.readUInt32LE(4) | WPF_SETMINPOSITION, 4);
    placement.writeUInt32LE(SW_SHOWMINNOACTIVE, 8);
    placement.writeInt32LE(offscreen, 12);
    placement.writeInt32LE(offscreen, 16);
    return placement;
  }
  function placeMinimizedCaption(h: bigint) {
    if (!api.IsIconic(h) || !api.IsWindowVisible(h) || !ownsTerm(h)) return;
    const placement = placementFor(h, true);
    if (placement && api.IsIconic(h) && api.GetForegroundWindow() !== h)
      api.SetWindowPlacement(h, placement);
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
    if (next !== style && !set(h, next)) {
      restore(h);
      return;
    }
    placeMinimizedCaption(h);
  }
  function release() {
    for (const h of owned) restore(h);
    owned.clear();
  }
  function isUncloaked(handle: number, minimized: boolean) {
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
  }
  return {
    isUncloaked,
    async placeTerm(
      handle: number,
      owner: number,
      current: () => boolean,
      focus?: () => Promise<unknown>,
    ) {
      const h = BigInt(handle);
      const expected = BigInt(owner);
      if (process.arch !== 'x64' || !ownsTerm(h)) return false;
      if (focus) {
        // A stale minimized snapshot must not toggle an already restored host.
        if (!api.IsIconic(h)) throw Error('Terminal already restored');
        if (!isUncloaked(handle, true)) throw Error('Terminal not available');
        const placement = placementFor(h, false);
        if (!placement) return false;
        if (!current() || keyboardOwner() !== expected)
          throw Error('Restore focus changed');
        if (!api.SetWindowPlacement(h, placement) && api.IsIconic(h))
          return false;
        // Never toggle again after a partial restore. Roll back only while the
        // original source still owns input, never over a newly focused app.
        try {
          if (
            !current() ||
            keyboardOwner() !== expected ||
            !ownsTerm(h) ||
            api.IsIconic(h)
          )
            throw Error('Restore interrupted');
          await focus();
          // IPC acknowledgement can precede actual keyboard transfer.
          const deadline = performance.now() + 120;
          while (true) {
            const ownerNow = keyboardOwner();
            if (!ownsTerm(h) || api.IsIconic(h))
              throw Error('Terminal changed');
            if (ownerNow === h) break;
            if (
              (ownerNow && ownerNow !== expected) ||
              performance.now() >= deadline
            )
              throw Error('Terminal did not receive keyboard focus');
            await sleep(4);
          }
        } catch (error) {
          const rollback = placementFor(h, true);
          if (
            rollback &&
            ownsTerm(h) &&
            current() &&
            keyboardOwner() === expected
          )
            api.SetWindowPlacement(h, rollback);
          throw error;
        }
        return true;
      }
      let applied = false;
      const result = await guarded(
        expected,
        current,
        () => ({
          valid: ownsTerm(h) && !!api.IsWindowVisible(h),
          iconic: !!api.IsIconic(h),
          f: keyboardOwner(),
        }),
        () => {
          const placement = placementFor(h, true);
          if (!placement) return;
          if (!ownsTerm(h) || keyboardOwner() !== expected)
            throw Error('Hide focus changed');
          api.SetWindowPlacement(h, placement);
          applied = !!api.IsIconic(h);
        },
      );
      if (result === 'duplicate') return true;
      if (result !== 'immediate' && result !== 'retry')
        throw Error(`Hide cancelled: ${result}`);
      return applied;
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
