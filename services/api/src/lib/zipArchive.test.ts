import assert from "node:assert/strict";
import test from "node:test";
import { deflateRawSync } from "node:zlib";
import { readZipEntries, ZipArchiveError } from "./zipArchive.js";

/**
 * A zip whose central directory states `listedSize` for every entry, whatever the entry really
 * unpacks to. Deflated unless `store`. CRCs are left 0; the reader doesn't check them.
 */
function zipListing(entries: Array<{ name: string; bytes: Uint8Array; listedSize: number; store?: boolean }>): Uint8Array {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    const data = entry.store ? Buffer.from(entry.bytes) : deflateRawSync(entry.bytes);
    const method = entry.store ? 0 : 8;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(entry.listedSize, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(entry.listedSize, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, data);
    centrals.push(central, name);
    offset += 30 + name.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(directory.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, directory, eocd]));
}

const limits = { maxEntries: 10, maxEntryBytes: 1000, maxTotalBytes: 150 };
const corrupt = (err: unknown) => err instanceof ZipArchiveError && /Couldn't read/.test(err.message);

test("zip reader reads entries whose listed size matches their contents", () => {
  const bytes = new Uint8Array(100).fill(65);
  const entries = readZipEntries(
    zipListing([
      { name: "a.gpx", bytes, listedSize: 100 },
      { name: "b.gpx", bytes: bytes.subarray(0, 40), listedSize: 40, store: true }
    ]),
    limits
  );
  assert.deepEqual(
    entries.map((entry) => [entry.name, entry.bytes?.length]),
    [
      ["a.gpx", 100],
      ["b.gpx", 40]
    ]
  );
});

test("zip reader keeps the unpacked total within its cap when entries list a smaller size", () => {
  const bytes = new Uint8Array(100).fill(65);
  const upload = zipListing([1, 2, 3, 4, 5].map((n) => ({ name: `${n}.gpx`, bytes, listedSize: 1 })));
  assert.throws(() => readZipEntries(upload, limits), corrupt);
});

test("zip reader refuses a stored entry whose listed size differs from its data", () => {
  const upload = zipListing([{ name: "a.gpx", bytes: new Uint8Array(100), listedSize: 1, store: true }]);
  assert.throws(() => readZipEntries(upload, limits), corrupt);
});

test("zip reader refuses a deflated entry that unpacks to less than its listed size", () => {
  const upload = zipListing([{ name: "a.gpx", bytes: new Uint8Array(10), listedSize: 50 }]);
  assert.throws(() => readZipEntries(upload, limits), corrupt);
});

test("zip reader reads an empty entry", () => {
  const entries = readZipEntries(zipListing([{ name: "a.gpx", bytes: new Uint8Array(0), listedSize: 0 }]), limits);
  assert.equal(entries[0]?.bytes?.length, 0);
});
