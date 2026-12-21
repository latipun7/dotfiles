import { createSwitcher } from './switcher.mts';
import { promisify } from 'node:util';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  TerminalVisits,
  switcherTargets,
  termPlacement,
  reconcileVisibility,
  decide,
  findPad,
  hidePad,
  launchProblem,
  pads,
  type Pad,
  type Snapshot,
  type Window,
} from './scratchpads.mts';

const names = Object.keys(pads) as Pad[];
const subscription =
  'sub -e binding_modes_changed application_exiting window_managed focus_changed';
const query = 'query workspaces';
const mode = process.argv[2];
if (mode === '--restore-switcher') {
  console.log('Restored terminal windows:', createSwitcher().restoreAll());
  process.exit(0);
}
if (!['--daemon', '--check', '--dry-run'].includes(mode)) {
  console.error(
    'Usage: node scratchpad.mts --check | --dry-run | --daemon | --restore-switcher',
  );
  process.exit(2);
}

// A named pipe is only a process lock. Never accept commands from it.
async function lock() {
  const server = createServer((socket) => socket.destroy());
  const pipe = String.raw`\\.\pipe\glzr-scratchpad-${process.env.USERNAME}`;
  try {
    server.listen(pipe);
    await once(server, 'listening');
    return server;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EADDRINUSE') process.exit(0);
    throw err;
  }
}

const remembered = new Map<Pad, string>();
const launching = new Map<Pad, number>();

const run = promisify(execFile);
async function listDistributions() {
  const { stdout } = await run('wsl.exe', ['--list', '--quiet'], {
    encoding: 'buffer',
    windowsHide: true,
    timeout: 2500,
  });
  return stdout;
}

async function launch(name: Pad) {
  if ((launching.get(name) ?? 0) > performance.now()) return;
  const [file, ...args] = pads[name].launch;
  // Only the daemon runs hidden. SW_HIDE also hides Windows Terminal from GlazeWM.
  const child = spawn(file, args, { stdio: 'ignore', windowsHide: false });
  await once(child, 'spawn');
  child.unref();
  // Don't poll or block other pads while an app starts. A successful match
  // clears this guard early; an app that never appears can be retried later.
  launching.set(name, performance.now() + 10_000);
}

function remember(name: Pad, id: string) {
  remembered.set(name, id);
  launching.delete(name);
}

type WmEvent = {
  eventType: string;
  focusedContainer?: { type: string; processName?: string };
  newBindingModes?: { name: string }[];
};
type Request = <T>(message: string) => Promise<T>;

async function toggle(
  name: Pad,
  send: Request,
  visits: TerminalVisits,
  current: () => boolean,
  prepareArch: () => void,
  focusStable: () => boolean,
  switcher?: ReturnType<typeof createSwitcher>,
) {
  const start = performance.now();
  const before = await send<Snapshot>(query);
  // After a workspace move GlazeWM can keep a visible host in "showing".
  if (name === 'term' && switcher)
    reconcileVisibility(before, switcher.isUncloaked);
  const result = decide(name, before, remembered.get(name));
  if (result.id) remember(name, result.id);
  if (mode === '--daemon') {
    if (result.action === 'launch') {
      if ((launching.get(name) ?? 0) > performance.now()) return;
      if (name === 'arch') return prepareArch();
      await launch(name);
      visits.show(name, before);
      return;
    }
    const term =
      name === 'term' && switcher
        ? termPlacement(before, result.id)
        : undefined;
    if (result.action === 'show') {
      if (
        switcher &&
        term?.minimized &&
        (await switcher.placeTerm(term.handle, term.owner, focusStable, () =>
          send(`command focus --container-id ${result.id}`),
        ))
      ) {
        visits.show(name, before, result.id);
        // The native path preserves rcNormalPosition. Only IPC toggle needs
        // delayed frame correction, which would reintroduce visible resizing.
        return;
      }
      for (const command of result.commands) await send(command);
      visits.show(name, before, result.id);
      return result.frame;
    }
    await hidePad(
      result.id,
      { name, snapshot: () => send<Snapshot>(query) },
      visits,
      send,
      current,
      switcher && term
        ? () => switcher.placeTerm(term.handle, term.owner, focusStable)
        : undefined,
    );
  } else {
    console.log(
      name,
      result.action,
      `${result.action === 'hide' ? 1 : result.commands.length} commands`,
      `${(performance.now() - start).toFixed(2)} ms`,
    );
  }
}

