import assert from 'node:assert/strict';
import test from 'node:test';
import {
  TerminalVisits,
  switcherTargets,
  reconcileVisibility,
  launchProblem,
  pads,
  findPad,
  hidePad,
  decide,
  type Window,
} from '../home/dot_glzr/glazewm/scripts/scratchpads.mts';

function window(n: number, hasFocus = false, state = 'tiling'): Window {
  return {
    type: 'window',
    displayState: 'shown',
    id: `00000000-0000-0000-0000-00000000000${n}`,
    processName: n < 3 ? 'WindowsTerminal' : 'Editor',
    className: n < 3 ? 'CASCADIA_HOSTING_WINDOW_CLASS' : 'Main',
    title: n === 1 ? 'scratch-term' : n === 2 ? 'scratch-arch-wsl' : 'Notes',
    hasFocus,
    state: { type: state },
    x: 0,
    y: 0,
    width: 800,
    height: 600,
  };
}
test('never restore a legacy CMD fallback as Arch', () => {
  const cmd = { ...window(2, false, 'minimized'), title: 'scratch-arch' };
  assert.equal(decide('arch', desktop(cmd)).action, 'launch');
});

test('Arch requires a successful exact distribution match', async () => {
  const list = async () => Buffer.from('ArchLinux\r\nUbuntu\r\n', 'utf16le');
  assert.match((await launchProblem('arch', list)) ?? '', /not registered/);
  const failed = async () => {
    throw Error('timeout');
  };
  assert.match((await launchProblem('arch', failed)) ?? '', /unavailable/);
  for (const encoding of ['utf16le', 'utf8'] as const) {
    const ok = async () => Buffer.from('\uFEFFArch\r\nUbuntu\r\n', encoding);
    assert.equal(await launchProblem('arch', ok), undefined);
  }
  assert.deepEqual(pads.arch.launch.slice(-3), ['wsl.exe', '-d', 'Arch']);
  assert.equal(await launchProblem('term', failed), undefined);
});

const editor = window(3, true);
const term = window(1, true, 'floating');
const hidden = window(1, false, 'minimized');
function desktop(...windows: Window[]) {
  return {
    workspaces: [
      {
        type: 'workspace',
        id: 'first',
        name: '1',
        parentId: 'left',
        hasFocus: true,
        isDisplayed: true,
        children: [{ type: 'split', children: windows }],
      },
    ],
  };
}

test('discovery and toggle prefer a known renamed host over a focused duplicate', () => {
  const other = { ...window(2, true, 'floating'), title: term.title };
  const data = desktop(other, { ...hidden, title: 'Shell' });
  assert.equal(findPad('term', data, term.id), term.id);
  assert.equal(decide('term', data, term.id).id, term.id);
  assert.equal(
    findPad('term', desktop({ ...term, className: '#32770' }), term.id),
    undefined,
  );
});

test('a rejected workspace hide is retryable; only success schedules a return', async () => {
  const visits = new TerminalVisits();
  visits.show('term', desktop(editor, hidden), term.id);
  const sent: string[] = [];
  const hide = () =>
    hidePad(
      term.id,
      'workspace',
      visits,
      async (message) => {
        sent.push(message);
        if (sent.length === 1) throw Error('rejected');
      },
      () => true,
    );
  await assert.rejects(hide(), /rejected/);
  assert.deepEqual(visits.leave(away()), [term.id]);
  await hide();
  assert.deepEqual(
    sent,
    Array(2).fill(`command --id ${term.id} set-minimized`),
  );
  assert.equal(
    visits.resume(desktop(window(3), hidden)),
    `command focus --container-id ${editor.id}`,
  );
});

test('stale workspace hide keeps the visit without sending a command', async () => {
  const visits = new TerminalVisits();
  visits.show('term', desktop(editor, hidden), term.id);
  await hidePad(
    term.id,
    'workspace',
    visits,
    async () => assert.fail('stale workspace request'),
    () => false,
  );
  assert.deepEqual(visits.leave(away()), [term.id]);
});

test('manual hide confirms minimization before restoring vacant focus', async () => {
  const visits = new TerminalVisits();
  visits.show('term', desktop(editor, hidden), term.id);
  const result = decide('term', desktop(term, window(3)), term.id);
  if (result.action !== 'hide') throw Error('Expected a manual hide');
  const sent: string[] = [];
  await hidePad(
    result.id,
    {
      name: 'term',
      snapshot: async () => {
        sent.push('query workspaces');
        return desktop(window(3), hidden);
      },
    },
    visits,
    async (message) => sent.push(message),
    () => true,
  );
  assert.deepEqual(sent, [
    `command --id ${term.id} set-minimized`,
    'query workspaces',
    `command focus --container-id ${editor.id}`,
  ]);
  assert.equal(visits.watching, false);
});

