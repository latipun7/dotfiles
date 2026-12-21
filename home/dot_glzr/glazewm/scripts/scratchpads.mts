// Stable scratchpad names are shared with the binding modes in config.yaml.
type Definition = {
  process: string;
  launch: string[];
  trackVisit?: boolean;
  hideOnBlur?: boolean;
  excludeFromSwitcher?: boolean;
  distribution?: string;
  title?: RegExp;
  exclude?: RegExp;
};

const terminal = (name: string, distribution?: string): Definition => ({
  process: 'WindowsTerminal',
  trackVisit: true,
  hideOnBlur: true,
  excludeFromSwitcher: true,
  distribution,
  title: new RegExp(`^scratch-${name}(?:$|\\s)`),
  launch: [
    'wt.exe',
    '-w',
    'new',
    'new-tab',
    ...(distribution ? ['-p', distribution] : []),
    '--title',
    `scratch-${name}`,
    '--suppressApplicationTitle',
    ...(distribution ? ['wsl.exe', '-d', distribution] : []),
  ],
});

export const pads = {
  hermes: {
    process: 'Hermes Agent',
    launch: ['explorer.exe', 'hermes://'],
    exclude: /^Hermes HUD$/i,
  },
  chat: {
    process: 'Discord',
    launch: ['explorer.exe', 'discord://'],
    exclude: /^Discord Updater/i,
  },
  whatsapp: {
    process: 'WhatsApp',
    launch: ['explorer.exe', 'whatsapp://'],
    exclude: /^(Video call|WinUIDesktopWin32WindowClass)$/i,
  },
  calendar: { process: 'Notion Calendar', launch: ['explorer.exe', 'cron://'] },
  term: terminal('term'),
  arch: terminal('arch-wsl', 'Arch'),
} satisfies Record<string, Definition>;

export type Pad = keyof typeof pads;

export async function launchProblem(name: Pad, list: () => Promise<Buffer>) {
  const def: Definition = pads[name];
  if (!def.distribution) return;
  try {
    const bytes = await list();
    const text = bytes.toString(bytes.includes(0) ? 'utf16le' : 'utf8');
    const wanted = def.distribution.toLowerCase();
    if (
      !text.split(/\r?\n/).some((line) => line.trim().toLowerCase() === wanted)
    )
      return `WSL distribution ${def.distribution} is not registered.`;
  } catch {
    return 'WSL unavailable: check wsl.exe --list --quiet.';
  }
}

export type Window = {
  id: string;
  type: 'window';
  hasFocus: boolean;
  height: number;
  width: number;
  x: number;
  y: number;
  activeDrag?: unknown;
  handle?: number;
  displayState?: string;
  processName: string;
  className: string;
  title: string;
  state: { type: string };
};

type Container = { type: string; children: (Window | Container)[] };
type Workspace = Container & {
  name: string;
  hasFocus: boolean;
  parentId: string;
  id: string;
  isDisplayed: boolean;
};
export type Snapshot = { workspaces: Workspace[] };

// Never interpret a failed or incomplete query as an empty desktop.
function inspect(data: Snapshot) {
  const active = data.workspaces.filter((ws) => ws.hasFocus === true);
  if (
    active.length !== 1 ||
    typeof active[0].name !== 'string' ||
    !/^\d+$/.test(active[0].name)
  ) {
    throw Error('Invalid focused workspace');
  }

  const windows: { win: Window; workspace: string }[] = [];
  function visit(node: Window | Container, workspace: string) {
    if ('children' in node) {
      if (node.type === 'window' || !Array.isArray(node.children))
        throw Error('Invalid container');
      for (const child of node.children) visit(child, workspace);
      return;
    }
    if (node.type !== 'window' || typeof node.processName !== 'string')
      throw Error('Invalid window');
    if (
      typeof node.title !== 'string' ||
      typeof node.className !== 'string' ||
      typeof node.hasFocus !== 'boolean' ||
      !['floating', 'tiling', 'fullscreen', 'minimized'].includes(
        node.state?.type,
      ) ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(node.id)
    ) {
      throw Error('Incomplete scratchpad window');
    }
    windows.push({ win: node, workspace });
  }
  for (const ws of data.workspaces) {
    if (
      ws.type !== 'workspace' ||
      typeof ws.name !== 'string' ||
      !ws.id ||
      typeof ws.id !== 'string' ||
      typeof ws.isDisplayed !== 'boolean' ||
      typeof ws.hasFocus !== 'boolean'
    ) {
      throw Error('Invalid workspace');
    }
    visit(ws, ws.name);
  }
  return { active: active[0], windows };
}

