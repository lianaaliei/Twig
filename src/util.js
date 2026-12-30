import fs from 'node:fs';

/** An error meant for the user: printed without a stack trace. */
export class TwigError extends Error {}

export const die = (msg) => { throw new TwigError(msg); };

/** Bytewise (UTF-8) path comparison, which is the order Git uses everywhere. */
export const comparePaths = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));

/** Diff/merge work on latin1 "binary strings" so arbitrary bytes round-trip losslessly. */
export const toBin = (buf) => buf.toString('latin1');
export const fromBin = (str) => Buffer.from(str, 'latin1');
/** Embed a normal (UTF-16) JS string such as a path into a latin1 binary string. */
export const utf8ToBin = (str) => Buffer.from(str, 'utf8').toString('latin1');

export const isBinary = (buf) => buf.subarray(0, 8000).includes(0);

export function atomicWrite(file, data, mode) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data, mode === undefined ? undefined : { mode });
  fs.renameSync(tmp, file);
}
