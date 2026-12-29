// node tests/grid_patches.mjs work/run_web work/seasons/run_web work/seasons/grid
import assert from 'node:assert/strict';
import {readFile, glob} from 'node:fs/promises';
import {inflateSync} from 'node:zlib';
import {upgrade} from '../web/grid.mjs';

const [, , source, preview, grid] = process.argv;
globalThis.fetch = async path => new Response(await readFile(grid + path.slice('/grid'.length)));

function unpack(data) {
  const count = data.readUInt32LE(16);
  const base = 24 + 256 * count;
  const files = new Map();
  let end = base;
  for (let i = 0; i < count; i++) {
    const row = 24 + 256 * i;
    const name = data.toString('latin1', row + 20, data.indexOf(0, row + 20));
    const start = base + data.readUInt32LE(row + 4);
    assert.equal(start, end);
    end += data.readUInt32LE(row + 12);
    const raw = inflateSync(data.subarray(start, end));
    assert.equal(raw.length, data.readUInt32LE(row + 8));
    files.set(name, raw);
  }
  assert.equal(end, data.length);
  return files;
}

const mod = new Blob(['different archive']);
assert.equal(await upgrade(mod), mod);
let count = 0, scenes = 0;
const patterns = ['SeasonData/Vehicles/*/*/TEAM.MAS', 'SeasonData/Vehicles/cmaps.mas', 'SeasonData/Circuits/**/*'];
for await (const path of glob(patterns, {cwd: source})) {
  if (!/\.(mas|scn)$/i.test(path)) continue;
  const original = await readFile(source + '/' + path);
  const expected = await readFile(preview + '/' + path);
  if (original.equals(expected)) continue;
  const result = await upgrade(new Blob([original]));
  const actual = Buffer.from(await result.arrayBuffer());
  if (/\.scn$/i.test(path)) {
    assert(actual.equals(expected), path);
    scenes++;
    continue;
  }
  assert.equal(actual.readUInt32LE(20) - actual.length, expected.readUInt32LE(20) - expected.length);
  const files = unpack(actual);
  const target = unpack(expected);
  assert.deepEqual([...files.keys()], [...target.keys()]);
  for (const [name, bytes] of files) assert(bytes.equals(target.get(name)), path + ' ' + name);
  count++;
}
assert.equal(count, 63);
assert.equal(scenes, 32);
console.log(source, count, 'archives and', scenes, 'scenes match the preview');
