// Apply graphics deltas in memory. Nothing from the player's installation leaves this worker.
let manifest;

async function sha256(data) {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

async function inflate(data) {
  const stream = data.stream().pipeThrough(new DecompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function upgrade(file) {
  const source = await file.arrayBuffer();
  manifest ??= fetch('/grid/index.json', {signal: AbortSignal.timeout(5000)}).then(r => r.json());
  const digest = (await manifest)[await sha256(source)];
  if (!digest) return file;
  // Scene edits only blank the camera-facing flag on the replacement trees.
  if (Array.isArray(digest)) {
    const scene = new Uint8Array(source);
    const flag = new TextEncoder().encode('Billboard=True');
    for (const offset of digest) {
      if (!Number.isInteger(offset) || !flag.every((byte, i) => scene[offset + i] === byte))
        throw new Error('Invalid tree flag offset');
      scene.fill(32, offset, offset + flag.length);
    }
    return new Blob([scene]);
  }
  const response = await fetch('/grid/' + digest + '.bin', {signal: AbortSignal.timeout(60000)});
  const patch = await response.arrayBuffer();
  if (!response.ok || await sha256(patch) !== digest) throw new Error('Invalid graphics patch');
  const delta = await inflate(new Blob([patch]));
  const edits = new DataView(delta.buffer);

  // CUBEMAS4.10 stores each member as an independent zlib stream.
  const table = new DataView(source);
  const count = table.getUint32(16, true);
  const base = 24 + 256 * count;
  const chunks = [new Uint8Array(source, 0, base)];
  let cursor = 0, size = 0;
  for (let i = 0; i < count; i++) {
    const row = 24 + 256 * i;
    const start = base + table.getUint32(row + 4, true);
    const length = table.getUint32(row + 12, true);
    let chunk = file.slice(start, start + length);
    if (cursor < delta.length && edits.getUint32(cursor, true) === i) {
      const n = edits.getUint32(cursor + 4, true);
      cursor += 8;
      const original = await inflate(chunk);
      const raw = delta.subarray(cursor, cursor + n);
      if (raw.length !== n || original.length !== table.getUint32(row + 8, true)) throw new Error('Bad graphics entry');
      for (let j = 0; j < n; j++) raw[j] += original[j % original.length];
      cursor += n;
      chunk = await new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream('deflate'))).blob();
      table.setUint32(row + 8, n, true);
      table.setUint32(row + 12, chunk.size, true);
    }
    table.setUint32(row + 4, size, true);
    size += chunk.size;
    chunks.push(chunk);
  }
  if (cursor !== delta.length) throw new Error('Unused graphics entries');
  table.setUint32(20, table.getUint32(20, true) + base + size - source.byteLength, true);
  return new Blob(chunks);
}
