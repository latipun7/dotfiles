// Stable scratchpad names are shared with the binding modes in config.yaml.
type Definition = {
  process: string;
  launch: string[];
  title?: RegExp;
  exclude?: RegExp;
};

const terminal = (name: string, ...profile: string[]): Definition => ({
  process: 'WindowsTerminal',
  title: new RegExp(`^scratch-${name}(?:$|\\s)`),
  launch: [
    'wt.exe',
    '-w',
    'new',
    'new-tab',
    ...profile,
    '--title',
    `scratch-${name}`,
    '--suppressApplicationTitle',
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
  arch: terminal('arch', '-p', 'Arch'),
} satisfies Record<string, Definition>;

export type Pad = keyof typeof pads;

export type Window = {
  id: string;
  type: 'window';
  hasFocus: boolean;
  height: number;
  width: number;
  x: number;
  y: number;
  activeDrag?: unknown;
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
};
export type Snapshot = { workspaces: Workspace[] };

// Never interpret a failed or incomplete query as an empty desktop.
export function decide(name: Pad, data: Snapshot, knownId?: string) {
  const def: Definition = pads[name];
  const active = data.workspaces.filter((ws) => ws.hasFocus === true);
  if (
    active.length !== 1 ||
    typeof active[0].name !== 'string' ||
    !/^\d+$/.test(active[0].name)
  ) {
    throw Error('Invalid focused workspace');
  }
  const destination = active[0].name;
  const matches: { win: Window; workspace: string }[] = [];
  function visit(node: Window | Container, workspace: string) {
    if ('children' in node) {
      if (node.type === 'window' || !Array.isArray(node.children))
        throw Error('Invalid container');
      for (const child of node.children) visit(child, workspace);
      return;
    }
    if (node.type !== 'window' || typeof node.processName !== 'string')
      throw Error('Invalid window');
    if (node.processName.toLowerCase() !== def.process.toLowerCase()) return;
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
    if (
      /^(#32770|Discord Updater)$/i.test(node.className) ||
      /^(Open|Save As)$/i.test(node.title) ||
      def.exclude?.test(node.title)
    )
      return;
    if (
      def.title &&
      (node.className !== 'CASCADIA_HOSTING_WINDOW_CLASS' ||
        (node.id !== knownId && !def.title.test(node.title)))
    )
      return;
    matches.push({ win: node, workspace });
  }
  for (const ws of data.workspaces) {
    if (
      ws.type !== 'workspace' ||
      typeof ws.name !== 'string' ||
      typeof ws.hasFocus !== 'boolean'
    ) {
      throw Error('Invalid workspace');
    }
    visit(ws, ws.name);
  }
  const target =
    matches.find((m) => m.win.id === knownId) ??
    matches.find((m) => m.win.hasFocus) ??
    matches.find((m) => m.workspace === destination) ??
    matches[0];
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
      commands: [`${subject} set-minimized`],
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
    source?.parentId === active[0].parentId
      ? { id, width: win.width, height: win.height, x: win.x, y: win.y }
      : undefined;
  return { action: 'show' as const, id, commands, frame };
}