async function check(send: Request) {
  const data = await send<Snapshot>(query);
  for (const name of names) {
    const { action } = decide(name, data);
    const problem =
      action === 'launch' && (await launchProblem(name, listDistributions));
    console.log(name, problem ? `blocked: ${problem}` : action);
  }
  const times: number[] = [];
  for (let i = 0; i < 50; i++) {
    const start = performance.now();
    decide('term', await send<Snapshot>(query));
    times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  console.log(
    `query + decision n=${times.length} median=${((times[24] + times[25]) / 2).toFixed(2)} ms p95=${times[47].toFixed(2)} ms`,
  );
}

let stopping = false;
let retries = 0;

async function session() {
  const socket = new WebSocket('ws://127.0.0.1:6123');
  const disconnected = Promise.withResolvers<void>();
  let pending:
    | {
        message: string;
        resolve: (data: unknown) => void;
        reject: (err: Error) => void;
      }
    | undefined;
  let subscriptionId: string | undefined;
  let queue = Promise.resolve();
  const visits = new TerminalVisits();
  let switcher: ReturnType<typeof createSwitcher> | undefined;
  async function visibilitySnapshot() {
    const data = await send<Snapshot>(query);
    if (switcher) reconcileVisibility(data, switcher.isUncloaked);
    return data;
  }
  let focusVersion = 0;
  let terminalFocused = false;
  let checking = false;
  const pressed = new Map<Pad, number>();
  function disconnect() {
    pending?.reject(Error('GlazeWM disconnected'));
    disconnected.resolve();
    socket.close();
  }
  socket.onclose = socket.onerror = disconnect;

  // GlazeWM echoes the request text, not a unique request ID. Serialize
  // whole toggles and discard the connection after a missing response.
  async function send<T>(message: string): Promise<T> {
    if (socket.readyState !== WebSocket.OPEN || pending)
      throw Error('IPC unavailable');
    const response = Promise.withResolvers<unknown>();
    pending = { message, resolve: response.resolve, reject: response.reject };
    const timeout = setTimeout(disconnect, 2500);
    try {
      socket.send(message);
      return (await response.promise) as T;
    } finally {
      clearTimeout(timeout);
      pending = undefined;
    }
  }

  // WT's visible frame can shrink *after* the restore acknowledgement.
  // A fast hide can interrupt the correction: keep the intended frame until
  // confirmed stable, rather than adopting the smaller frame next time.
  type Frame = Pick<Window, 'id' | 'width' | 'height' | 'x' | 'y'>;
  const unsettled = new Map<Pad, Frame>();
  let generation = 0;
  const delays = [32, 48, 72, 48, 112];
  function checkFrame(name: Pad, frame: Frame, token: number, attempt = 0) {
    setTimeout(() => {
      if (token !== generation || socket.readyState !== WebSocket.OPEN) return;
      queue = queue
        .then(async () => {
          if (token !== generation) return;
          const { focused } = await send<{ focused: Window }>('query focused');
          if (
            token !== generation ||
            focused.id !== frame.id ||
            focused.state.type !== 'floating' ||
            focused.activeDrag ||
            focused.width !== frame.width ||
            focused.x !== frame.x
          )
            return;
          // Bound corrections to frame and taskbar drift, not large manual changes.
          const loss = frame.height - focused.height;
          const shift = focused.y - frame.y;
          if (loss < 0 || loss > 32 || Math.abs(shift) > 96) return;
          const subject = `command --id ${frame.id}`;
          if (loss && Number.isSafeInteger(frame.height)) {
            await send(`${subject} size --height ${frame.height}px`);
          }
          if (shift && token === generation && Number.isSafeInteger(frame.y)) {
            await send(`${subject} position --y-pos=${frame.y}`);
          }
          if (attempt + 1 < delays.length)
            checkFrame(name, frame, token, attempt + 1);
          else if (!loss && !shift) unsettled.delete(name);
        })
        .catch(console.error);
    }, delays[attempt]);
  }

  // Collapse bursts, but recheck if focus changes during a snapshot.
  function checkWorkspace() {
    if (mode !== '--daemon' || checking) return;
    checking = true;
    queue = queue
      .then(async () => {
        checking = false;
        if (!switcher && !visits.watching && !terminalFocused) return;
        const version = focusVersion;
        const token = generation;
        const snapshot = await visibilitySnapshot();
        if (version !== focusVersion) return;
        const current = () => version === focusVersion && token === generation;
        switcher?.sync(switcherTargets(snapshot));
        if (terminalFocused) {
          const restored = visits.reactivate(snapshot, remembered);
          if (restored) remember(restored.name, restored.id);
        }
        const restore = visits.resume(snapshot);
        if (restore && token === generation) await send(restore);
        for (const id of visits.leave(snapshot)) {
          await hidePad(
            id,
            'workspace',
            visits,
            send,
            () => version === focusVersion,
          );
        }
        if (restore || !current()) return;
        // Confirm the same source and target before acting. A new focus event
        // queues its own check, so never replay a stale blur after a shortcut.
        const candidates = visits.blur(snapshot);
        if (!candidates.length) return;
        const latest = await visibilitySnapshot();
        if (!current()) return;
        const confirmed = visits.blur(latest);
        for (const { id, target } of candidates) {
          if (!current()) return;
          if (!confirmed.some((c) => c.id === id && c.target === target))
            continue;
          const term = termPlacement(latest, id);
          const native = switcher;
          await hidePad(
            id,
            'blur',
            visits,
            send,
            current,
            native && term
              ? () => native.placeTerm(term.handle, term.owner, current)
              : undefined,
          );
        }
      })
      .catch(console.error);
  }

  // WSL startup can be slow. Never hold the IPC queue while probing it.
  let archProbe: ReturnType<typeof launchProblem> | undefined;
  function prepareArch(token: number) {
    const version = focusVersion;
    const current = () =>
      token === generation &&
      version === focusVersion &&
      socket.readyState === WebSocket.OPEN;
    archProbe ??= launchProblem('arch', listDistributions).finally(() => {
      archProbe = undefined;
    });
    void archProbe.then((problem) => {
      if (!current()) return;
      if (problem) return console.warn(`arch blocked: ${problem}`);
      queue = queue
        .then(async () => {
          if (!current()) return;
          const before = await send<Snapshot>(query);
          if (!current() || findPad('arch', before, remembered.get('arch')))
            return;
          await launch('arch');
          visits.show('arch', before);
        })
        .catch(console.error);
    });
  }

  function event(data: WmEvent) {
    if (data.eventType === 'application_exiting') {
      stopping = true;
      disconnect();
    } else if (data.eventType === 'focus_changed') {
      const version = ++focusVersion;
      // GlazeWM may still report "showing" during focus_changed.
      if (switcher)
        setTimeout(() => {
          if (focusVersion === version && socket.readyState === WebSocket.OPEN)
            checkWorkspace();
        }, 120);
      terminalFocused =
        data.focusedContainer?.type === 'window' &&
        data.focusedContainer.processName?.toLowerCase() === 'windowsterminal';
      checkWorkspace();
    } else if (data.eventType === 'binding_modes_changed') {
      const name = names.find(
        (n) => data.newBindingModes?.[0]?.name === `sp-${n}`,
      );
      if (!name || mode === '--check') return;
      const now = performance.now();
      const previous = pressed.get(name) ?? -Infinity;
      pressed.set(name, now);
      if (now - previous < 180) return;
      const token = ++generation;
      queue = queue
        .then(async () => {
          // Serialize accepted manual toggles. A later key expires the return
          // focus, not this operation. A real focus change invalidates placement.
          const version = focusVersion;
          const current = await toggle(
            name,
            send,
            visits,
            () => token === generation,
            () => prepareArch(token),
            () =>
              version === focusVersion && socket.readyState === WebSocket.OPEN,
            switcher,
          );
          if (visits.watching) checkWorkspace();
          if (!current) return;
          const prior = unsettled.get(name);
          const frame =
            prior &&
            prior.id === current.id &&
            prior.width === current.width &&
            prior.x === current.x &&
            Math.abs(prior.y - current.y) <= 96 &&
            current.height <= prior.height &&
            prior.height - current.height <= 32
              ? prior
              : current;
          unsettled.set(name, frame);
          checkFrame(name, frame, token);
        })
        .catch(console.error);
    } else if (data.eventType === 'window_managed' && launching.size) {
      queue = queue
        .then(async () => {
          // The duplicate-launch deadline is not a window discovery deadline.
          for (const [name, deadline] of launching)
            if (performance.now() > deadline && !visits.pending(name))
              launching.delete(name);
          if (!launching.size) return;
          const snapshot = await visibilitySnapshot();
          switcher?.sync(switcherTargets(snapshot));
          for (const name of launching.keys()) {
            const id = findPad(name, snapshot);
            if (id) {
              remember(name, id);
              visits.managed(name, id);
              checkWorkspace();
            }
          }
        })
        .catch(console.error);
    }
  }

  socket.onmessage = ({ data }) => {
    try {
      const msg = JSON.parse(data);
      if (
        msg.messageType === 'event_subscription' &&
        msg.subscriptionId === subscriptionId
      ) {
        if (msg.success !== true || msg.error) return disconnect();
        event(msg.data);
      } else if (
        msg.messageType === 'client_response' &&
        pending?.message === msg.clientMessage &&
        pending
      ) {
        if (msg.success !== true || msg.error)
          pending.reject(Error('GlazeWM rejected request: ' + pending.message));
        else pending.resolve(msg.data);
      }
    } catch {
      disconnect();
    }
  };
  const timer = setTimeout(disconnect, 3000);
  try {
    await Promise.race([once(socket, 'open'), disconnected.promise]);
    clearTimeout(timer);
    subscriptionId = (await send<{ subscriptionId: string }>(subscription))
      .subscriptionId;
    if (!subscriptionId) throw Error('Missing subscription ID');
    retries = 0;
    if (mode === '--check') return await check(send);
    if (mode === '--daemon' && process.platform === 'win32') {
      try {
        switcher = createSwitcher();
        // A terminal may already own focus when the listener reconnects.
        terminalFocused = true;
        checkWorkspace();
      } catch {
        console.warn(
          'Native switcher exclusion unavailable; keeping normal Windows behavior.',
        );
      }
    }
    console.log('Scratchpad ready:', mode);
    await disconnected.promise;
  } finally {
    clearTimeout(timer);
    socket.close();
    switcher?.release();
  }
}

const instance = mode === '--daemon' ? await lock() : undefined;
try {
  if (mode === '--check') await session();
  else
    while (!stopping) {
      try {
        await session();
      } catch (err) {
        console.error(err);
      }
      if (stopping) break;
      if (++retries > 12)
        throw Error('GlazeWM unavailable; reload its config to restart');
      await sleep(Math.min(250 * 2 ** (retries - 1), 5000));
    }
} finally {
  instance?.close();
}