test('a queued manual toggle still hides but a newer shortcut cancels focus restoration', async () => {
  const visits = new TerminalVisits();
  visits.show('term', desktop(editor, hidden), term.id);
  const sent: string[] = [];
  await hidePad(
    term.id,
    { name: 'term', snapshot: async () => desktop(window(3), hidden) },
    visits,
    async (message) => sent.push(message),
    () => false,
  );
  assert.deepEqual(sent, [`command --id ${term.id} set-minimized`]);
  assert.equal(visits.watching, false);
});

test('blur skips stale requests and never schedules a focus return', async () => {
  const visits = new TerminalVisits();
  visits.show('term', desktop(editor, hidden), term.id);
  const sent: string[] = [];
  const send = async (message: string) => sent.push(message);
  await hidePad(term.id, 'blur', visits, send, () => false);
  assert.deepEqual(sent, []);
  assert.equal(visits.tracks('term', term.id), true);
  await hidePad(term.id, 'blur', visits, send, () => true);
  assert.deepEqual(sent, [`command --id ${term.id} set-minimized`]);
  assert.equal(visits.watching, false);
});

test('manual hide restores the previous window when focus is vacant', () => {
  const visits = new TerminalVisits();
  visits.show('term', desktop(editor, hidden), term.id);
  assert.equal(
    visits.hide('term', term.id, desktop(window(3), hidden)),
    `command focus --container-id ${editor.id}`,
  );
});
function away(displayed = false) {
  const source = desktop(term, window(3)).workspaces[0];
  return {
    workspaces: [
      {
        ...source,
        hasFocus: false,
        isDisplayed: displayed,
        children: [
          {
            type: 'split',
            children: [window(1, false, 'floating'), window(3)],
          },
        ],
      },
      { ...desktop(window(4, true)).workspaces[0], id: 'second', name: '2' },
    ],
  };
}

test('only minimize the tracked terminal when its workspace stops being displayed', () => {
  const visits = new TerminalVisits();
  visits.show('term', desktop(editor, hidden), term.id);
  assert.deepEqual(visits.leave(away(true)), []);
  assert.deepEqual(visits.leave(away()), [term.id]);
  assert.equal(visits.tracks('term', term.id), true);
  visits.minimized(term.id);
  assert.deepEqual(visits.leave(away()), []);
});

test('return directly from Zen after auto-hide without summoning Nu again', () => {
  const visits = new TerminalVisits();
  const hermes = {
    ...editor,
    processName: 'Hermes Agent',
    state: { type: 'floating' },
  };
  visits.show('term', desktop(hermes, hidden), term.id);
  const zen = away();
  assert.deepEqual(visits.leave(zen), [term.id]);
  visits.minimized(term.id);
  assert.equal(visits.watching, true);
  assert.equal(visits.resume(zen), undefined);
  const back = desktop(
    { ...hermes, hasFocus: false },
    { ...hidden, hasFocus: true },
  );
  assert.equal(
    visits.resume(back),
    `command focus --container-id ${hermes.id}`,
  );
  assert.equal(visits.resume(back), undefined);
  assert.equal(visits.watching, false);
});

test('restore vacant focus only once and never override a new selection', () => {
  for (const selected of [undefined, editor, window(4, true)]) {
    const visits = new TerminalVisits();
    visits.show('term', desktop(editor, hidden), term.id);
    visits.minimized(term.id);
    const back = desktop(hidden, selected ?? window(3));
    if (selected && selected.id !== editor.id)
      back.workspaces[0].children[0].children.push(window(3));
    assert.equal(
      visits.resume(back),
      selected ? undefined : `command focus --container-id ${editor.id}`,
    );
    assert.equal(visits.resume(desktop(hidden, window(3))), undefined);
  }
});

test('summoning the same terminal elsewhere cancels the old return', () => {
  const visits = new TerminalVisits();
  visits.show('term', desktop(editor, hidden), term.id);
  visits.minimized(term.id);
  visits.show('term', away(), term.id);
  assert.equal(visits.resume(desktop(hidden, window(3))), undefined);
});

test('retain both visits on rejection and only retire acknowledged IDs', () => {
  const visits = new TerminalVisits();
  const arch = window(2, false, 'floating');
  visits.show('term', desktop(editor, hidden), term.id);
  visits.show('arch', desktop(term, arch), arch.id);
  const snapshot = away();
  snapshot.workspaces[0].children[0].children.push(arch);
  assert.equal(visits.leave(snapshot).length, 2);
  assert.equal(visits.leave(snapshot).length, 2);
  visits.minimized(term.id);
  assert.deepEqual(visits.leave(snapshot), [arch.id]);
  assert.deepEqual(visits.leave(away(true)), []);
});

