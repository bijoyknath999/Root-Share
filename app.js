(function () {
  var $ = function(s) { return document.querySelector(s); };

  var READ_SIZE = 1048576;          // bytes read from disk at a time
  var MAX_CHUNK = 262144;           // capped further by what the other browser accepts
  var BUFFER_HIGH = 12582912;       // browsers refuse to queue more than 16 MB
  var BUFFER_LOW = 4194304;
  var COALESCE_SIZE = 16777216;     // in-memory fallback: chunks are folded into a Blob this often
  var ACK_EVERY = 1048576;          // receiver reports how much it has stored
  var WRITE_SIZE = 1048576;         // chunks are gathered up to this before a disk write
  var SEND_WINDOW = 33554432;       // sender never runs further ahead than this
  var LISTED_FOR = 180000;          // a room stays listed while its phone is in another app
  var MAX_DEVICES = 8;
  var CONNECT_TIMEOUT = 20000;
  var PING_EVERY = 5000;
  var SILENCE_LIMIT = 45000;
  var GONE_AFTER = 120000;          // forget a device that left signaling and never reconnected
  var ROOM_TTL = 24 * 60 * 60 * 1000;

  // STUN is enough on the same Wi-Fi and on most home networks. Some mobile carriers and
  // office networks block direct connections; add a TURN server here to cover those:
  // { urls: 'turn:your.turn.host:3478', username: 'user', credential: 'pass' }
  var ICE_SERVERS = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' }
  ];

  var firebaseConfig = {
    apiKey: "AIzaSyAmok3gW_5CWDwDfI323uW0GGgV5-WYe9c",
    authDomain: "root-share-app.firebaseapp.com",
    databaseURL: "https://root-share-app-default-rtdb.asia-southeast1.firebasedatabase.app",
    projectId: "root-share-app",
    storageBucket: "root-share-app.firebasestorage.app",
    messagingSenderId: "842885517531",
    appId: "1:842885517531:web:84613e37a51d1ac5aabcfe"
  };

  firebase.initializeApp(firebaseConfig);
  var db = firebase.database();

  var myId = randomString(12);
  var myName = deviceName();
  var session = null;       // the room this device is in
  var peers = {};           // id -> peer
  var pending = [];         // files chosen before any device connected
  var incoming = {};        // transfer id -> partially received file (survives reconnects)
  var objectUrls = [];
  var serverOffset = 0;
  var wakeLock = null;
  var roomsSnapshot = null;
  var disk = null;          // promise: can received files go straight to disk?
  var batch = [];           // transfers counted in the summary line

  function randomString(n) {
    var chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    var bytes = new Uint8Array(n);
    crypto.getRandomValues(bytes);
    var out = '';
    for (var i = 0; i < n; i++) out += chars[bytes[i] % chars.length];
    return out;
  }

  // ---------- Disk storage for received files ----------

  var worker = null;
  var workerCalls = {};
  var workerRef = 0;

  function askWorker(msg, transfer) {
    return new Promise(function(resolve, reject) {
      msg.ref = ++workerRef;
      msg.dir = myId;
      workerCalls[msg.ref] = { resolve: resolve, reject: reject };
      worker.postMessage(msg, transfer || []);
    });
  }

  async function rxFolder() {
    var root = await navigator.storage.getDirectory();
    return root.getDirectoryHandle('rx', { create: true });
  }

  // Resolves true when files can be streamed to disk (needs https or localhost).
  async function openDisk() {
    try {
      if (!navigator.storage || !navigator.storage.getDirectory || !window.Worker) return false;
      worker = new Worker('store-worker.js?v=5');
      worker.onmessage = function(e) {
        var call = workerCalls[e.data.ref];
        if (!call) return;
        delete workerCalls[e.data.ref];
        if (e.data.ok) call.resolve(e.data);
        else call.reject(new Error(e.data.error));
      };
      worker.onerror = function() {
        Object.keys(workerCalls).forEach(function(k) { workerCalls[k].reject(new Error('worker')); });
        workerCalls = {};
      };
      await askWorker({ op: 'open', id: 'probe' });
      await askWorker({ op: 'remove', id: 'probe' });
      removeOldFiles();
      return true;
    } catch (err) {
      console.warn('Disk storage unavailable, keeping files in memory', err);
      return false;
    }
  }

  // Deletes files left behind by tabs that are closed. Open tabs hold a lock on their folder.
  async function removeOldFiles() {
    if (!navigator.locks) return;
    navigator.locks.request('rootshare-' + myId, function() { return new Promise(function() {}); });
    try {
      var held = (await navigator.locks.query()).held.map(function(l) { return l.name; });
      var dir = await rxFolder();
      for await (var name of dir.keys()) {
        if (name !== myId && held.indexOf('rootshare-' + name) === -1) {
          await dir.removeEntry(name, { recursive: true }).catch(function() {});
        }
      }
    } catch (err) { console.warn(err); }
  }

  function discard(rx) {
    if (rx.onDisk) askWorker({ op: 'remove', id: rx.id }).catch(function() {});
    rx.parts = [];
    rx.chunks = [];
  }

  function serverNow() { return Date.now() + serverOffset; }

  function isIOS() {
    return /iPad|iPhone|iPod/.test(navigator.userAgent) ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  }

  function deviceName() {
    var ua = navigator.userAgent;
    var os = /Android/.test(ua) ? 'Android' : isIOS() ? (/iPad|Macintosh/.test(ua) ? 'iPad' : 'iPhone') :
      /Windows/.test(ua) ? 'Windows' : /Mac/.test(ua) ? 'Mac' : /CrOS/.test(ua) ? 'Chromebook' : /Linux/.test(ua) ? 'Linux' : 'Device';
    var browser = /Edg/.test(ua) ? 'Edge' : /Firefox|FxiOS/.test(ua) ? 'Firefox' : /SamsungBrowser/.test(ua) ? 'Samsung' :
      /Chrome|CriOS/.test(ua) ? 'Chrome' : /Safari/.test(ua) ? 'Safari' : 'Browser';
    return os + ' · ' + browser;
  }

  function formatSize(bytes) {
    if (!bytes) return '0 B';
    var k = 1024;
    var sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
    var i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
  }

  function showToast(msg, type) {
    type = type || 'info';
    var t = document.createElement('div');
    t.className = 'toast ' + type;
    t.textContent = msg;
    $('#toastContainer').appendChild(t);
    setTimeout(function() { if (t.parentNode) t.remove(); }, 3000);
  }

  function setStatus(text, state) {
    state = state || '';
    var dot = $('.status-dot');
    var txt = $('.status-text');
    if (!dot || !txt) return;
    dot.className = 'status-dot' + (state ? ' ' + state : '');
    txt.textContent = text;
  }

  function initTheme() {
    var saved = localStorage.getItem('rootshare-theme');
    if (saved === 'light') document.documentElement.setAttribute('data-theme', 'light');
    updateThemeIcon();
  }

  function toggleTheme() {
    var isLight = document.documentElement.getAttribute('data-theme') === 'light';
    if (isLight) {
      document.documentElement.removeAttribute('data-theme');
      localStorage.setItem('rootshare-theme', 'dark');
    } else {
      document.documentElement.setAttribute('data-theme', 'light');
      localStorage.setItem('rootshare-theme', 'light');
    }
    updateThemeIcon();
  }

  function updateThemeIcon() {
    var isLight = document.documentElement.getAttribute('data-theme') === 'light';
    $('#sunIcon').style.display = isLight ? 'none' : 'block';
    $('#moonIcon').style.display = isLight ? 'block' : 'none';
  }

  function showQRModal() {
    var code = $('#roomCodeDisplay').textContent;
    if (!code) return;
    var url = getShareUrl(code);
    var qrApi = 'https://api.qrserver.com/v1/create-qr-code/?size=250x250&data=' + encodeURIComponent(url);

    var overlay = document.createElement('div');
    overlay.id = 'qrModalOverlay';
    overlay.style.cssText = 'position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,0.7);display:flex;align-items:center;justify-content:center;padding:20px;';

    var box = document.createElement('div');
    box.style.cssText = 'background:var(--bg-secondary);border:1px solid var(--border);border-radius:16px;padding:28px;max-width:360px;width:100%;text-align:center;position:relative;box-shadow:0 8px 32px rgba(0,0,0,0.4);';

    var closeBtn = document.createElement('button');
    closeBtn.textContent = '✕';
    closeBtn.style.cssText = 'position:absolute;top:10px;right:10px;background:none;border:none;color:var(--text-secondary);cursor:pointer;padding:4px;font-size:20px;line-height:1;';
    closeBtn.onclick = function() { document.body.removeChild(overlay); };

    var h2 = document.createElement('h2');
    h2.textContent = 'Scan to Connect';
    h2.style.cssText = 'font-size:1.1rem;margin-bottom:6px;';

    var desc = document.createElement('p');
    desc.textContent = 'Open camera and scan this QR code';
    desc.style.cssText = 'color:var(--text-secondary);font-size:0.82rem;margin-bottom:16px;';

    var qrDiv = document.createElement('div');
    qrDiv.style.cssText = 'margin:0 auto 12px;display:flex;justify-content:center;';
    qrDiv.innerHTML = '<img src="' + qrApi + '" alt="QR Code" width="250" height="250" style="border-radius:12px;background:#fff;padding:8px;">';

    var linkDiv = document.createElement('div');
    linkDiv.textContent = url;
    linkDiv.style.cssText = 'font-size:0.7rem;color:var(--text-muted);word-break:break-all;margin-bottom:14px;font-family:monospace;';

    var copyBtn = document.createElement('button');
    copyBtn.textContent = 'Copy Link';
    copyBtn.className = 'btn btn-primary';
    copyBtn.style.cssText = 'width:100%;';
    copyBtn.onclick = function() {
      copyText(url, 'Link copied!');
    };

    box.appendChild(closeBtn);
    box.appendChild(h2);
    box.appendChild(desc);
    box.appendChild(qrDiv);
    box.appendChild(linkDiv);
    box.appendChild(copyBtn);
    overlay.appendChild(box);

    overlay.addEventListener('click', function(e) {
      if (e.target === overlay) document.body.removeChild(overlay);
    });

    document.body.appendChild(overlay);
  }


  function getShareUrl(code) {
    return location.origin + location.pathname + '#' + code;
  }

  // Accepts a bare code or a whole shared link.
  function parseCode(value) {
    var text = String(value || '').trim();
    var hashAt = text.lastIndexOf('#');
    if (hashAt !== -1) text = text.slice(hashAt + 1);
    text = text.toUpperCase().replace(/[^A-Z0-9]/g, '');
    return text.length === 6 ? text : '';
  }

  // navigator.clipboard is missing on plain http (e.g. a LAN address), so fall back.
  function copyText(text, done) {
    function fallback() {
      var area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.cssText = 'position:fixed;opacity:0;';
      document.body.appendChild(area);
      area.select();
      area.setSelectionRange(0, text.length);
      var ok = document.execCommand('copy');
      document.body.removeChild(area);
      showToast(ok ? done : 'Could not copy', ok ? 'success' : 'error');
    }
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(text).then(function() { showToast(done, 'success'); }, fallback);
    } else {
      fallback();
    }
  }

  // ---------- Room ----------

  var creating = false;
  async function createRoom() {
    if (creating || session) return;
    creating = true;
    var code = randomString(6);
    // Show the room immediately. Firebase sends the writes as soon as it is online,
    // so a slow or sleeping mobile connection no longer leaves the button looking dead.
    enterRoom(code);
    db.ref('rooms/' + code).update({ createdAt: serverNow(), lastSeen: serverNow() }).catch(function(err) {
      console.error(err);
      showToast('Cannot reach the room server', 'error');
    });
    showToast('Room: ' + code, 'success');
    creating = false;
  }

  var joining = false;
  async function joinRoom(value) {
    var code = parseCode(value);
    if (!code) { showToast('Enter a 6-character code', 'error'); return; }
    if (joining || (session && session.code === code)) return;
    joining = true;
    try {
      var room = (await db.ref('rooms/' + code).once('value')).val();
      var alive = room && (liveDevices(room) > 0 || (room.createdAt && serverNow() - room.createdAt < ROOM_TTL));
      if (!alive) {
        showToast('Room not found', 'error');
      } else if (liveDevices(room) >= MAX_DEVICES) {
        showToast('Room is full', 'error');
      } else {
        if (session) leaveRoom();
        enterRoom(code);
        showToast('Joined: ' + code, 'success');
      }
    } catch (err) {
      console.error(err);
      showToast('Error joining room', 'error');
    }
    joining = false;
  }

  function enterRoom(code) {
    var ref = db.ref('rooms/' + code);
    var s = session = {
      code: code,
      ref: ref,
      me: ref.child('peers/' + myId),
      inbox: ref.child('signals/' + myId),
      joinedAt: serverNow(),
      present: {},
      gone: {}            // devices that said goodbye; their presence may linger briefly
    };

    // Runs on first join and again every time the Firebase connection comes back.
    s.onConnected = db.ref('.info/connected').on('value', function(snap) {
      if (snap.val() === true) announce(s);
    });

    s.onPeers = ref.child('peers').on('value', function(snap) {
      if (session !== s) return;
      s.present = snap.val() || {};
      Object.keys(s.present).forEach(function(id) {
        var info = s.present[id];
        if (id === myId || !info.joinedAt) return;
        var peer = getPeer(id, info);
        if (peer && peer.offerer && !peer.pc) connect(peer);
      });
      renderPeers();
    });

    s.onSignal = s.inbox.on('child_added', function(snap) {
      var msg = snap.val();
      snap.ref.remove().catch(function() {});
      if (session !== s || !msg || !msg.from) return;
      var peer = getPeer(msg.from, msg);
      if (!peer) return;
      // handle one signal at a time, in arrival order
      peer.chain = peer.chain.then(function() { return handleSignal(peer, msg); })
        .catch(function(err) { console.warn('signal', err); });
    });

    s.timer = setInterval(tick, PING_EVERY);
    showRoomInfo(code);
    requestWakeLock();
    updateStatus();
  }

  function announce(s) {
    if (session !== s) return;
    s.ref.child('lastSeen').set(serverNow()).catch(function() {});
    s.me.onDisconnect().remove();
    s.me.set({ name: myName, joinedAt: s.joinedAt, seen: serverNow() }).catch(function(err) {
      console.error(err);
      showToast('Cannot reach the room server', 'error');
    });
  }

  function leaveRoom() {
    var s = session;
    if (!s) return;
    Object.keys(peers).forEach(function(id) { sendControl(peers[id], { type: 'bye' }); signal(peers[id], { type: 'bye' }); });
    session = null;
    db.ref('.info/connected').off('value', s.onConnected);
    s.ref.child('peers').off('value', s.onPeers);
    s.inbox.off('child_added', s.onSignal);
    clearInterval(s.timer);
    Object.keys(peers).forEach(function(id) { dropPeer(peers[id]); });
    s.me.onDisconnect().cancel();
    // the last device out removes the room
    Promise.all([s.me.remove(), s.inbox.remove()])
      .then(function() { return s.ref.child('peers').once('value'); })
      .then(function(snap) { if (!snap.exists()) return s.ref.remove(); })
      .catch(function() {});
    releaseWakeLock();
  }

  function exitToHome() {
    var received = Object.keys(incoming).map(function(tid) { return incoming[tid]; });
    if (received.some(function(rx) { return rx.done; }) &&
        !confirm('Leave the room? Make sure received files have finished saving first.')) return;
    leaveRoom();
    received.forEach(discard);
    pending = [];
    incoming = {};
    objectUrls.forEach(function(u) { URL.revokeObjectURL(u); });
    objectUrls = [];
    $('#transferList').textContent = '';
    batch = [];
    renderStats();
    $('#roomInfo').style.display = 'none';
    $('#transferSection').style.display = 'none';
    $('.connection-section').style.display = 'block';
    history.replaceState(null, '', location.pathname + location.search);
    updateQueueDisplay();
    renderRooms();
  }

  function tick() {
    var s = session;
    if (!s) return;
    s.me.child('seen').set(serverNow()).catch(function() {});
    s.ref.child('lastSeen').set(serverNow()).catch(function() {});
    Object.keys(peers).forEach(function(id) {
      var peer = peers[id];
      var open = isOpen(peer);
      if (open) {
        sendControl(peer, { type: 'ping' });
        if (Date.now() - peer.lastHeard > SILENCE_LIMIT) { recover(peer); return; }
      }
      if (open || s.present[id]) peer.missingSince = 0;
      else if (!peer.missingSince) peer.missingSince = Date.now();
      else if (Date.now() - peer.missingSince > GONE_AFTER) dropPeer(peer);
    });
  }

  // ---------- Same network check ----------

  // Addresses that only work inside a local network (.local names are resolved by the LAN).
  function isLocalAddress(a) {
    return /\.local$/i.test(a) || /^(10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a) ||
      /^(fe80|f[cd][0-9a-f]{2}):/i.test(a);
  }

  // What identifies a network from outside: the whole IPv4 address, or the IPv6 /64 prefix.
  function publicNetwork(candidate) {
    var address = String(candidate || '').split(' ')[4];
    if (!address || isLocalAddress(address)) return '';
    if (address.indexOf(':') === -1) return address;
    var halves = address.toLowerCase().split('::');
    var head = halves[0] ? halves[0].split(':') : [];
    var tail = halves[1] ? halves[1].split(':') : [];
    while (halves.length > 1 && head.length + tail.length < 8) head.push('0');
    return head.concat(tail).slice(0, 4).map(function(g) { return parseInt(g, 16).toString(16); }).join(':');
  }

  // 'same', 'different', or '' when there is not enough to tell (never warn on a guess).
  function compareNetworks(mine, theirs, local, remote) {
    if (local && remote) {
      if (local.candidateType === 'relay' || remote.candidateType === 'relay') return 'different';
      var address = remote.address || remote.ip || '';
      if (address && isLocalAddress(address)) return 'same';
      // browsers hide the LAN address of a "host" candidate
      if (!address && local.candidateType === 'host' && remote.candidateType === 'host') return 'same';
    }
    var a = Object.keys(mine), b = Object.keys(theirs);
    if (a.some(function(n) { return theirs[n]; })) return 'same';
    // only compare like with like: IPv4 against IPv4, IPv6 against IPv6
    var comparable = a.some(function(x) {
      return b.some(function(y) { return (x.indexOf(':') === -1) === (y.indexOf(':') === -1); });
    });
    return comparable ? 'different' : '';
  }

  async function checkNetwork(peer) {
    var pc = peer.pc;
    if (!pc || !isOpen(peer)) return;
    var local, remote;
    try {
      var stats = await pc.getStats();
      var pair;
      stats.forEach(function(r) {
        if (r.type === 'transport' && r.selectedCandidatePairId) pair = stats.get(r.selectedCandidatePairId);
      });
      if (!pair) stats.forEach(function(r) {   // Firefox marks the pair itself
        if (r.type === 'candidate-pair' && (r.selected || (r.nominated && r.state === 'succeeded'))) pair = r;
      });
      if (pair) {
        local = stats.get(pair.localCandidateId);
        remote = stats.get(pair.remoteCandidateId);
      }
    } catch (e) { console.warn(e); }
    if (peer.pc !== pc) return;
    var result = compareNetworks(peer.myNetworks, peer.theirNetworks, local, remote);
    if (result === 'different' && peer.network !== 'different') {
      showToast(peer.name + ' is not on the same network', 'error');
    }
    peer.network = result;
    renderPeers();
  }

  function renderNetworkWarning() {
    var box = $('#networkWarning');
    var far = Object.keys(peers).map(function(id) { return peers[id]; })
      .filter(function(p) { return p.network === 'different'; });
    if (!far.length) { box.style.display = 'none'; return; }
    var names = far.map(function(p) { return p.name; }).join(', ');
    box.textContent = far.every(isOpen)
      ? '⚠️ Not on the same network: ' + names + '. Files go over the internet, which is slower and may use mobile data. Join the same Wi-Fi for full speed.'
      : '⚠️ Cannot connect to ' + names + ' yet. You seem to be on different networks. Join the same Wi-Fi.';
    box.style.display = 'block';
  }

  // ---------- Peer connections (every device connects to every other) ----------

  function getPeer(id, info) {
    var peer = peers[id];
    if (!peer) {
      if (info.type === 'bye' || session.gone[id]) return null;
      if (Object.keys(peers).length >= MAX_DEVICES - 1) return null;
      var joined = info.joinedAt || 0;
      peer = peers[id] = {
        id: id,
        name: String(info.name || 'Device'),
        joinedAt: joined,
        // the newer device makes the offer, so both sides never offer at once
        offerer: session.joinedAt > joined || (session.joinedAt === joined && myId > id),
        pc: null, dc: null, sid: null, chain: Promise.resolve(), early: [],
        queue: [], sending: false, receiving: null, attempts: 0, lastHeard: 0, missingSince: 0
      };
      // files picked while waiting go to the first device that shows up
      if (pending.length) {
        var files = pending; pending = [];
        files.forEach(function(f) { queueFor(peer, f); });
        updateQueueDisplay();
      }
      renderPeers();
    }
    return peer;
  }

  function signal(peer, data) {
    if (!session) return;
    data.from = myId;
    data.name = myName;
    data.joinedAt = session.joinedAt;
    session.ref.child('signals/' + peer.id).push(data).catch(function(err) { console.warn(err); });
  }

  function closeConnection(peer) {
    clearTimeout(peer.timer);
    clearTimeout(peer.lostTimer);
    var pc = peer.pc, dc = peer.dc;
    peer.pc = peer.dc = peer.sid = null;
    peer.receiving = null;
    if (dc) { dc.onopen = dc.onclose = dc.onmessage = null; try { dc.close(); } catch (e) {} }
    if (pc) { pc.onicecandidate = pc.onconnectionstatechange = pc.ondatachannel = null; try { pc.close(); } catch (e) {} }
    failWaiters(peer);
  }

  function peerLeft(peer) {
    if (session) session.gone[peer.id] = true;
    showToast(peer.name + ' left', 'info');
    dropPeer(peer);
  }

  function dropPeer(peer) {
    closeConnection(peer);
    peer.queue.forEach(function(job) { setItem(job.item, 'Device left', 'error'); });
    peer.queue = [];
    Object.keys(incoming).forEach(function(tid) {
      if (incoming[tid].from === peer.id && !incoming[tid].done) {
        setItem(incoming[tid].item, 'Device left', 'error');
        if (!incoming[tid].done) discard(incoming[tid]);
        delete incoming[tid];
      }
    });
    delete peers[peer.id];
    renderPeers();
  }

  function newConnection(peer, sid) {
    closeConnection(peer);
    var pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    peer.pc = pc;
    peer.sid = sid;
    peer.myNetworks = {};
    peer.theirNetworks = {};
    pc.onicecandidate = function(e) {
      if (!e.candidate || peer.pc !== pc) return;
      var network = publicNetwork(e.candidate.candidate);
      if (network) peer.myNetworks[network] = true;
      signal(peer, { type: 'candidate', sid: sid, candidate: e.candidate.toJSON() });
    };
    pc.onconnectionstatechange = function() {
      if (peer.pc !== pc) return;
      clearTimeout(peer.lostTimer);
      if (pc.connectionState === 'failed') recover(peer);
      // "disconnected" often heals by itself (Wi-Fi blip), so give it a moment
      else if (pc.connectionState === 'disconnected') peer.lostTimer = setTimeout(function() { recover(peer); }, 8000);
      updateStatus();
    };
    // retry if this attempt never produces an open channel
    peer.timer = setTimeout(function() {
      if (peer.pc === pc && !isOpen(peer)) recover(peer);
    }, CONNECT_TIMEOUT + Math.min(peer.attempts, 4) * 5000);
    return pc;
  }

  async function connect(peer) {
    var sid = randomString(8);
    var pc = newConnection(peer, sid);
    try {
      setupDataChannel(peer, pc.createDataChannel('fileTransfer'));
      await pc.setLocalDescription(await pc.createOffer());
      if (peer.pc === pc) signal(peer, { type: 'offer', sid: sid, sdp: pc.localDescription.sdp });
    } catch (err) {
      console.warn('offer', err);
    }
    updateStatus();
  }

  function recover(peer) {
    if (!session || peers[peer.id] !== peer) return;
    var sid = peer.sid;
    if (peer.pc && !isOpen(peer) && compareNetworks(peer.myNetworks, peer.theirNetworks) === 'different') {
      peer.network = 'different';
    }
    peer.attempts++;
    closeConnection(peer);
    updateStatus();
    pauseItems(peer);
    if (peer.offerer) {
      peer.timer = setTimeout(function() {
        if (peers[peer.id] === peer && !peer.pc) connect(peer);
      }, Math.min(500 * peer.attempts, 10000));
    } else {
      signal(peer, { type: 'reconnect', sid: sid });
    }
  }

  async function handleSignal(peer, msg) {
    if (peers[peer.id] !== peer) return;
    if (msg.type === 'bye') {
      peerLeft(peer);
    } else if (msg.type === 'reconnect') {
      if (peer.offerer && (!peer.sid || msg.sid === peer.sid)) await connect(peer);
    } else if (msg.type === 'offer') {
      var pc = newConnection(peer, msg.sid);
      pc.ondatachannel = function(e) { setupDataChannel(peer, e.channel); };
      await pc.setRemoteDescription({ type: 'offer', sdp: msg.sdp });
      await pc.setLocalDescription(await pc.createAnswer());
      if (peer.pc !== pc) return;
      signal(peer, { type: 'answer', sid: msg.sid, sdp: pc.localDescription.sdp });
      await flushCandidates(peer);
    } else if (msg.type === 'answer') {
      if (peer.pc && msg.sid === peer.sid && peer.pc.signalingState === 'have-local-offer') {
        await peer.pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp });
        await flushCandidates(peer);
      }
    } else if (msg.type === 'candidate') {
      peer.early.push(msg);
      await flushCandidates(peer);
    }
  }

  async function flushCandidates(peer) {
    var pc = peer.pc;
    if (!pc || !pc.remoteDescription) return;
    var mine = peer.early.filter(function(m) { return m.sid === peer.sid; });
    peer.early = peer.early.filter(function(m) { return m.sid !== peer.sid; }).slice(-50);
    for (var i = 0; i < mine.length; i++) {
      var network = publicNetwork(mine[i].candidate && mine[i].candidate.candidate);
      if (network) peer.theirNetworks[network] = true;
      try { await pc.addIceCandidate(mine[i].candidate); } catch (e) { console.warn('candidate', e); }
    }
  }

  function isOpen(peer) {
    return !!(peer.dc && peer.dc.readyState === 'open');
  }

  function setupDataChannel(peer, channel) {
    peer.dc = channel;
    channel.binaryType = 'arraybuffer';
    channel.bufferedAmountLowThreshold = BUFFER_LOW;

    channel.onopen = function() {
      clearTimeout(peer.timer);
      peer.attempts = 0;
      peer.lastHeard = Date.now();
      showToast('Connected: ' + peer.name, 'success');
      checkNetwork(peer);
      setTimeout(function() { checkNetwork(peer); }, 4000);   // late addresses
      updateStatus();
      pump(peer);
    };
    channel.onclose = function() {
      if (peer.dc === channel) recover(peer);
    };
    channel.onerror = function(e) { console.warn('DataChannel error:', e); };
    channel.onmessage = function(e) {
      peer.lastHeard = Date.now();
      if (typeof e.data === 'string') {
        var msg;
        try { msg = JSON.parse(e.data); } catch (err) { return; }
        handleControl(peer, msg);
      } else {
        handleFileChunk(peer, e.data);
      }
    };
  }

  function sendControl(peer, msg) {
    if (!isOpen(peer)) return false;
    try { peer.dc.send(JSON.stringify(msg)); return true; } catch (e) { return false; }
  }

  // ---------- Receiving ----------

  function handleControl(peer, msg) {
    if (msg.type === 'file-start') {
      var rx = incoming[msg.id];
      if (!rx) {
        rx = incoming[msg.id] = {
          id: String(msg.id).replace(/[^A-Z0-9]/g, ''),
          from: peer.id, name: String(msg.name || 'file'), size: Number(msg.size) || 0,
          mime: String(msg.mime || ''), parts: [], chunks: [], chunkBytes: 0, received: 0,
          acked: 0, lastPaint: 0, done: false, finishing: false, onDisk: false
        };
        rx.item = addTransferItem(rx.name, rx.size, 'receiving', 'from ' + peer.name);
        rx.ready = prepare(rx);
      }
      peer.expected = msg.id;
      peer.more = Number(msg.more) || 0;
      peer.moreBytes = Number(msg.moreBytes) || 0;
      peer.receiving = null;
      var dc = peer.dc;
      rx.ready.then(function() {
        if (incoming[msg.id] !== rx || peer.dc !== dc || peer.expected !== msg.id) return;
        if (rx.done) { sendControl(peer, { type: 'file-done', id: msg.id }); return; }
        peer.receiving = msg.id;
        setItem(rx.item, 'Receiving...', 'receiving');
        updateProgress(rx.item, rx.received, rx.size);
        // tell the sender where to resume from
        sendControl(peer, { type: 'file-accept', id: msg.id, offset: rx.received });
      }).catch(function(err) { refuse(peer, msg.id, err); });
    } else if (msg.type === 'file-end') {
      completeReceive(peer, msg.id);
    } else if (msg.type === 'file-ack') {
      if (msg.id === peer.sendingId) {
        peer.acked = Math.max(peer.acked, msg.written);
        if (peer.current) updateProgress(peer.current.item, peer.acked, peer.current.file.size);
        if (peer.ackWake) peer.ackWake();
      }
    } else if (msg.type === 'file-error') {
      if (msg.id === peer.sendingId) {
        peer.refused = String(msg.reason || 'Refused');
        if (peer.waiter) { peer.waiter.reject(new Error('refused')); peer.waiter = null; }
        if (peer.ackWake) peer.ackWake();
      }
    } else if (msg.type === 'file-accept' || msg.type === 'file-done') {
      var waiter = peer.waiter;
      // file-done also answers a file-start when the receiver already has the file
      if (waiter && waiter.id === msg.id && (waiter.type === msg.type || msg.type === 'file-done')) {
        peer.waiter = null;
        waiter.resolve(msg);
      }
    } else if (msg.type === 'bye') {
      peerLeft(peer);
    }
  }

  // Checks for room on the device and opens the destination file.
  async function prepare(rx) {
    if (!(await disk)) return;
    var estimate = navigator.storage.estimate ? await navigator.storage.estimate() : null;
    if (estimate && estimate.quota && rx.size > estimate.quota - (estimate.usage || 0)) {
      throw new Error('QuotaExceededError');
    }
    rx.onDisk = true;
    await askWorker({ op: 'open', id: rx.id });
  }

  function refuse(peer, tid, err) {
    var rx = incoming[tid];
    if (!rx) return;
    console.warn('receive', err);
    var full = /Quota|storage|space/i.test(String(err && err.message));
    var reason = full ? 'Not enough storage' : 'Could not save';
    setItem(rx.item, reason, 'error');
    showToast(reason + ': ' + rx.name, 'error');
    discard(rx);
    delete incoming[tid];
    if (peer.receiving === tid) peer.receiving = null;
    sendControl(peer, { type: 'file-error', id: tid, reason: reason + ' on receiver' });
  }

  function acknowledge(rx, stored) {
    if (stored - rx.acked < ACK_EVERY) return;
    rx.acked = stored;
    if (peers[rx.from]) sendControl(peers[rx.from], { type: 'file-ack', id: rx.key, written: stored });
  }

  function handleFileChunk(peer, chunk) {
    var tid = peer.receiving;
    var rx = incoming[tid];
    if (!rx) return;
    rx.key = tid;
    var length = chunk.byteLength;
    rx.received += length;
    if (rx.onDisk) {
      rx.chunks.push(chunk);
      rx.chunkBytes += length;
      if (rx.chunkBytes >= WRITE_SIZE || rx.received >= rx.size) writeToDisk(rx, tid, peer);
    } else {
      rx.chunks.push(chunk);
      rx.chunkBytes += length;
      if (rx.chunkBytes >= COALESCE_SIZE) coalesce(rx);
      acknowledge(rx, rx.received);
    }
    var now = Date.now();
    if (now - rx.lastPaint > 250 || rx.received >= rx.size) {
      updateProgress(rx.item, rx.received, rx.size);
      rx.lastPaint = now;
    }
  }

  function writeToDisk(rx, tid, peer) {
    var data = new Uint8Array(rx.chunkBytes);
    var at = 0;
    rx.chunks.forEach(function(c) { data.set(new Uint8Array(c), at); at += c.byteLength; });
    rx.chunks = [];
    rx.chunkBytes = 0;
    var position = rx.received;
    askWorker({ op: 'write', id: rx.id, data: data.buffer }, [data.buffer]).then(function() {
      if (incoming[tid] === rx) acknowledge(rx, position);
    }).catch(function(err) {
      if (incoming[tid] === rx) refuse(peers[rx.from] || peer, tid, err);
    });
  }

  function coalesce(rx) {
    if (!rx.chunks.length) return;
    rx.parts.push(new Blob(rx.chunks));
    rx.chunks = [];
    rx.chunkBytes = 0;
  }

  async function completeReceive(peer, tid) {
    var rx = incoming[tid];
    if (!rx || rx.done || rx.finishing) return;
    peer.receiving = null;
    if (rx.received !== rx.size) {
      setItem(rx.item, 'Incomplete', 'error');
      discard(rx);
      delete incoming[tid];
      recover(peer);
      return;
    }
    rx.finishing = true;
    var type = rx.mime || 'application/octet-stream';
    var blob;
    try {
      if (rx.onDisk) {
        await askWorker({ op: 'close', id: rx.id });
        var folder = await (await rxFolder()).getDirectoryHandle(myId);
        var stored = await (await folder.getFileHandle(rx.id)).getFile();
        if (stored.size !== rx.size) throw new Error('size mismatch');
        blob = stored.slice(0, stored.size, type);   // still backed by disk
      } else {
        coalesce(rx);
        blob = new Blob(rx.parts, { type: type });
        rx.parts = [];
      }
    } catch (err) {
      refuse(peers[rx.from] || peer, tid, err);
      return;
    }
    if (incoming[tid] !== rx) return;
    rx.done = true;
    if (peers[rx.from]) sendControl(peers[rx.from], { type: 'file-done', id: tid });

    var url = URL.createObjectURL(blob);
    objectUrls.push(url);
    var actions = document.createElement('div');
    actions.className = 'transfer-actions';
    var a = document.createElement('a');
    a.className = 'btn btn-primary';
    a.href = url;
    a.download = rx.name;
    a.textContent = 'Save';
    actions.appendChild(a);
    rx.item.appendChild(actions);
    // iOS only saves reliably from a real tap, so it gets the button alone
    if (!isIOS()) a.click();

    updateProgress(rx.item, rx.size, rx.size);
    setItem(rx.item, '✓ Done', 'done');
    showToast('Received: ' + rx.name, 'success');
  }

  // ---------- Sending ----------

  function addFilesToQueue(files) {
    if (!files || files.length === 0) return;
    var targets = Object.keys(peers);
    for (var i = 0; i < files.length; i++) {
      var file = files[i];
      if (!targets.length) pending.push(file);
      else targets.forEach(function(id) { queueFor(peers[id], file); });
    }
    updateQueueDisplay();
    showToast(files.length + ' file(s) ' + (targets.length ? 'sending to ' + targets.length + ' device(s)' : 'queued'), 'info');
    targets.forEach(function(id) { pump(peers[id]); });
  }

  function queueFor(peer, file) {
    var job = { id: randomString(10), file: file };
    job.item = addTransferItem(file.name, file.size, 'sending', 'to ' + peer.name);
    setItem(job.item, 'Waiting...', '');
    peer.queue.push(job);
  }

  function updateQueueDisplay() {
    var zone = $('#uploadZone');
    if (!zone) return;
    var count = pending.length;
    var h2 = zone.querySelector('h2');
    var p = zone.querySelector('p');
    if (count > 0) {
      var totalSize = 0;
      for (var i = 0; i < count; i++) totalSize += pending[i].size;
      h2.textContent = count + ' file' + (count > 1 ? 's' : '') + ' ready';
      p.textContent = formatSize(totalSize) + ' • Waiting for another device...';
    } else {
      h2.textContent = 'Drop files here';
      p.textContent = 'or click to browse • Sent to every connected device';
    }
  }

  function waitFor(peer, type, id) {
    return new Promise(function(resolve, reject) {
      peer.waiter = { type: type, id: id, resolve: resolve, reject: reject };
    });
  }

  function failWaiters(peer) {
    if (peer.waiter) { peer.waiter.reject(new Error('closed')); peer.waiter = null; }
    if (peer.drain) peer.drain();
    if (peer.ackWake) peer.ackWake();
  }

  function waitForDrain(peer, dc) {
    return new Promise(function(resolve) {
      var timer;
      function done() {
        clearTimeout(timer);
        dc.onbufferedamountlow = null;
        peer.drain = null;
        resolve();
      }
      peer.drain = done;
      dc.onbufferedamountlow = done;
      timer = setTimeout(done, 1000);
    });
  }

  // Sends this peer's queue one file at a time. A dropped connection leaves the job at
  // the head of the queue; it resumes from the receiver's offset after reconnecting.
  async function pump(peer) {
    if (peer.sending || !isOpen(peer)) return;
    peer.sending = true;
    var dc = peer.dc;
    try {
      while (peer.queue.length && peer.dc === dc && isOpen(peer)) {
        await sendFile(peer, dc, peer.queue[0]);
        peer.queue.shift();
      }
    } catch (err) {
      console.warn('send', err);
      var job = peer.queue[0];
      if (job && err.message === 'refused') {
        peer.queue.shift();
        setItem(job.item, peer.refused, 'error');
        showToast(peer.refused, 'error');
      } else if (job && err.name && /NotReadable|NotFound|Security/.test(err.name)) {
        peer.queue.shift();
        setItem(job.item, 'Cannot read file', 'error');
      }
      if (peer.dc === dc && err.message !== 'refused') recover(peer);
    }
    peer.sending = false;
    if (peer.queue.length && isOpen(peer)) pump(peer);
  }

  async function sendFile(peer, dc, job) {
    var file = job.file;
    function check() {
      if (peer.dc !== dc || dc.readyState !== 'open') throw new Error('closed');
      if (peer.refused) throw new Error('refused');
    }
    peer.refused = null;
    peer.sendingId = job.id;
    check();
    var reply = waitFor(peer, 'file-accept', job.id);
    var waiting = peer.queue.slice(1);
    dc.send(JSON.stringify({ type: 'file-start', id: job.id, name: file.name, size: file.size, mime: file.type,
      more: waiting.length, moreBytes: waiting.reduce(function(sum, j) { return sum + j.file.size; }, 0) }));
    var first = await reply;
    check();
    if (first.type === 'file-done') {   // receiver already has the whole file
      updateProgress(job.item, file.size, file.size);
      setItem(job.item, '✓ Done', 'done');
      return;
    }

    var offset = first.offset || 0;
    peer.acked = offset;
    var chunkSize = Math.min(MAX_CHUNK, (peer.pc.sctp && peer.pc.sctp.maxMessageSize) || 16384);
    peer.current = job;
    setItem(job.item, 'Sending...', 'sending');
    updateProgress(job.item, offset, file.size);

    while (offset < file.size) {
      // wait until the receiver has stored enough, so a slow disk never fills its memory
      while (offset - peer.acked > SEND_WINDOW) {
        await new Promise(function(resolve) { peer.ackWake = resolve; setTimeout(resolve, 1000); });
        peer.ackWake = null;
        check();
      }
      var buffer = await file.slice(offset, offset + READ_SIZE).arrayBuffer();
      for (var pos = 0; pos < buffer.byteLength; pos += chunkSize) {
        while (dc.bufferedAmount > BUFFER_HIGH) { check(); await waitForDrain(peer, dc); }
        check();
        dc.send(buffer.slice(pos, pos + chunkSize));
      }
      offset += buffer.byteLength;
    }

    var done = waitFor(peer, 'file-done', job.id);
    dc.send(JSON.stringify({ type: 'file-end', id: job.id }));
    await done;
    updateProgress(job.item, file.size, file.size);
    setItem(job.item, '✓ Done', 'done');
    showToast('Sent: ' + file.name, 'success');
  }

  // ---------- UI ----------

  function addTransferItem(name, size, direction, who) {
    var item = document.createElement('div');
    item.className = 'transfer-item';
    item.innerHTML =
      '<div class="transfer-header">' +
        '<span class="transfer-name"></span>' +
        '<span class="transfer-status"></span>' +
      '</div>' +
      '<div class="transfer-peer"></div>' +
      '<div class="transfer-progress">' +
        '<div class="progress-bar"><div class="progress-fill' + (direction === 'receiving' ? ' receiving' : '') + '" style="width:0%"></div></div>' +
        '<div class="transfer-details">' +
          '<span class="transfer-sent">0 B</span>' +
          '<span class="transfer-total">' + formatSize(size) + '</span>' +
        '</div>' +
        '<div class="transfer-stats"></div>' +
      '</div>';
    // names come from other devices: textContent only
    item.querySelector('.transfer-name').textContent = name;
    item.querySelector('.transfer-peer').textContent = who;
    item.stat = { size: size, current: 0, state: '', started: 0, ended: 0, samples: [] };
    // a new batch starts when nothing from the last one is still running
    var moreComing = Object.keys(peers).some(function(id) { return peers[id].more > 0; });
    if (!moreComing && !batch.some(isUnfinished)) batch = [];
    batch.push(item);
    $('#transferList').prepend(item);
    renderStats();
    return item;
  }

  function setItem(item, text, cls) {
    var status = item.querySelector('.transfer-status');
    status.textContent = text;
    status.className = 'transfer-status' + (cls ? ' ' + cls : '');
    var stat = item.stat;
    var active = cls === 'sending' || cls === 'receiving';
    if (active && !stat.started) stat.started = Date.now();
    if (stat.state !== cls) stat.samples = [];   // speed is measured afresh after a pause
    stat.state = cls;
    if ((cls === 'done' || cls === 'error') && !stat.ended) stat.ended = Date.now();
    renderStats();
  }

  function updateProgress(item, current, total) {
    var stat = item.stat;
    var now = Date.now();
    stat.current = current;
    stat.samples.push([now, current]);
    while (stat.samples.length > 2 && now - stat.samples[0][0] > 5000) stat.samples.shift();
    var pct = total ? Math.floor((current / total) * 100) : 100;
    item.querySelector('.progress-fill').style.width = pct + '%';
    item.querySelector('.transfer-sent').textContent = formatSize(current) + ' (' + pct + '%)';
  }

  function isActive(item) { return item.stat.state === 'sending' || item.stat.state === 'receiving'; }

  function isUnfinished(item) { return item.stat.state !== 'done' && item.stat.state !== 'error'; }

  // bytes per second over the last few seconds; falls towards zero if the transfer stalls
  function speedOf(item) {
    var samples = item.stat.samples;
    if (samples.length < 2) return 0;
    var seconds = (Date.now() - samples[0][0]) / 1000;
    return seconds > 0.2 ? (samples[samples.length - 1][1] - samples[0][1]) / seconds : 0;
  }

  function formatTime(seconds) {
    seconds = Math.max(0, Math.round(seconds));
    var h = Math.floor(seconds / 3600), m = Math.floor(seconds / 60) % 60, sec = seconds % 60;
    return (h ? h + ':' + (m < 10 ? '0' : '') : '') + m + ':' + (sec < 10 ? '0' : '') + sec;
  }

  function renderStats() {
    batch.forEach(function(item) {
      var stat = item.stat;
      var text = '';
      if (isActive(item)) {
        var speed = speedOf(item);
        text = formatSize(stat.size - stat.current) + ' left' +
          (speed > 0 ? ' • ' + formatSize(speed) + '/s • ' + formatTime((stat.size - stat.current) / speed) + ' remaining' : '') +
          ' • ' + formatTime((Date.now() - stat.started) / 1000) + ' elapsed';
      } else if (stat.state === 'done') {
        var took = Math.max((stat.ended - (stat.started || stat.ended)) / 1000, 0);
        text = 'Took ' + (took < 1 ? 'under 1s' : formatTime(took)) + (took >= 1 ? ' • ' + formatSize(stat.size / took) + '/s average' : '');
      }
      item.querySelector('.transfer-stats').textContent = text;
    });
    renderSummary();
  }

  function renderSummary() {
    var box = $('#transferSummary');
    if (!batch.length) { box.style.display = 'none'; return; }
    var done = 0, failed = 0, left = 0, bytesLeft = 0, speed = 0, first = 0, last = 0, bytes = 0;
    batch.forEach(function(item) {
      var stat = item.stat;
      if (stat.started && (!first || stat.started < first)) first = stat.started;
      if (stat.ended > last) last = stat.ended;
      if (stat.state === 'done') { done++; bytes += stat.size; }
      else if (stat.state === 'error') failed++;
      else { left++; bytesLeft += stat.size - stat.current; if (isActive(item)) speed += speedOf(item); }
    });
    // files the other devices have queued but not started yet
    Object.keys(peers).forEach(function(id) {
      var peer = peers[id];
      left += peer.more || 0;
      bytesLeft += peer.moreBytes || 0;
    });
    var total = done + failed + left;
    var parts;
    if (left) {
      parts = [done + ' of ' + total + ' done', left + ' left', formatSize(bytesLeft) + ' to go'];
      if (speed > 0) parts.push(formatSize(speed) + '/s', formatTime(bytesLeft / speed) + ' remaining');
      if (first) parts.push(formatTime((Date.now() - first) / 1000) + ' elapsed');
    } else {
      parts = [done + ' of ' + total + ' done', formatSize(bytes)];
      if (failed) parts.push(failed + ' failed');
      if (first) parts.push('took ' + (last - first < 1000 ? 'under 1s' : formatTime((last - first) / 1000)));
    }
    box.textContent = parts.join(' • ');
    box.style.display = 'block';
  }

  function pauseItems(peer) {
    if (peer.queue.length) setItem(peer.queue[0].item, 'Reconnecting...', '');
    Object.keys(incoming).forEach(function(tid) {
      var rx = incoming[tid];
      if (rx.from === peer.id && !rx.done) setItem(rx.item, 'Reconnecting...', '');
    });
  }

  function renderPeers() {
    var list = $('#peerList');
    list.textContent = '';
    Object.keys(peers).forEach(function(id) {
      var chip = document.createElement('span');
      chip.className = 'peer-chip' + (isOpen(peers[id]) ? ' connected' : '');
      chip.textContent = peers[id].name + (isOpen(peers[id]) ? '' : ' (connecting)');
      list.appendChild(chip);
    });
    renderNetworkWarning();
    updateStatus(true);
  }

  function updateStatus(fromRender) {
    if (!fromRender) { renderPeers(); return; }
    var ids = Object.keys(peers);
    var open = ids.filter(function(id) { return isOpen(peers[id]); }).length;
    if (open) setStatus(open + ' device' + (open > 1 ? 's' : '') + ' connected', 'connected');
    else if (ids.length) setStatus('Connecting...', '');
    else setStatus('Waiting for devices...', '');
  }

  function liveDevices(room) {
    var list = (room && room.peers) || {};
    return Object.keys(list).filter(function(id) {
      return list[id].seen && serverNow() - list[id].seen < 90000;
    }).length;
  }

  function listenForActiveRooms() {
    db.ref('rooms').on('value', function(snap) {
      roomsSnapshot = snap.val();
      renderRooms();
    }, function(err) { console.warn(err); });
    setInterval(renderRooms, 30000);
  }

  function renderRooms() {
    if (session) return;
    var list = $('#activeRoomsList');
    var dots = $('#radarDots');
    list.textContent = '';
    dots.textContent = '';
    var index = 0;

    Object.keys(roomsSnapshot || {}).forEach(function(code) {
      var room = roomsSnapshot[code];
      var count = liveDevices(room);
      var recent = room.lastSeen && serverNow() - room.lastSeen < LISTED_FOR;
      if ((!count && !recent) || parseCode(code) !== code) return;

      var item = document.createElement('button');
      item.className = 'active-room-item btn btn-secondary';
      item.innerHTML = '<span class="room-code"></span><span class="room-status"></span>';
      item.querySelector('.room-code').textContent = code;
      item.querySelector('.room-status').textContent = count ? count + ' device' + (count > 1 ? 's' : '') : 'Waiting';
      item.addEventListener('click', function() { joinRoom(code); });
      list.appendChild(item);

      var dot = document.createElement('div');
      dot.className = 'radar-dot';
      var angle = (index * 137.5) * (Math.PI / 180);
      var radius = 12 + (index % 3) * 13;
      dot.style.left = (50 + radius * Math.cos(angle)) + '%';
      dot.style.top = (50 + radius * Math.sin(angle)) + '%';
      dot.style.animationDelay = (index * 0.2) + 's';
      dots.appendChild(dot);
      index++;
    });

    if (!index) list.innerHTML = '<div class="no-rooms">No active rooms</div>';
  }

  function showRoomInfo(code) {
    $('#roomInfo').style.display = 'flex';
    $('#roomCodeDisplay').textContent = code;
    $('.connection-section').style.display = 'none';
    $('#transferSection').style.display = 'block';
    history.replaceState(null, '', '#' + code);
    updateQueueDisplay();
  }

  // Keeps phone screens on while in a room; a sleeping phone drops the connection.
  function requestWakeLock() {
    if (!navigator.wakeLock || wakeLock || !session || document.visibilityState !== 'visible') return;
    navigator.wakeLock.request('screen').then(function(lock) {
      wakeLock = lock;
      lock.addEventListener('release', function() { wakeLock = null; });
    }).catch(function() {});
  }

  function releaseWakeLock() {
    if (wakeLock) wakeLock.release().catch(function() {});
    wakeLock = null;
  }

  // Back from the background or a network change: check every link right away.
  function resume() {
    if (!session || document.visibilityState !== 'visible') return;
    requestWakeLock();
    announce(session);
    Object.keys(peers).forEach(function(id) {
      var peer = peers[id];
      var state = peer.pc && peer.pc.connectionState;
      if (state === 'failed' || state === 'closed' || state === 'disconnected') recover(peer);
      else if (isOpen(peer)) { peer.lastHeard = Date.now(); sendControl(peer, { type: 'ping' }); pump(peer); }
      else if (!peer.pc && peer.offerer) connect(peer);
    });
  }

  function openFilePicker() {
    var input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.style.display = 'none';
    document.body.appendChild(input);
    input.addEventListener('change', function() {
      if (input.files.length > 0) {
        addFilesToQueue(Array.prototype.slice.call(input.files));
      }
      document.body.removeChild(input);
    });
    input.click();
  }

  function openFolderPicker() {
    var input = document.createElement('input');
    input.type = 'file';
    input.setAttribute('webkitdirectory', '');
    input.multiple = true;
    input.style.display = 'none';
    document.body.appendChild(input);
    input.addEventListener('change', function() {
      if (input.files.length > 0) {
        addFilesToQueue(Array.prototype.slice.call(input.files));
      }
      document.body.removeChild(input);
    });
    input.click();
  }

  function setupUploadZone() {
    var zone = $('#uploadZone');
    var selectFilesBtn = $('#selectFilesBtn');
    var selectFolderBtn = $('#selectFolderBtn');

    selectFilesBtn.addEventListener('click', function(e) {
      e.preventDefault();
      e.stopPropagation();
      openFilePicker();
    });

    selectFolderBtn.addEventListener('click', function(e) {
      e.preventDefault();
      e.stopPropagation();
      openFolderPicker();
    });

    zone.addEventListener('click', function(e) {
      if (e.target.closest('.upload-btn-row')) return;
      e.preventDefault();
      openFilePicker();
    });

    zone.addEventListener('dragover', function(e) {
      e.preventDefault();
      e.stopPropagation();
      zone.classList.add('drag-over');
    });

    zone.addEventListener('dragleave', function(e) {
      e.preventDefault();
      zone.classList.remove('drag-over');
    });

    zone.addEventListener('drop', function(e) {
      e.preventDefault();
      e.stopPropagation();
      zone.classList.remove('drag-over');
      if (e.dataTransfer.files.length > 0) {
        addFilesToQueue(Array.prototype.slice.call(e.dataTransfer.files));
      }
    });

    document.addEventListener('dragover', function(e) { e.preventDefault(); });
    document.addEventListener('drop', function(e) {
      e.preventDefault();
      if (e.dataTransfer.files.length > 0) {
        addFilesToQueue(Array.prototype.slice.call(e.dataTransfer.files));
      }
    });

    document.addEventListener('paste', function(e) {
      var items = e.clipboardData && e.clipboardData.items;
      if (!items) return;
      var files = [];
      for (var i = 0; i < items.length; i++) {
        if (items[i].kind === 'file') files.push(items[i].getAsFile());
      }
      if (files.length > 0) addFilesToQueue(files);
    });
  }

  function init() {
    initTheme();
    disk = openDisk();
    setupUploadZone();
    setInterval(function() { if (batch.some(isUnfinished)) renderStats(); }, 1000);
    db.ref('.info/serverTimeOffset').on('value', function(snap) {
      serverOffset = snap.val() || 0;
      renderRooms();
    });
    listenForActiveRooms();

    // phones cannot pick whole folders
    if (isIOS() || /Android/.test(navigator.userAgent) || !('webkitdirectory' in document.createElement('input'))) {
      $('#selectFolderBtn').style.display = 'none';
    }

    $('#themeBtn').addEventListener('click', toggleTheme);
    $('#createRoomBtn').addEventListener('click', createRoom);
    $('#joinRoomBtn').addEventListener('click', function() { joinRoom($('#roomCodeInput').value); });
    $('#roomCodeInput').addEventListener('keydown', function(e) {
      if (e.key === 'Enter') joinRoom($('#roomCodeInput').value);
    });

    $('#copyRoomCode').addEventListener('click', function() {
      if (session) copyText(session.code, 'Copied!');
    });
    $('#showQRBtn').addEventListener('click', function() { showQRModal(); });
    $('#copyLinkBtn').addEventListener('click', function() {
      if (session) copyText(getShareUrl(session.code), 'Link copied!');
    });
    if (navigator.share) {
      $('#shareBtn').style.display = '';
      $('#shareBtn').addEventListener('click', function() {
        if (session) navigator.share({ title: 'RootShare', url: getShareUrl(session.code) }).catch(function() {});
      });
    }
    $('#leaveBtn').addEventListener('click', exitToHome);

    document.addEventListener('keydown', function(e) {
      if (e.key === 'Escape') {
        var overlay = document.getElementById('qrModalOverlay');
        if (overlay) document.body.removeChild(overlay);
      }
    });

    document.addEventListener('visibilitychange', resume);
    window.addEventListener('online', resume);
    window.addEventListener('pageshow', resume);
    window.addEventListener('pagehide', function(e) { if (!e.persisted) leaveOnUnload(); });
    window.addEventListener('beforeunload', function(e) {
      var busy = Object.keys(peers).some(function(id) { return peers[id].queue.length || peers[id].receiving; });
      if (busy) { e.preventDefault(); e.returnValue = ''; }
    });
    window.addEventListener('hashchange', function() {
      if (parseCode(location.hash)) joinRoom(location.hash);
    });

    // opening a shared link or reloading the page rejoins the room
    if (parseCode(location.hash)) joinRoom(location.hash);
  }

  // Closing or reloading a tab says goodbye but keeps the room, so it can be rejoined.
  function leaveOnUnload() {
    if (!session) return;
    Object.keys(peers).forEach(function(id) { sendControl(peers[id], { type: 'bye' }); signal(peers[id], { type: 'bye' }); });
    session.me.remove();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
