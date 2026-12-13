import { readFileSync, statSync } from 'node:fs';

const MOUNT_INFO_PATH = '/proc/self/mountinfo';

/** The mounts of this process, as far as removal has to respect them. */
export interface MountTable {
  /** A mount is attached at this exact path. */
  isMountPoint(path: string): boolean;
  /** This directory or file is mounted somewhere, here or at another path. */
  isMounted(path: string): boolean;
}

function identity(path: string): string | undefined {
  try {
    const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
    return stat ? `${stat.dev}:${stat.ino}` : undefined;
  } catch {
    return undefined;
  }
}

/** mountinfo escapes space, tab, newline and backslash as three octal digits. */
function unescape(field: string): string {
  return field.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
}

/**
 * Reads the mount table of this process. A system without `/proc` (macOS,
 * Windows) reports no mounts.
 */
export function readMountTable(): MountTable {
  let text = '';
  try {
    text = readFileSync(MOUNT_INFO_PATH, 'utf8');
  } catch {
    // No mount table: nothing below is treated as mounted.
  }
  const points = new Set<string>();
  const mounted = new Set<string>();
  for (const line of text.split('\n')) {
    const field = line.split(' ')[4];
    if (!field) continue;
    const point = unescape(field);
    points.add(point);
    // A bind mount shows the inode of its source, so the source is found by identity.
    const id = identity(point);
    if (id) mounted.add(id);
  }
  return {
    isMountPoint: (path) => points.has(path),
    isMounted: (path) => {
      const id = identity(path);
      return !!id && mounted.has(id);
    },
  };
}