for (const [reason, after] of Object.entries({
  'already restored': desktop(editor, hidden),
  'user selected another app': desktop(window(3), window(4, true), hidden),
  'previous app closed': desktop(hidden),
  'previous app minimized': desktop(window(3, false, 'minimized'), hidden),
  'workspace changed': away(),
  'terminal still visible': desktop(window(3), term),
})) {
  test(`skip focus restoration: ${reason}`, () => {
    const visits = new TerminalVisits();
    visits.show('term', desktop(editor, hidden), term.id);
    assert.equal(visits.hide('term', term.id, after), undefined);
  });
}

test('a newly managed Arch session inherits the original editor through Nu', () => {
  const visits = new TerminalVisits();
  visits.show('term', desktop(editor, hidden), term.id);
  visits.show('arch', desktop(window(3), term));
  assert.equal(visits.pending('arch'), true);
  const arch = window(2, false, 'minimized');
  visits.managed('arch', arch.id);
  assert.equal(
    visits.hide('arch', arch.id, desktop(window(3), window(1), arch)),
    `command focus --container-id ${editor.id}`,
  );
});

test('blur hides the focused terminal without scheduling a focus return', () => {
  const visits = new TerminalVisits();
  visits.show('term', desktop(editor, hidden), term.id);
  const selected = window(4, true, 'floating');
  const after = desktop(selected, { ...term, hasFocus: false });
  assert.deepEqual(visits.blur(after), []);
  assert.deepEqual(visits.blur(desktop(term, window(3))), []);
  assert.deepEqual(visits.blur(after), [{ id: term.id, target: selected.id }]);
  visits.minimized(term.id, 'blur');
  assert.equal(visits.watching, false);
  assert.equal(visits.resume(desktop(window(3), hidden)), undefined);
});

test('exclude only uniquely identified scratch terminals, never ordinary or legacy windows', () => {
  const nu = { ...hidden, handle: 101 };
  const ps = { ...term, handle: 102, id: window(5).id, title: 'PowerShell' };
  const legacy = { ...window(2), handle: 103, title: 'scratch-arch' };
  assert.deepEqual(switcherTargets(desktop(nu, ps, legacy, window(3))), [101]);
  assert.deepEqual(
    switcherTargets(desktop(nu, { ...ps, title: 'scratch-term' })),
    [],
  );
  assert.deepEqual(
    switcherTargets(desktop({ ...nu, className: '#32770' })),
    [],
  );
  assert.deepEqual(
    switcherTargets(desktop({ ...window(2), handle: 104 })),
    [104],
  );
});

test('let Windows uncloak scratchpads before excluding them from the switcher', () => {
  for (const displayState of ['hidden', 'hiding', 'showing']) {
    assert.deepEqual(
      switcherTargets(desktop({ ...hidden, handle: 101, displayState })),
      [],
    );
  }
  const snapshot = away();
  snapshot.workspaces[0].children[0].children[0].handle = 101;
  assert.deepEqual(switcherTargets(snapshot), []);
});

test('an uncloaked terminal stuck showing stays excluded and hides on blur', () => {
  const pending = { ...term, handle: 101, displayState: 'showing' };
  const minimized = desktop({
    ...pending,
    hasFocus: false,
    state: hidden.state,
  });
  reconcileVisibility(minimized, () => false);
  assert.deepEqual(switcherTargets(minimized), []);
  reconcileVisibility(minimized, () => true);
  assert.deepEqual(switcherTargets(minimized), [101]);
  const visits = new TerminalVisits();
  const focused = desktop({ ...pending });
  reconcileVisibility(focused, () => true);
  assert.ok(visits.reactivate(focused, new Map()));
  visits.blur(focused);
  const next = desktop(editor, { ...pending, hasFocus: false });
  reconcileVisibility(next, () => true);
  assert.deepEqual(visits.blur(next), [{ id: term.id, target: editor.id }]);
});

test('never promote a hidden workspace, a hiding terminal or an unrelated app', () => {
  const awaySnapshot = away();
  const source = awaySnapshot.workspaces[0].children[0].children[0];
  Object.assign(source, { handle: 101, displayState: 'showing' });
  const unexpected = () => assert.fail('unexpected native lookup');
  reconcileVisibility(awaySnapshot, unexpected);
  assert.deepEqual(switcherTargets(awaySnapshot), []);
  reconcileVisibility(
    desktop(
      { ...term, handle: 101, displayState: 'hiding' },
      { ...editor, handle: 102, displayState: 'showing' },
      { ...window(2), handle: -1, displayState: 'showing' },
    ),
    unexpected,
  );
});

