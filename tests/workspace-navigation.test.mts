import assert from 'node:assert/strict';
import test from 'node:test';
import { navigationTarget } from '../home/dot_glzr/glazewm/scripts/workspace-navigation.mts';

function desktop(current = '5', recent = ['scratchpad', '3', '1']) {
  const names = [current, ...recent];
  return {
    monitors: [
      {
        children: names.map((name) => ({
          type: 'workspace',
          name,
          id: `ws-${name}`,
          hasFocus: name === current,
        })),
        childFocusOrder: names.map((name) => `ws-${name}`),
      },
    ],
  };
}

test('cycle only active numbered workspaces, skipping storage and gaps', () => {
  assert.equal(navigationTarget(desktop(), 'next'), '1');
  assert.equal(navigationTarget(desktop(), 'prev'), '3');
  assert.equal(
    navigationTarget(desktop('1', ['3', 'scratchpad', '5']), 'prev'),
    '5',
  );
});

test('recent follows focus order, not child order, skipping storage', () => {
  const data = desktop();
  data.monitors[0].children.reverse();
  assert.equal(navigationTarget(data, 'recent'), '3');
  assert.equal(
    navigationTarget(desktop('scratchpad', ['2', '1']), 'recent'),
    '2',
  );
});

test('no alternative or conflicting focus must not change workspaces', () => {
  const data = desktop('1', ['scratchpad']);
  for (const direction of ['next', 'prev', 'recent'] as const)
    assert.equal(navigationTarget(data, direction), undefined);
  const bad = desktop();
  bad.monitors[0].children[1].hasFocus = true;
  assert.equal(navigationTarget(bad, 'next'), undefined);
  assert.equal(navigationTarget(desktop('1', ['2', '2']), 'prev'), undefined);
});

test('recent rejects stale history and ambiguous multi-monitor order', () => {
  const data = desktop();
  data.monitors[0].childFocusOrder[1] = 'stale';
  assert.equal(navigationTarget(data, 'recent'), undefined);
  const dual = desktop();
  dual.monitors.push({ children: [], childFocusOrder: [] });
  assert.equal(navigationTarget(dual, 'recent'), undefined);
});
