// Writes incoming files to the browser's private disk storage (OPFS) so that file size
// is limited by free storage, not by memory.
var files = {};
var chain = Promise.resolve();

async function folder(name, create) {
  var root = await navigator.storage.getDirectory();
  var rx = await root.getDirectoryHandle('rx', { create: true });
  return rx.getDirectoryHandle(name, { create: create });
}

async function handle(msg) {
  if (msg.op === 'open') {
    var dir = await folder(msg.dir, true);
    var file = await dir.getFileHandle(msg.id, { create: true });
    var access = await file.createSyncAccessHandle();
    access.truncate(0);
    files[msg.id] = { access: access, position: 0 };
  } else if (msg.op === 'write') {
    var target = files[msg.id];
    if (!target) return;
    var written = target.access.write(new Uint8Array(msg.data), { at: target.position });
    if (written !== msg.data.byteLength) throw new Error('QuotaExceededError');
    target.position += written;
  } else if (msg.op === 'close' || msg.op === 'remove') {
    if (files[msg.id]) {
      files[msg.id].access.flush();
      files[msg.id].access.close();
      delete files[msg.id];
    }
    if (msg.op === 'remove') (await folder(msg.dir, false)).removeEntry(msg.id).catch(function() {});
  }
}

onmessage = function(e) {
  var msg = e.data;
  // one operation at a time, in the order received
  chain = chain.then(function() { return handle(msg); }).then(function() {
    postMessage({ ref: msg.ref, id: msg.id, op: msg.op, ok: true, position: files[msg.id] && files[msg.id].position });
  }, function(err) {
    postMessage({ ref: msg.ref, id: msg.id, op: msg.op, ok: false, error: String(err && (err.name + ' ' + err.message)) });
  });
};