function isTerminalHost(win: Window) {
  return (
    win.className === 'CASCADIA_HOSTING_WINDOW_CLASS' &&
    win.processName.toLowerCase() === 'windowsterminal'
  );
}

function displayedHandle(data: Snapshot, workspace: string, win: Window) {
  const { handle } = win;
  if (!handle || handle < 0 || !Number.isSafeInteger(handle)) return;
  if (data.workspaces.some((ws) => ws.name === workspace && ws.isDisplayed))
    return handle;
}

// Normalize only this fresh IPC response. GlazeWM can stay in "showing"
// after Windows has already uncloaked a minimized terminal.
export function reconcileVisibility(
  data: Snapshot,
  isUncloaked: (handle: number, minimized: boolean) => boolean,
) {
  for (const { win, workspace } of inspect(data).windows) {
    if (win.displayState !== 'showing' || !isTerminalHost(win)) continue;
    const handle = displayedHandle(data, workspace, win);
    if (handle && isUncloaked(handle, win.state.type === 'minimized'))
      win.displayState = 'shown';
  }
}

export function switcherTargets(data: Snapshot) {
  const { windows } = inspect(data);
  const handles: number[] = [];
  for (const def of Object.values(pads) as Definition[]) {
    if (!def.excludeFromSwitcher || !def.title) continue;
    const matches = windows.filter(
      ({ win }) => isTerminalHost(win) && def.title?.test(win.title),
    );
    if (matches.length !== 1) continue;
    const { win, workspace } = matches[0];
    if (win.displayState !== 'shown') continue;
    const handle = displayedHandle(data, workspace, win);
    if (handle) handles.push(handle);
  }
  return handles;
}

