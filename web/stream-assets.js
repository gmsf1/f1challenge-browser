// Emscripten --post-js, inside the WasmFS worker. Streamed assets have small
// references in OPFS so directory listings and writable saves still work normally.
if (ENVIRONMENT_IS_PTHREAD) {
  const openFile = wasmfsOPFSGetOrCreateFile;
  wasmfsOPFSGetOrCreateFile = async (parent, name, create) => {
    const id = await openFile(parent, name, create);
    if (id < 0 || create || !/\.(mas|bik|wav|bmp|tga|mp3|dds)$/i.test(name)) return id;
    const handle = wasmfsOPFSFileHandles.get(id);
    const file = await handle.getFile();
    if (file.size > 96) return id;
    const ref = /^rc-asset:([a-f0-9-]{36}):(\d+):(\d+)$/.exec(await file.text());
    if (!ref) return id;
    const [, channel, index, bytes] = ref;
    // A stat only needs the size. Request the Blob on the first read of each open.
    handle.getFile = () => {
      let blob;
      return {
        size: Number(bytes),
        slice: (start, end) => ({
          async arrayBuffer() {
            if (!blob) {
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
            return blob.slice(start, end).arrayBuffer();
          },
        }),
      };
    };
    return id;
  };
}
