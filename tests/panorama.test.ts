import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createPanoramaStore, PANORAMA_RECLAIM_BYTES } from "../src/panorama.js";

/** A JPEG-signed buffer of `size` bytes; `fill` makes distinct pictures. */
function jpeg(size: number, fill: number): string {
  const bytes = Buffer.alloc(size, fill);
  bytes.set([0xff, 0xd8, 0xff]);
  return bytes.toString("base64");
}

test("re-uploading the stored picture writes nothing", () => {
  const { bb } = createFakePluginHost();
  const store = createPanoramaStore(bb);
  const version = store.set(jpeg(4_096, 1));
  const changes = () => Number(bb.storage.database().prepare("SELECT total_changes()").pluck().get());
  const before = changes();
  assert.equal(store.set(jpeg(4_096, 1)), version);
  assert.equal(changes(), before);
  assert.equal(store.version(), version);
});

test("replacing a large picture hands its freed pages back to the filesystem", () => {
  const { bb } = createFakePluginHost();
  const store = createPanoramaStore(bb);
  store.set(jpeg(PANORAMA_RECLAIM_BYTES * 2, 1));
  const small = store.set(jpeg(4_096, 2));
  assert.equal(bb.storage.database().pragma("freelist_count", { simple: true }), 0);
  assert.equal(store.get()?.version, small);
  assert.equal(store.get()?.bytes.length, 4_096);
});
