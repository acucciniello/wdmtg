// iPhone, iPad and other-Mac app usage. Apple does not let an iPhone app read this, but
// with Screen Time > "Share Across Devices" on, every device syncs its
// app-in-focus stream to this Mac through iCloud:
//   ~/Library/Biome/streams/restricted/App.InFocus/remote/<device-id>/<segment files>
// Reading it needs Full Disk Access. Approach and record layout follow
// nichtlegacy/screentime (MIT).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readSegb, WRITTEN } from './segb.js';
import { withCopy, appleToMs } from './sqlcopy.js';
import { prettyName } from '../rules.js';

const STREAM = 'Biome/streams/restricted/App.InFocus/remote';
const SYNC_DB = 'Biome/sync/sync.db';

function varint(buf, i) {
  let value = 0;
  let mul = 1;
  for (;;) {
    if (i >= buf.length) throw new RangeError('truncated varint');
    const byte = buf[i++];
    value += (byte & 0x7f) * mul;
    if (byte < 0x80) return [value, i];
    mul *= 128;
  }
}

/** One AppInFocus record: field 3 = gained focus (1/0), field 4 = time, field 6 = bundle id. */
export function parseTransition(data) {
  const fields = {};
  let i = 0;
  try {
    while (i < data.length) {
      let key;
      [key, i] = varint(data, i);
      const number = Math.floor(key / 8);
      const wire = key & 7;
      if (wire === 0) {
        [fields[number], i] = varint(data, i);
      } else if (wire === 1) {
        fields[number] = data.readDoubleLE(i);
        i += 8;
      } else if (wire === 2) {
        let size;
        [size, i] = varint(data, i);
        if (i + size > data.length) return null;
        fields[number] = data.subarray(i, i + size);
        i += size;
      } else if (wire === 5) {
        i += 4;
      } else {
        return null;
      }
    }
  } catch {
    return null;
  }
  if (i !== data.length) return null;
  const bundle = Buffer.isBuffer(fields[6]) ? fields[6].toString('utf8') : '';
  const time = fields[4];
  if (!bundle || typeof time !== 'number' || !Number.isFinite(time)) return null;
  return { time, bundle, gained: fields[3] === 1 };
}

/** Focus transitions -> closed [bundle, start, end] intervals (Apple-epoch seconds). */
export function stitch(transitions, carry = null) {
  let current = carry;
  const closed = [];
  for (const { time, bundle, gained } of transitions) {
    if (current && current.bundle === bundle && gained) continue; // repeated gain keeps the first start
    if (current && (gained || current.bundle === bundle)) {
      if (time > current.start) closed.push({ bundle: current.bundle, start: current.start, end: time });
      current = null;
    }
    if (gained) current = { bundle, start: time };
  }
  return { closed, open: current };
}

function readSegment(file) {
  const out = [];
  try {
    for (const rec of readSegb(fs.readFileSync(file))) {
      if (rec.state !== WRITTEN || !rec.crcOk) continue;
      const t = parseTransition(rec.data);
      if (t) out.push(t);
    }
  } catch {
    // unreadable or half-written segment: use what we have
  }
  return out;
}

const KNOWLEDGE_DB = 'Application Support/Knowledge/knowledgeC.db';

/**
 * Every device on your Apple Account that syncs with this Mac: folder id -> { name, platform, model }.
 * `readable` is false when the list itself could not be read.
 */
function devicePeers(store, library) {
  const peers = new Map();
  let readable = false;
  try {
    withCopy(path.join(library, SYNC_DB), (db) => {
      for (const row of db.prepare('SELECT device_identifier AS id, ids_device_identifier AS ids, name, platform FROM DevicePeer').all()) {
        peers.set(row.id, { name: row.name || null, platform: row.platform ?? null, ids: row.ids || null, model: null });
      }
      readable = true;
    });
  } catch {
    // without the list, every synced folder is treated as an iPhone
  }
  if (readable) {
    // Hardware models ("iPhone17,1", "iPad14,3", "Watch7,2") come from another, much
    // larger database, so look them up at most once a day.
    let cache = store.get('peer_models');
    if (!cache || Date.now() - cache.at > 24 * 3600_000) {
      const models = {};
      try {
        withCopy(path.join(library, KNOWLEDGE_DB), (db) => {
          for (const row of db.prepare('SELECT ZRAPPORTID AS ids, ZMODEL AS model FROM ZSYNCPEER WHERE ZRAPPORTID IS NOT NULL AND ZMODEL IS NOT NULL').all()) {
            models[row.ids] = row.model;
          }
        });
      } catch {
        // models are optional
      }
      cache = { at: Date.now(), models };
      store.set('peer_models', cache);
    }
    for (const peer of peers.values()) peer.model = (peer.ids && cache.models[peer.ids]) || null;
  }
  return { peers, readable };
}

