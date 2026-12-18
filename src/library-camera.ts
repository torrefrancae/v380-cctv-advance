import fs from "node:fs";

/** `id` set means the library is one camera. Untagged files belong to `legacy`. */
export interface LibraryCamera {
  id: number;
  legacy: boolean;
}

export function sameLibraryCamera(stored: number | undefined, camera?: LibraryCamera): boolean {
  if (!camera?.id) return true;
  if (stored && stored > 0) return stored === camera.id;
  return camera.legacy;
}

export function readSidecarCamera(file: string): number | undefined {
  try {
    const raw = JSON.parse(fs.readFileSync(`${file}.json`, "utf8")) as { cameraId?: number };
    const id = Number(raw.cameraId);
    return Number.isInteger(id) && id > 0 ? id : undefined;
  } catch {
    return undefined;
  }
}
