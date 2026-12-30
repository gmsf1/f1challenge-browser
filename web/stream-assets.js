// Emscripten --post-js, inside the WasmFS worker. Streamed assets have small
// references in OPFS so directory listings and writable saves still work normally.
if (ENVIRONMENT_IS_PTHREAD) {
  const openFile = wasmfsOPFSGetOrCreateFile;
  wasmfsOPFSGetOrCreateFile = async (parent, name, create) => {
    const id = await openFile(parent, name, create);
    if (id < 0 || create || !/\.(mas|scn|bik|wav|bmp|tga|mp3|dds)$/i.test(name)) return id;
    const handle = wasmfsOPFSFileHandles.get(id);
    const file = await handle.getFile();
    const ref = file.size <= 96 && /^rc-asset:([a-f0-9-]{36}):(\d+):(\d+)$/.exec(await file.text());
    const grid = (location.hostname.endsWith('.pages.dev') || /^(?:localhost|127(?:\.\d+){3}|\[::1\])$/.test(location.hostname)) &&
      (/\.scn$/i.test(name) || /^(team|cmaps|australia(map)?|austria|belgium|canada|europe|france|germany|hungary|italy|japan|malaysia|monaco|san_marino|united_states|2000_monza|2001_hockenheim|2001_nurburgring)\.mas$/i.test(name));
    if (!ref && !grid) return id;
    // Startup stats every season. Only fetch a patch once the game reads the archive.
    let patched;
    handle.getFile = () => {
      let blob;
      return {
        get size() { return patched?.size ?? (ref ? Number(ref[3]) : file.size); },
        slice: (start, end) => ({
          async arrayBuffer() {
            if (!blob && ref && !patched) {
              const [, channel, index, bytes] = ref;
              const request = new BroadcastChannel(channel);
              try {
                blob = await new Promise((resolve, reject) => {
                  const timer = setTimeout(reject, 30000);
                  request.onmessage = ({data}) => {
                    if (data.index !== index || data.request) return;
                    clearTimeout(timer);
                    if (data.blob?.size === Number(bytes)) resolve(data.blob);
                    else reject(new Error('Could not read ' + name));
                  };
                  request.postMessage({request: true, index});
                });
              } finally { request.close(); }
            }
            blob ??= patched ?? file;
            if (grid && !patched) {
              try {
                const {upgrade} = await import('/grid.mjs');
                patched = await upgrade(blob);
              } catch (error) {
                console.warn('Keeping original ' + name, error);
                patched = blob;
              }
            }
            return (patched ?? blob).slice(start, end).arrayBuffer();
          },
        }),
      };
    };
    return id;
  };
}
