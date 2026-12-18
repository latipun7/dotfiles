// Keep the configured numeric order, not the monitor's focus order.
const regular = ['1', '2', '3', '4', '5'];

type Workspace = {
  type: string;
  id: string;
  name: string;
  hasFocus: boolean;
};
type Monitor = { children: Workspace[]; childFocusOrder: string[] };

// Read a fresh `query monitors` result. Never fall back to native cycling:
// it can reveal the parking workspace even if it has no direct binding.
export function navigationTarget(
  data: { monitors: Monitor[] },
  direction: 'next' | 'prev' | 'recent',
): string | undefined {
  const workspaces = data.monitors.flatMap((monitor) => monitor.children);
  const names = new Set<string>();
  const byId = new Map<string, string>();
  for (const ws of workspaces) {
    if (
      ws.type !== 'workspace' ||
      !ws.id ||
      byId.has(ws.id) ||
      names.has(ws.name) ||
      typeof ws.hasFocus !== 'boolean' ||
      (!regular.includes(ws.name) && ws.name !== 'scratchpad')
    )
      return;
    names.add(ws.name);
    byId.set(ws.id, ws.name);
  }
  const focused = workspaces.filter((ws) => ws.hasFocus);
  if (focused.length !== 1) return;
  if (direction === 'recent') {
    // Monitor-local focus history cannot reconstruct global recency.
    if (data.monitors.length !== 1) return;
    const order = data.monitors[0].childFocusOrder;
    if (
      !Array.isArray(order) ||
      order[0] !== focused[0].id ||
      order.length !== byId.size ||
      new Set(order).size !== order.length ||
      order.some((id) => !byId.has(id))
    )
      return;
    return order
      .slice(1)
      .map((id) => byId.get(id))
      .find((name) => name !== 'scratchpad');
  }
  const active = regular.filter((name) => names.has(name));
  const index = active.indexOf(focused[0].name);
  if (active.length < 2 || index < 0) return;
  const step = direction === 'next' ? 1 : -1;
  return active[(index + step + active.length) % active.length];
}
