import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';

// Write-then-rename keeps a crash mid-write from leaving truncated JSON, but
// only for a process crash: until the new file's data reaches the disk, a power
// loss or kernel panic right after the rename can leave the renamed file empty
// or partial. A state file read back that way is reset (after a .bak copy), so
// every counter is lost and the day's commits and issues are created again.
// Flushing the temp file before the rename closes that window; flushing the
// directory afterwards makes the rename itself survive the same crash.

// A filesystem that cannot flush a file at all (some network and FUSE mounts)
// reports one of these. Failing every save there would stop every run, while
// skipping the flush keeps the behavior those mounts had before.
const UNSUPPORTED_SYNC_CODES = new Set(['EINVAL', 'ENOTSUP', 'EOPNOTSUPP']);

const unsupported = (error) => UNSUPPORTED_SYNC_CODES.has(error?.code);

// Flushes a written file to disk. Opened read-write, since Windows refuses to
// flush a read-only handle. Any other failure (EIO) is thrown: the data may
// never reach the disk, so the save must report it rather than rename.
export function syncFileSync(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r+');
    fs.fsyncSync(fd);
  } catch (error) {
    if (!unsupported(error)) throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// Flushes the directory entry a rename just changed. Best effort: Windows and
// some filesystems cannot open or flush a directory, and the file itself is
// already complete on disk, so a failure here is not a failed save.
export function syncDirSync(dir) {
  let fd;
  try {
    fd = fs.openSync(dir, 'r');
    fs.fsyncSync(fd);
  } catch (_) {
    // Not supported here
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch (_) {}
    }
  }
}

export const syncParentDirSync = (filePath) => syncDirSync(path.dirname(filePath));

// Writes `data` to `<file>.<pid>.tmp`, flushes it, renames it over `filePath`
// and flushes the directory. A failed write, flush or rename removes the temp
// file before rethrowing, so repeated failures do not leave one orphaned file
// per process beside the target. The ledgers save through this: a ledger left
// empty by a power loss is read back as unreadable and replaced, dropping the
// head-SHA attempts, reply records and write budgets that keep automation from
// repeating its pushes and replies.
export function writeFileDurableSync(filePath, data) {
  const tmpFile = `${filePath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmpFile, data);
    syncFileSync(tmpFile);
    fs.renameSync(tmpFile, filePath);
  } catch (error) {
    try { fs.rmSync(tmpFile, { force: true }); } catch (_) {}
    throw error;
  }
  syncParentDirSync(filePath);
}

// The same two flushes for callers on fs/promises
export async function syncFile(filePath) {
  let handle;
  try {
    handle = await fsp.open(filePath, 'r+');
    await handle.sync();
  } catch (error) {
    if (!unsupported(error)) throw error;
  } finally {
    await handle?.close();
  }
}

export async function syncParentDir(filePath) {
  let handle;
  try {
    handle = await fsp.open(path.dirname(filePath), 'r');
    await handle.sync();
  } catch (_) {
    // Not supported here
  } finally {
    await handle?.close().catch(() => {});
  }
}