test('external restoration re-arms blur after a successful auto-hide', () => {
  const visits = new TerminalVisits();
  visits.show('term', desktop(editor, hidden), term.id);
  visits.minimized(term.id, 'blur');
  const restored = { ...term, title: 'Changed title' };
  const known = new Map([['term' as const, term.id]]);
  visits.reactivate(desktop(restored), known);
  visits.blur(desktop(restored));
  const after = desktop(editor, { ...restored, hasFocus: false });
  assert.deepEqual(visits.blur(after), [{ id: term.id, target: editor.id }]);
});

test('only re-enroll an unambiguous visible terminal, preserving the active visit', () => {
  const visits = new TerminalVisits();
  const known = new Map([['term' as const, term.id]]);
  for (const candidate of [
    { ...hidden, hasFocus: true },
    { ...term, displayState: 'hidden' },
    { ...term, className: '#32770' },
    { ...term, processName: 'Other' },
  ])
    assert.equal(visits.reactivate(desktop(candidate), known), undefined);
  assert.equal(
    visits.reactivate(desktop({ ...term, title: 'PowerShell' }), new Map()),
    undefined,
  );
  assert.equal(visits.reactivate(desktop(term, editor), known), undefined);
  assert.equal(visits.watching, false);
  visits.show('term', desktop(editor, hidden), term.id);
  visits.reactivate(desktop(term), known);
  assert.equal(
    visits.hide('term', term.id, desktop(window(3), hidden)),
    `command focus --container-id ${editor.id}`,
  );
  assert.deepEqual(visits.reactivate(desktop(term), new Map()), {
    name: 'term',
    id: term.id,
  });
});

test('ignore dialogs, terminal switches and ambiguous focus after launch', () => {
  const visits = new TerminalVisits();
  const arch = window(2, true, 'floating');
  visits.show('arch', desktop(editor));
  visits.managed('arch', arch.id);
  const idle = { ...arch, hasFocus: false };
  assert.deepEqual(visits.blur(desktop(editor, idle)), []);
  visits.blur(desktop(arch));
  for (const target of [
    term,
    { ...editor, className: '#32770' },
    { ...editor, title: 'Save As' },
    { ...editor, processName: 'WindowsTerminal' },
    { ...editor, className: '' },
    { ...editor, displayState: 'showing' },
    { ...editor, activeDrag: {} },
    window(3, true, 'minimized'),
    window(3),
  ])
    assert.deepEqual(visits.blur(desktop(target, idle)), []);
  assert.deepEqual(visits.blur(desktop(editor, window(4, true), idle)), []);
  assert.deepEqual(
    visits.blur(desktop(editor, { ...idle, activeDrag: {} })),
    [],
  );
  assert.deepEqual(
    visits.blur(desktop(editor, { ...idle, className: 'Dialog' })),
    [],
  );
  assert.deepEqual(visits.blur(away(true)), []);
  assert.deepEqual(visits.blur(desktop(editor, idle)), [
    { id: arch.id, target: editor.id },
  ]);
});

test('workspace leave ignores local blur, other apps and a new connection', () => {
  const visits = new TerminalVisits();
  visits.show('chat', desktop(editor), editor.id);
  assert.equal(visits.watching, false);
  visits.show('term', desktop(editor, hidden), term.id);
  assert.deepEqual(
    visits.leave(desktop(editor, window(1, false, 'floating'))),
    [],
  );
  assert.deepEqual(new TerminalVisits().leave(away()), []);
});

test('a vanished terminal is not replaced by another matching title', () => {
  const visits = new TerminalVisits();
  visits.show('term', desktop(editor, hidden), term.id);
  const snapshot = away();
  snapshot.workspaces[0].children[0].children[0].id = window(5).id;
  assert.deepEqual(visits.leave(snapshot), []);
});

test('move before focus and restore the same terminal after a title change', () => {
  const snapshot = away();
  snapshot.workspaces[0].children[0].children[0] = {
    ...hidden,
    title: 'Shell',
  };
  assert.deepEqual(decide('term', snapshot, term.id).commands, [
    `command --id ${term.id} move --workspace 2`,
    `command focus --container-id ${term.id}`,
    `command --id ${term.id} toggle-minimized`,
  ]);
});

test('reject incomplete snapshots before issuing a focus command', () => {
  const visits = new TerminalVisits();
  visits.show('term', desktop(editor, hidden), term.id);
  assert.throws(() =>
    visits.hide(
      'term',
      term.id,
      desktop(hidden, { ...window(3), id: 'invalid' }),
    ),
  );
});
