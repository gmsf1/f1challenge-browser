// 7-Zip WASM (LGPL, https://github.com/use-strict/7z-wasm). Keep archive reads
// in the worker and decode solid blocks once, in the order of the 7z file table.
import SevenZip from './7zz.es6.js';

async function read(archive) {
  const entries = [];
  let entry, total = 0;
  const list = line => {
    if (line.startsWith('Path = ')) entry = {filename: line.slice(7), offset: total};
    else if (line.startsWith('Size = ')) entry.uncompressedSize = Number(line.slice(7));
    else if (/^Attributes = D|^Folder = \+/.test(line)) entry.directory = true;
    else if (line === 'Encrypted = +') entry.encrypted = true;
    else if (!line && entry) {
      if (!entry.directory) {
        total += entry.uncompressedSize;
        entries.push(entry);
        if (entries.length > 100000) throw new Error('Too many files in 7z archive.');
      }
      entry = null;
    }
  };
  const {FS, WORKERFS, callMain} = await SevenZip({ print: list, printErr: () => {} });
  FS.mkdir('/in');
  FS.mount(WORKERFS, { blobs: [{name: 'game.7z', data: archive}] }, '/in');
  const run = (...args) => {
    if (callMain([...args, '-t7z', '-bd', '-y', '-p', '/in/game.7z']) !== 0)
      throw new Error('Cannot read this 7z. Choose a complete, unencrypted archive or extract it and open the folder.');
  };
  run('l', '-ba', '-slt');
  list('');
  // The launcher checks the same path, size and game-root rules used for ZIP.
  await new Promise(resolve => {
    self.onmessage = resolve;
    self.postMessage({entries});
  });

  // Capture binary stdout in browser-backed chunks instead of building a
  // second filesystem in the WASM heap. No archive paths are written to disk.
  const chunks = [];
  const buffer = new Uint8Array(2 ** 20);
  let used = 0, done = 0, percent = -1;
  const stdout = FS.getStream(1);
  stdout.stream_ops = {...stdout.stream_ops, write(stream, bytes, offset, length) {
    done += length;
    if (done > total) throw new Error('Unexpected 7z output size.');
    for (let end = offset + length; offset < end;) {
      const n = Math.min(end - offset, buffer.length - used);
      buffer.set(bytes.subarray(offset, offset + n), used);
      offset += n;
      used += n;
      if (used === buffer.length) {
        chunks.push(new Blob([buffer]));
        used = 0;
      }
    }
    const next = Math.floor(100 * done / total);
    if (next !== percent) self.postMessage({progress: percent = next});
    return length;
  }};
  run('x', '-so');
  if (done !== total) throw new Error('Incomplete 7z output. Try extracting the game folder.');
  chunks.push(buffer.subarray(0, used));
  self.postMessage({blob: new Blob(chunks)});
}

self.onmessage = ({data}) => read(data).catch(err => self.postMessage({error: err.message}));
