import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/core/store.js';
import { readSegb } from '../src/core/collectors/segb.js';
import { parseTransition, stitch, importBiome } from '../src/core/collectors/biome.js';
import { focusRecord, writeSegbV1, writeSegbV2 } from './helpers/segb.js';

const T0 = 800_000_000; // seconds since 2001
const records = [
  { data: focusRecord(T0, 'com.burbn.instagram', true) },
  { data: Buffer.alloc(13), state: 3 }, // deleted record, must be ignored
  { data: focusRecord(T0 + 90.5, 'com.burbn.instagram', false) },
  { data: focusRecord(T0 + 100, 'com.apple.MobileSMS', true) },
  { data: focusRecord(T0 + 130, 'com.zillow.ZillowMap', true) },
  { data: focusRecord(T0 + 400, 'com.zillow.ZillowMap', false) },
];

for (const [name, write] of [['v1', writeSegbV1], ['v2', writeSegbV2]]) {
  test(`SEGB ${name}: reads every record, checks CRCs, keeps states`, () => {
    const recs = readSegb(write(records));
    assert.equal(recs.length, records.length);
    assert.ok(recs.every((r) => r.crcOk));
    assert.deepEqual(recs.map((r) => r.state), [1, 3, 1, 1, 1, 1]);
    assert.deepEqual(parseTransition(recs[0].data), { time: T0, bundle: 'com.burbn.instagram', gained: true });
    assert.deepEqual(parseTransition(recs[2].data), { time: T0 + 90.5, bundle: 'com.burbn.instagram', gained: false });
  });
}

test('SEGB: a damaged record fails its CRC', () => {
  const buf = writeSegbV2(records);
  buf[32 + 8 + 20] ^= 0xff;
  assert.equal(readSegb(buf)[0].crcOk, false);
  assert.throws(() => readSegb(Buffer.from('nope')));
});

test('stitch: focus changes become usage intervals', () => {
  const t = (time, bundle, gained) => ({ time, bundle, gained });
  const { closed, open } = stitch([
    t(0, 'a', true), t(5, 'a', true), // repeated gain keeps the first start
    t(60, 'a', false),
    t(100, 'b', true), t(130, 'c', true), // switching apps closes the previous one
    t(200, 'x', false), // a stray "lost" for another app changes nothing
  ]);
  assert.deepEqual(closed, [{ bundle: 'a', start: 0, end: 60 }, { bundle: 'b', start: 100, end: 130 }]);
  assert.deepEqual(open, { bundle: 'c', start: 130 });
});

test('importBiome: reads a device folder into iPhone segments and is safe to repeat', () => {
  const lib = fs.mkdtempSync(path.join(os.tmpdir(), 'wdmtg-lib-'));
  const dir = path.join(lib, 'Biome/streams/restricted/App.InFocus/remote/DEVICE-1');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '700000000000000'), writeSegbV2(records.slice(0, 4)));
  // the interval that is open at the end of the first file is closed by the second file
  fs.writeFileSync(path.join(dir, '700000500000000'), writeSegbV1(records.slice(4)));
  fs.writeFileSync(path.join(dir, 'tombstone'), 'ignored');

  const store = new Store();
  const first = importBiome(store, { library: lib });
  assert.equal(first.ok, true);
  assert.equal(first.devices.length, 1);
  const segs = store.range(0, Number.MAX_SAFE_INTEGER);
  assert.deepEqual(segs.map((s) => [s.app, (s.end - s.start) / 1000]), [['Instagram', 90.5], ['Messages', 30], ['Zillow', 270]]);
  assert.equal(new Date(segs[0].start).toISOString(), '2026-05-09T06:13:20.000Z');

  importBiome(store, { library: lib });
  fs.appendFileSync(path.join(dir, 'tombstone'), 'x');
  store.set('biome3:DEVICE-1', null); // force a full re-read
  importBiome(store, { library: lib });
  assert.equal(store.count('iphone'), 3, 'no duplicates');
  fs.rmSync(lib, { recursive: true });
});

test('importBiome: explains itself when the data is not there', () => {
  const res = importBiome(new Store(), { library: '/nonexistent' });
  assert.deepEqual([res.ok, res.reason], [false, 'not-found']);
});

