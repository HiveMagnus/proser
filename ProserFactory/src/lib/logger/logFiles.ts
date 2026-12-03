import fs from 'fs';
import path from 'path';

/** `backend.log` on 3 December 2026 becomes `backend-20261203.log`. */
export function withDateSuffix(fileName: string, d: Date = new Date()): string {
  const ymd = d.toISOString().slice(0, 10).replace(/-/g, '');
  const parsed = path.parse(fileName);
  return `${parsed.name}-${ymd}${parsed.ext || '.log'}`;
}

/**
 * Create the log file readable by its owner only, before the logger opens it,
 * and tighten a file an earlier release created with wider permissions.
 */
export function prepareOwnerOnlyLogFile(file: string): void {
  try {
    fs.closeSync(fs.openSync(file, 'a', 0o600));
    fs.chmodSync(file, 0o600);
  } catch {
    // Logging stays best effort: the destination reports its own open failure.
  }
}

/** Retention in hours from an environment value, at least one hour. */
export function retentionHours(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? '', 10);
  return Math.max(1, Number.isFinite(parsed) && parsed > 0 ? parsed : fallback);
}

/**
 * Remove dated log files of one base name (`backend.log` → `backend-*.log`)
 * last written before the retention window. The file in use is never removed.
 * Returns the names removed.
 */
export function pruneDatedLogFiles(directory: string, fileName: string, hours: number, keep: string, now: number = Date.now()): string[] {
  const removed: string[] = [];
  const parsed = path.parse(fileName);
  const extension = parsed.ext || '.log';
  const cutoff = now - hours * 60 * 60 * 1000;
  let entries: string[];
  try { entries = fs.readdirSync(directory); } catch { return removed; }
  for (const entry of entries) {
    if (entry === keep || !entry.startsWith(`${parsed.name}-`) || !entry.endsWith(extension)) continue;
    if (!/^\d{8}$/.test(entry.slice(parsed.name.length + 1, entry.length - extension.length))) continue;
    const target = path.join(directory, entry);
    try {
      const stat = fs.lstatSync(target);
      if (!stat.isFile() || stat.mtimeMs >= cutoff) continue;
      fs.unlinkSync(target);
      removed.push(entry);
    } catch {
      // Another process may have removed it first.
    }
  }
  return removed;
}