const PLATFORM_IOS = 2; // iPhone and iPad
const PLATFORM_MAC = 4; // another Mac of yours

/** What kind of device a synced folder belongs to. Anything we are not sure is a phone, tablet or Mac is left out. */
export function deviceKind(peer, readable) {
  if (!readable) return 'iphone'; // no device list at all: assume phones, as before
  if (!peer) return null; // a folder for a device the list does not know (often an old or removed device)
  const model = peer.model || '';
  if (model.startsWith('iPhone')) return 'iphone';
  if (model.startsWith('iPad')) return 'ipad';
  if (model.startsWith('Mac') || model.startsWith('iMac')) return 'mac';
  if (model) return null; // Watch, AppleTV, AudioAccessory (HomePod), RealityDevice, ...
  if (peer.platform === PLATFORM_IOS) return 'iphone';
  if (peer.platform === PLATFORM_MAC) return 'mac';
  return null;
}

const KIND_NAMES = { iphone: 'iPhone', ipad: 'iPad', mac: 'Other Mac' };

/**
 * Import every remote device's usage into the store.
 * @returns {{ok:boolean, reason?:string, imported:number, listReadable?:boolean,
 *   devices:{id:string,name:string,kind:string,intervals:number,first:number|null,last:number|null,files:number,model:string|null,platform:number|null}[],
 *   skipped:{id:string,model:string|null,platform:number|null,known:boolean,files:number}[]}}
 */
export function importBiome(store, { library = path.join(os.homedir(), 'Library') } = {}) {
  const root = path.join(library, STREAM);
  let dirs;
  try {
    dirs = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch (err) {
    const reason = err.code === 'ENOENT' ? 'not-found' : err.code === 'EPERM' || err.code === 'EACCES' ? 'no-access' : 'error';
    return { ok: false, reason, devices: [], skipped: [], imported: 0 };
  }
  const { peers, readable } = devicePeers(store, library);
  const listing = [];
  for (const dir of dirs) {
    let files = [];
    try {
      files = fs.readdirSync(path.join(root, dir.name)).filter((f) => /^\d+$/.test(f)).sort((a, b) => Number(a) - Number(b));
    } catch {
      continue;
    }
    const peer = peers.get(dir.name) || null;
    listing.push({ id: dir.name, files, peer, kind: deviceKind(peer, readable) });
  }
  // Safety net: if the device list recognises none of the folders, do not throw everything away.
  const trustList = readable && listing.some((d) => d.kind);
  const devices = [];
  const skipped = [];
  let imported = 0;
  for (const dir of listing) {
    const kind = trustList ? dir.kind : 'iphone';
    const { peer, files } = dir;
    const meta = { id: dir.id, model: peer?.model || null, platform: peer?.platform ?? null, files: files.length };
    if (!kind) {
      // Not a phone, tablet or Mac: remove anything an earlier version imported from it.
      store.removeByExtPrefix(`biome:${dir.id}:`);
      skipped.push({ ...meta, known: Boolean(peer) });
      continue;
    }
    const otherMac = kind === 'mac';
    const full = path.join(root, dir.id);
    // Skip the work when nothing changed since the last import.
    const signature = kind + '|' + files.map((f) => {
      const st = fs.statSync(path.join(full, f));
      return `${f}:${st.size}:${Math.round(st.mtimeMs)}`;
    }).join('|');
    const stateKey = 'biome3:' + dir.id;
    const name = peer?.name || KIND_NAMES[kind];
    const prev = store.get(stateKey);
    if (prev?.signature === signature) {
      devices.push({ ...meta, name, kind, intervals: prev.intervals, first: prev.first ?? null, last: prev.last ?? null });
      continue;
    }
    let open = null;
    const rows = [];
    for (const f of files) {
      const res = stitch(readSegment(path.join(full, f)), open);
      open = res.open;
      for (const iv of res.closed) {
        // Anything longer than 6 hours is a missed "lost focus" event, not real use.
        if (iv.end - iv.start > 6 * 3600) continue;
        rows.push({
          // Another Mac only reports which app was in front, like this Mac's own history.
          source: otherMac ? 'mac-history' : 'iphone',
          device: name,
          start: appleToMs(iv.start),
          end: appleToMs(iv.end),
          app: store.name(iv.bundle) || prettyName(iv.bundle, null),
          bundle: iv.bundle,
          extId: `biome:${dir.id}:${Math.round(iv.start * 1000)}:${iv.bundle}`,
        });
      }
    }
    imported += store.upsertMany(rows);
    let first = null;
    let last = null;
    for (const r of rows) {
      if (first === null || r.start < first) first = r.start;
      if (last === null || r.end > last) last = r.end;
    }
    store.set(stateKey, { signature, intervals: rows.length, first, last });
    devices.push({ ...meta, name, kind, intervals: rows.length, first, last });
  }
  return { ok: true, listReadable: readable, devices, skipped, imported };
}