function matchPad(
  name: Pad,
  { active, windows }: ReturnType<typeof inspect>,
  knownId?: string,
) {
  const def: Definition = pads[name];
  const destination = active.name;
  const matches = windows.filter(({ win: node }) => {
    if (node.processName.toLowerCase() !== def.process.toLowerCase())
      return false;
    if (
      /^(#32770|Discord Updater)$/i.test(node.className) ||
      /^(Open|Save As)$/i.test(node.title) ||
      def.exclude?.test(node.title)
    )
      return false;
    if (
      def.title &&
      (node.className !== 'CASCADIA_HOSTING_WINDOW_CLASS' ||
        (node.id !== knownId && !def.title.test(node.title)))
    )
      return false;
    return true;
  });
  return (
    matches.find((m) => m.win.id === knownId) ??
    matches.find((m) => m.win.hasFocus) ??
    matches.find((m) => m.workspace === destination) ??
    matches[0]
  );
}

// Native placement must never bypass a workspace move or resolve an ambiguous title.
export function termPlacement(data: Snapshot, id: string) {
  const { active, windows } = inspect(data);
  const hosts = windows.filter(
    ({ win }) => isTerminalHost(win) && pads.term.title?.test(win.title),
  );
  const focused = windows.filter(({ win }) => win.hasFocus);
  if (hosts.length !== 1 || focused.length !== 1 || !active.isDisplayed) return;
  const host = hosts[0];
  const source = focused[0];
  if (
    host.win.id !== id ||
    host.workspace !== active.name ||
    source.workspace !== active.name ||
    host.win.displayState !== 'shown' ||
    source.win.displayState !== 'shown' ||
    host.win.activeDrag ||
    source.win.activeDrag ||
    source.win.state.type === 'minimized' ||
    !['minimized', 'floating'].includes(host.win.state.type)
  )
    return;
  const handle = displayedHandle(data, active.name, host.win);
  const owner = displayedHandle(data, active.name, source.win);
  if (handle && owner)
    return { handle, owner, minimized: host.win.state.type === 'minimized' };
}

export function findPad(name: Pad, data: Snapshot, knownId?: string) {
  return matchPad(name, inspect(data), knownId)?.win.id;
}

export function decide(name: Pad, data: Snapshot, knownId?: string) {
  const view = inspect(data);
  const target = matchPad(name, view, knownId);
  const { active } = view;
  const destination = active.name;
  const def = pads[name];
  if (!target)
    return { action: 'launch' as const, id: undefined, commands: [] };

  const { win, workspace } = target;
  const id = win.id;
  const minimized = win.state.type === 'minimized';
  const subject = `command --id ${id}`;
  if (win.hasFocus && !minimized) {
    return {
      action: 'hide' as const,
      id,
    };
  }
  const commands = [];
  if (workspace !== destination)
    commands.push(`${subject} move --workspace ${destination}`);
  // GlazeWM reorders floating peers during restore. Focus the destination
  // first, otherwise the old floating window can cover the focused pad.
  commands.push(`command focus --container-id ${id}`);
  if (minimized) commands.push(`${subject} toggle-minimized`);
  const source = data.workspaces.find((ws) => ws.name === workspace);
  const frame =
    minimized &&
    def.process === 'WindowsTerminal' &&
    source?.parentId === active.parentId
      ? { id, width: win.width, height: win.height, x: win.x, y: win.y }
      : undefined;
  return { action: 'show' as const, id, commands, frame };
}

export async function hidePad(
  id: string,
  reason:
    'workspace' | 'blur' | { name: Pad; snapshot: () => Promise<Snapshot> },
  visits: TerminalVisits,
  send: (command: string) => Promise<unknown>,
  current: () => boolean,
  minimize?: () => Promise<boolean>,
) {
  // Manual toggles stay ordered; only their focus return can expire.
  if (typeof reason === 'string' && !current()) return;
  if (!(await minimize?.())) {
    if (typeof reason === 'string' && !current()) return;
    await send(`command --id ${id} set-minimized`);
  }
  if (typeof reason === 'string') {
    visits.minimized(id, reason);
  } else if (visits.tracks(reason.name, id)) {
    const restore = visits.hide(reason.name, id, await reason.snapshot());
    if (restore && current()) await send(restore);
  }
}

// A visit belongs to one IPC session and one destination workspace.
export class TerminalVisits {
  private returns = new Map<string, { id: string; previous: string }>();
  private visits = new Map<
    Pad,
    { workspace: string; id?: string; previous?: string; armed?: boolean }
  >();

  show(name: Pad, data: Snapshot, id?: string) {
    const def: Definition = pads[name];
    if (!def.trackVisit) return;
    const { active, windows } = inspect(data);
    const focused = windows.find(
      (w) => w.workspace === active.name && w.win.hasFocus,
    )?.win;
    const parent = [...this.visits.values()].find(
      (v) => v.workspace === active.id && v.id && v.id === focused?.id,
    );
    this.returns.delete(active.id);
    for (const [workspace, pending] of this.returns)
      if (pending.id === id) this.returns.delete(workspace);
    this.visits.set(name, {
      workspace: active.id,
      id,
      previous: parent ? parent.previous : focused?.id,
    });
  }

  // Windows can restore a minimized pad without a shortcut (Alt+Tab or taskbar).
  reactivate(data: Snapshot, known: ReadonlyMap<Pad, string>) {
    const view = inspect(data);
    const { active, windows } = view;
    if (!active.isDisplayed) return;
    const focused = windows.filter(({ win }) => win.hasFocus);
    if (focused.length !== 1 || focused[0].workspace !== active.name) return;
    const { win } = focused[0];
    if (
      win.state.type !== 'floating' ||
      win.displayState !== 'shown' ||
      win.activeDrag ||
      win.className !== 'CASCADIA_HOSTING_WINDOW_CLASS'
    )
      return;
    for (const name of Object.keys(pads) as Pad[]) {
      const def: Definition = pads[name];
      if (!def.trackVisit || this.visits.has(name)) continue;
      const id = known.get(name);
      if (id && id !== win.id && windows.some((w) => w.win.id === id)) continue;
      if (matchPad(name, view, id)?.win.id !== win.id) continue;
      this.returns.delete(active.id);
      this.visits.set(name, { workspace: active.id, id: win.id });
      return { name, id: win.id };
    }
  }

  tracks(name: Pad, id: string) {
    return this.visits.get(name)?.id === id;
  }

  get watching() {
    return this.returns.size > 0 || [...this.visits.values()].some((v) => v.id);
  }

  managed(name: Pad, id: string) {
    const visit = this.visits.get(name);
    if (visit && !visit.id) visit.id = id;
  }

  leave(data: Snapshot) {
    const view = inspect(data);
    const { active, windows } = view;
    const commands: string[] = [];
    if (!active.isDisplayed) return commands;
    for (const [name, visit] of this.visits) {
      if (!visit.id) continue;
      const source = data.workspaces.find((ws) => ws.id === visit.workspace);
      const win = windows.find(
        (w) => w.workspace === source?.name && w.win.id === visit.id,
      )?.win;
      if (!source || !win || win.state.type === 'minimized') {
        this.visits.delete(name);
        continue;
      }
      if (
        source.hasFocus ||
        source.isDisplayed !== false ||
        win.hasFocus ||
        win.activeDrag
      )
        continue;
      if (matchPad(name, view, visit.id)?.win.id !== visit.id) continue;
      commands.push(visit.id);
    }
    return commands;
  }

  blur(data: Snapshot) {
    const { active, windows } = inspect(data);
    const candidates: { id: string; target: string }[] = [];
    const focused = windows.filter(({ win }) => win.hasFocus);
    if (
      !active.isDisplayed ||
      focused.length !== 1 ||
      focused[0].workspace !== active.name
    )
      return candidates;
    const target = focused[0].win;
    // IPC has no owner HWND. Ignore ambiguous targets and terminal dialogs.
    if (
      target.displayState !== 'shown' ||
      target.state.type === 'minimized' ||
      target.activeDrag ||
      !target.className.trim() ||
      !target.processName.trim() ||
      !target.title.trim() ||
      /^(#32770|Dialog|Popup|tooltips_class32|SysShadow)$/i.test(
        target.className,
      ) ||
      /^(Open|Save As|Hermes HUD)$/i.test(target.title)
    )
      return candidates;
    for (const [name, visit] of this.visits) {
      const def: Definition = pads[name];
      if (!def.hideOnBlur || !visit.id || visit.workspace !== active.id)
        continue;
      const source = windows.find(
        (w) => w.workspace === active.name && w.win.id === visit.id,
      )?.win;
      if (
        !source ||
        source.state.type !== 'floating' ||
        source.displayState !== 'shown' ||
        source.activeDrag
      )
        continue;
      if (
        source.processName.toLowerCase() !== def.process.toLowerCase() ||
        source.className !== 'CASCADIA_HOSTING_WINDOW_CLASS'
      )
        continue;
      if (source.hasFocus) visit.armed = true;
      else if (
        visit.armed &&
        target.processName.toLowerCase() !== source.processName.toLowerCase()
      )
        candidates.push({ id: source.id, target: target.id });
    }
    return candidates;
  }

  minimized(id: string, reason: 'workspace' | 'blur' = 'workspace') {
    for (const [name, visit] of this.visits) {
      if (visit.id !== id) continue;
      if (reason === 'workspace' && visit.previous)
        this.returns.set(visit.workspace, { id, previous: visit.previous });
      this.visits.delete(name);
    }
  }

  // Consume once on return, never while the user is on another workspace.
  resume(data: Snapshot) {
    if (!this.returns.size) return;
    const view = inspect(data);
    for (const workspace of this.returns.keys())
      if (!data.workspaces.some((ws) => ws.id === workspace))
        this.returns.delete(workspace);
    const { active } = view;
    const pending = this.returns.get(active.id);
    if (!pending || !active.isDisplayed) return;
    this.returns.delete(active.id);
    return this.restore(view, pending.id, pending.previous);
  }

  pending(name: Pad) {
    return this.visits.has(name) && !this.visits.get(name)?.id;
  }

  hide(name: Pad, id: string, data: Snapshot) {
    const visit = this.visits.get(name);
    this.visits.delete(name);
    if (visit?.id !== id || !visit.previous) return;
    const view = inspect(data);
    if (view.active.id !== visit.workspace || !view.active.isDisplayed) return;
    return this.restore(view, id, visit.previous);
  }

  private restore(
    { active, windows }: ReturnType<typeof inspect>,
    id: string,
    previous: string,
  ) {
    const local = windows
      .filter((w) => w.workspace === active.name)
      .map((w) => w.win);
    if (!local.some((w) => w.id === id && w.state.type === 'minimized')) return;
    // IPC does not distinguish a user selection from GlazeWM's fallback.
    if (local.some((w) => w.hasFocus && w.id !== id)) return;
    const target = local.find((w) => w.id === previous);
    if (target && target.state.type !== 'minimized' && !target.activeDrag)
      return `command focus --container-id ${target.id}`;
  }
}
