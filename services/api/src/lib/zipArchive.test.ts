import assert from "node:assert/strict";
import test from "node:test";
import { testZip } from "./testZip.js";
import { readZipEntries, ZipArchiveError } from "./zipArchive.js";

const limits = { maxEntries: 10, maxEntryBytes: 1000, maxTotalBytes: 150 };
const corrupt = (err: unknown) => err instanceof ZipArchiveError && /Couldn't read/.test(err.message);

test("zip reader reads entries whose listed size matches their contents", () => {
  const bytes = new Uint8Array(100).fill(65);
  const entries = readZipEntries(
    testZip([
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
  const upload = testZip([1, 2, 3, 4, 5].map((n) => ({ name: `${n}.gpx`, bytes, listedSize: 1 })));
  assert.throws(() => readZipEntries(upload, limits), corrupt);
});

test("zip reader refuses a stored entry whose listed size differs from its data", () => {
  const upload = testZip([{ name: "a.gpx", bytes: new Uint8Array(100), listedSize: 1, store: true }]);
  assert.throws(() => readZipEntries(upload, limits), corrupt);
});

test("zip reader refuses a deflated entry that unpacks to less than its listed size", () => {
  const upload = testZip([{ name: "a.gpx", bytes: new Uint8Array(10), listedSize: 50 }]);
  assert.throws(() => readZipEntries(upload, limits), corrupt);
});

test("zip reader reads an empty entry", () => {
  const entries = readZipEntries(testZip([{ name: "a.gpx", bytes: new Uint8Array(0), listedSize: 0 }]), limits);
  assert.equal(entries[0]?.bytes?.length, 0);
});
