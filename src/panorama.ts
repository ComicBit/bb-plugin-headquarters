import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { createHash } from "node:crypto";

/** The dashboard re-encodes uploads before sending them; this bounds what the server will keep. */
export const PANORAMA_MAX_BYTES = 8 * 1024 * 1024;
export type PanoramaMime = "image/jpeg" | "image/png" | "image/webp";
export interface StoredPanorama { mime: PanoramaMime; bytes: Buffer; version: string }

/** The image type its leading bytes prove, or null; the declared type is never trusted. */
export function sniffPanorama(bytes: Buffer): PanoramaMime | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (bytes.length >= 12 && bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  return null;
}

/** Free pages left by replaced pictures beyond this are handed back to the filesystem. */
export const PANORAMA_RECLAIM_BYTES = 1024 * 1024;

/** The operator's uploaded dashboard picture: one row in the plugin's own database, replaced on every upload. */
export function createPanoramaStore(bb: BbPluginApi) {
  let ready = false;
  const db = () => {
    const handle = bb.storage.database();
    if (!ready) {
      bb.storage.migrate(handle, ["CREATE TABLE panorama (id INTEGER PRIMARY KEY CHECK (id = 1), mime TEXT NOT NULL, bytes BLOB NOT NULL, version TEXT NOT NULL)"]);
      ready = true;
      reclaim();
    }
    return handle;
  };
  /** A replaced picture leaves its pages free inside the file; past the threshold the file is compacted. */
  function reclaim(): void {
    const handle = bb.storage.database();
    const free = (handle.pragma("freelist_count", { simple: true }) as number) * (handle.pragma("page_size", { simple: true }) as number);
    if (free > PANORAMA_RECLAIM_BYTES) handle.exec("VACUUM");
  }
  function version(): string | null {
    return (db().prepare("SELECT version FROM panorama WHERE id = 1").get() as { version: string } | undefined)?.version ?? null;
  }
  return {
    get(): StoredPanorama | null {
      return (db().prepare("SELECT mime, bytes, version FROM panorama WHERE id = 1").get() as StoredPanorama | undefined) ?? null;
    },
    version,
    /** Stores base64 image data; throws with operator copy when it is not a supported image or too large. */
    set(base64: string): string {
      const bytes = Buffer.from(base64, "base64");
      if (bytes.length === 0) throw new Error("The picture is empty.");
      if (bytes.length > PANORAMA_MAX_BYTES) throw new Error("The picture is larger than 8 MB.");
      const mime = sniffPanorama(bytes);
      if (!mime) throw new Error("Use a JPEG, PNG or WebP picture.");
      const next = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
      // Re-uploading the stored picture changes nothing.
      if (version() === next) return next;
      db().prepare("INSERT INTO panorama (id, mime, bytes, version) VALUES (1, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET mime = excluded.mime, bytes = excluded.bytes, version = excluded.version").run(mime, bytes, next);
      reclaim();
      return next;
    },
    /** Forgets the uploaded picture, so the packaged one shows again; false when none was uploaded. */
    clear(): boolean {
      const removed = db().prepare("DELETE FROM panorama WHERE id = 1").run().changes > 0;
      if (removed) reclaim();
      return removed;
    },
  };
}