function library(devices, { peers = null, models = null } = {}) {
  const lib = fs.mkdtempSync(path.join(os.tmpdir(), 'wdmtg-lib-'));
  const stream = path.join(lib, 'Biome/streams/restricted/App.InFocus/remote');
  for (const id of devices) {
    fs.mkdirSync(path.join(stream, id), { recursive: true });
    fs.writeFileSync(path.join(stream, id, '700000000000000'), writeSegbV2(records.slice(0, 3)));
  }
  if (peers) {
    fs.mkdirSync(path.join(lib, 'Biome/sync'), { recursive: true });
    const db = new DatabaseSync(path.join(lib, 'Biome/sync/sync.db'));
    db.exec('CREATE TABLE DevicePeer (device_identifier TEXT, ids_device_identifier TEXT, name TEXT, platform INTEGER)');
    const ins = db.prepare('INSERT INTO DevicePeer VALUES (?, ?, ?, ?)');
    for (const [id, name, platform] of peers) ins.run(id, 'ids-' + id, name, platform);
    db.close();
  }
  if (models) {
    fs.mkdirSync(path.join(lib, 'Application Support/Knowledge'), { recursive: true });
    const db = new DatabaseSync(path.join(lib, 'Application Support/Knowledge/knowledgeC.db'));
    db.exec('CREATE TABLE ZSYNCPEER (Z_PK INTEGER PRIMARY KEY, ZRAPPORTID TEXT, ZMODEL TEXT)');
    const ins = db.prepare('INSERT INTO ZSYNCPEER (ZRAPPORTID, ZMODEL) VALUES (?, ?)');
    for (const [id, model] of Object.entries(models)) ins.run('ids-' + id, model);
    db.close();
  }
  return lib;
}

test('importBiome: only real iPhones, iPads and Macs count; watches, TVs and unknown folders are left out', () => {
  const lib = library(['PHONE-A', 'PHONE-B', 'IPAD', 'MAC-2', 'TV', 'WATCH', 'OLD-PHONE-GONE'], {
    peers: [['PHONE-A', 'Personal iPhone', 2], ['PHONE-B', null, 2], ['IPAD', null, 2], ['MAC-2', null, 4], ['TV', 'Living Room', 5], ['WATCH', null, 2]],
    models: { 'PHONE-A': 'iPhone17,1', IPAD: 'iPad14,3', 'MAC-2': 'Mac15,6', WATCH: 'Watch7,2' },
  });
  const store = new Store();
  // An earlier version imported the watch as if it were a phone: that must be cleaned up.
  store.upsert({ source: 'iphone', start: 1, end: 2, bundle: 'x', extId: 'biome:WATCH:1:x' });
  const res = importBiome(store, { library: lib });
  assert.equal(res.listReadable, true);
  assert.deepEqual(res.devices.map((d) => [d.id, d.kind, d.name]).sort(), [
    ['IPAD', 'ipad', 'iPad'], ['MAC-2', 'mac', 'Other Mac'], ['PHONE-A', 'iphone', 'Personal iPhone'], ['PHONE-B', 'iphone', 'iPhone'],
  ]);
  assert.deepEqual(res.skipped.map((d) => [d.id, d.known]).sort(), [['OLD-PHONE-GONE', false], ['TV', true], ['WATCH', true]]);
  const segs = store.range(0, Number.MAX_SAFE_INTEGER);
  assert.deepEqual(segs.map((x) => [x.source, x.device]).sort(), [['iphone', 'Personal iPhone'], ['iphone', 'iPad'], ['iphone', 'iPhone'], ['mac-history', 'Other Mac']].sort());
  assert.ok(res.devices.every((d) => d.first && d.last && d.last > d.first));
  // Second run: nothing changed, same answer, no duplicates.
  const again = importBiome(store, { library: lib });
  assert.equal(again.devices.length, 4);
  assert.equal(store.range(0, Number.MAX_SAFE_INTEGER).length, 4);
  fs.rmSync(lib, { recursive: true });
});

test('importBiome: if the device list matches none of the folders, keep the data instead of dropping it', () => {
  const lib = library(['A', 'B'], { peers: [['SOMETHING-ELSE', null, 2]] });
  const store = new Store();
  const res = importBiome(store, { library: lib });
  assert.equal(res.devices.length, 2);
  assert.equal(store.count('iphone'), 2);
  fs.rmSync(lib, { recursive: true });
});
