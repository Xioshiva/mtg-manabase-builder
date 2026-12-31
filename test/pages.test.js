// The pages' own scripts only run in a browser, so nothing else here would notice a typo in them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const dir = fileURLToPath(new URL('../public/', import.meta.url));
const scripts = readdirSync(dir).filter((f) => f.endsWith('.js'));

test('every page script parses', () => {
  assert.ok(scripts.includes('app.js') && scripts.includes('tune.js'));
  for (const f of scripts) {
    const { status, stderr } = spawnSync(process.execPath, ['--check', dir + f], { encoding: 'utf8' });
    assert.equal(status, 0, `${f}: ${stderr}`);
  }
});

test('the page scripts only import what the other files export', async () => {
  for (const f of scripts) {
    for (const [, names, from] of readFileSync(dir + f, 'utf8').matchAll(/import \{([^}]+)\} from '(\.\/lib\/[^']+)'/g)) {
      const lib = await import(new URL(from, new URL('../public/', import.meta.url)));
      for (const n of names.split(',').map((x) => x.trim().split(' as ')[0]).filter(Boolean)) assert.ok(n in lib, `${f} imports ${n} from ${from}`);
    }
  }
});
