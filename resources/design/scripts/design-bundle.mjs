import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

export const BUNDLE_NAME = 'dev-os-design.bundle.json';
const LIMIT = 2 * 1024 * 1024;
const same = (a, b) => !!a && !!b && a.dev === b.dev && a.ino === b.ino;
const stable = (a, b) => same(a, b) && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && a.mode === b.mode;
const changed = () => new Error('Design output directory or file changed during publication.');
const entry = file => {
  try { return fs.lstatSync(file); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
};
const directoryFlags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
const readFlags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;

function readDescriptor(fd, expected) {
  const before = fs.fstatSync(fd);
  if (!before.isFile() || before.size > LIMIT || expected && !same(before, expected)) throw changed();
  const bytes = Buffer.alloc(before.size);
  for (let offset = 0; offset < bytes.length;) {
    const count = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
    if (!count) throw changed();
    offset += count;
  }
  const after = fs.fstatSync(fd);
  if (!stable(before, after)) throw changed();
  return { bytes, identity: after };
}

export function readBundle(file, expectedIdentity) {
  const directory = path.dirname(path.resolve(file)), root = fs.realpathSync(directory), identity = fs.lstatSync(root);
  const guard = () => {
    const current = fs.lstatSync(root);
    if (!current.isDirectory() || !same(current, identity) || fs.realpathSync(directory) !== root) throw changed();
  };
  guard();
  const target = path.join(root, path.basename(file)), before = entry(target);
  if (!before?.isFile() || before.size > LIMIT) throw changed();
  let fd;
  try {
    fd = fs.openSync(target, readFlags);
    if (expectedIdentity && !same(before, expectedIdentity)) throw changed();
    const result = readDescriptor(fd, expectedIdentity ?? before);
    guard();
    const after = entry(target);
    if (!after?.isFile() || !stable(result.identity, after)) throw changed();
    return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(result.bytes));
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

export function makeBundlePublic(file, expected) {
  const target = path.resolve(file), directory = path.dirname(target), root = fs.realpathSync(directory), identity = fs.lstatSync(directory);
  const guard = () => {
    const current = fs.lstatSync(directory);
    if (!current.isDirectory() || !same(current, identity) || fs.realpathSync(directory) !== root) throw changed();
  };
  const before = entry(target);
  if (!before?.isFile() || before.nlink !== 1 || before.size > LIMIT) throw changed();
  let directoryFd, fd;
  try {
    guard();
    directoryFd = fs.openSync(root, directoryFlags);
    if (!same(identity, fs.fstatSync(directoryFd))) throw changed();
    fd = fs.openSync(target, readFlags);
    const original = readDescriptor(fd, before);
    const owned = original.identity;
    if (owned.nlink !== 1 || typeof process.getuid === 'function' && owned.uid !== process.getuid()
      || !isDeepStrictEqual(JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(original.bytes)), expected)) throw changed();
    const verifyEntry = mode => {
      guard();
      const current = entry(target), descriptor = fs.fstatSync(fd);
      if (!current?.isFile() || !same(current, owned) || !same(descriptor, owned) || current.nlink !== 1 || descriptor.nlink !== 1
        || mode !== undefined && ((current.mode & 0o777) !== mode || (descriptor.mode & 0o777) !== mode)) throw changed();
    };
    verifyEntry(); fs.fchmodSync(fd, 0o644); fs.fsyncSync(fd);
    verifyEntry();
    const actual = readDescriptor(fd, owned);
    if (!actual.bytes.equals(original.bytes) || (actual.identity.mode & 0o777) !== 0o644 || !stable(actual.identity, entry(target))) throw changed();
    fs.fsyncSync(directoryFd); verifyEntry(0o644);
  } finally {
    try { if (fd !== undefined) fs.closeSync(fd); }
    finally { if (directoryFd !== undefined) fs.closeSync(directoryFd); }
  }
}

export class BundlePublicationError extends Error {
  constructor(publication, cause) {
    super('Design bundle publication failed.', { cause });
    this.publication = publication;
  }
}

export function publishBundle(outDir, output) {
  const bytes = Buffer.from(JSON.stringify(output, null, 2) + '\n');
  if (bytes.length > LIMIT) throw new BundlePublicationError('not-published', new Error('Design bundle exceeds the output limit.'));
  const requested = path.resolve(outDir), previousDirectory = process.cwd();
  const descriptors = [], directories = [];
  let rootFd, rootIdentity, temporary, temporaryIdentity, original, published = false, attempted = false, failure;
  const cwdGuard = () => {
    if (!rootIdentity || !same(fs.lstatSync('.'), rootIdentity) || !same(fs.fstatSync(rootFd), rootIdentity)) throw changed();
  };
  let guard = () => {};
  const verifyTarget = () => {
    guard(); cwdGuard();
    const current = entry(BUNDLE_NAME);
    if (!current?.isFile() || !same(current, temporaryIdentity)) throw changed();
    let fd;
    try {
      fd = fs.openSync(BUNDLE_NAME, readFlags);
      const actual = readDescriptor(fd, temporaryIdentity);
      if (!actual.bytes.equals(bytes) || !stable(actual.identity, entry(BUNDLE_NAME)) || (actual.identity.mode & 0o777) !== 0o600) throw changed();
    } finally { if (fd !== undefined) fs.closeSync(fd); }
    guard(); cwdGuard();
  };
  try {
    let parent = requested;
    const missing = [];
    while (!entry(parent)) { missing.unshift(path.basename(parent)); parent = path.dirname(parent); }
    if (parent === requested && !fs.lstatSync(parent).isDirectory()) throw changed();
    const canonicalParent = fs.realpathSync(parent);
    for (let current = canonicalParent;; current = path.dirname(current)) {
      const identity = fs.lstatSync(current);
      if (!identity.isDirectory()) throw changed();
      directories.push([current, identity]);
      if (current === path.dirname(current)) break;
    }
    const parentIdentity = directories[0][1];
    rootFd = fs.openSync(canonicalParent, directoryFlags); descriptors.push(rootFd);
    if (!same(parentIdentity, fs.fstatSync(rootFd))) throw changed();
    // Relative leaf operations remain in this directory inode if its path is replaced.
    process.chdir(canonicalParent); rootIdentity = parentIdentity; cwdGuard();
    guard = () => {
      if (fs.realpathSync(parent) !== canonicalParent) throw changed();
      for (const [directory, identity] of directories) {
        const current = fs.lstatSync(directory);
        if (!current.isDirectory() || !same(current, identity)) throw changed();
      }
    };
    let canonicalRoot = canonicalParent;
    for (const name of missing) {
      guard(); cwdGuard();
      fs.mkdirSync(name, { mode: 0o700 });
      const identity = fs.lstatSync(name);
      if (!identity.isDirectory()) throw changed();
      const fd = fs.openSync(name, directoryFlags); descriptors.push(fd);
      if (!same(identity, fs.fstatSync(fd))) throw changed();
      fs.fsyncSync(rootFd);
      process.chdir(name); rootFd = fd; rootIdentity = identity; cwdGuard();
      canonicalRoot = path.join(canonicalRoot, name); directories.push([canonicalRoot, identity]);
    }
    const parentGuard = guard;
    guard = () => {
      parentGuard();
      const current = fs.lstatSync(requested);
      if (!current.isDirectory() || !same(current, rootIdentity) || fs.realpathSync(requested) !== canonicalRoot) throw changed();
    };
    guard(); cwdGuard();
    original = entry(BUNDLE_NAME);
    if (original && !original.isFile()) throw changed();
    temporary = `${BUNDLE_NAME}.${randomUUID()}.tmp`;
    const fd = fs.openSync(temporary, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600); descriptors.push(fd);
    temporaryIdentity = fs.fstatSync(fd);
    if (!temporaryIdentity.isFile() || !same(temporaryIdentity, entry(temporary))) throw changed();
    guard(); cwdGuard();
    for (let offset = 0; offset < bytes.length;) {
      const count = fs.writeSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) throw new Error('Design bundle write did not make progress.');
      offset += count;
    }
    fs.fchmodSync(fd, 0o600); fs.fsyncSync(fd);
    if (!readDescriptor(fd, temporaryIdentity).bytes.equals(bytes)) throw changed();
    guard(); cwdGuard();
    if (!same(temporaryIdentity, entry(temporary))) throw changed();
    const current = entry(BUNDLE_NAME);
    if (original ? !current || !stable(original, current) : current) throw changed();
    attempted = true; fs.renameSync(temporary, BUNDLE_NAME); published = true;
    verifyTarget(); fs.fsyncSync(rootFd); verifyTarget();
  } catch (error) { failure = error; }
  finally {
    if (failure && attempted && !published) {
      try {
        cwdGuard();
        const target = entry(BUNDLE_NAME), candidate = entry(temporary);
        published = same(temporaryIdentity, target);
        if (!published && same(temporaryIdentity, candidate) && (original ? stable(original, target) : !target)) attempted = false;
      }
      catch { /* An uncertain rename preserves every candidate. */ }
    }
    if (!published && !attempted && temporaryIdentity) {
      try { cwdGuard(); if (same(temporaryIdentity, entry(temporary))) fs.unlinkSync(temporary); }
      catch (error) { failure ??= error; }
    }
    for (const fd of descriptors.reverse()) {
      try { fs.closeSync(fd); } catch (error) { failure ??= error; }
    }
    try { process.chdir(previousDirectory); } catch (error) { failure ??= error; }
  }
  if (failure) {
    let publication = attempted ? 'publication-unknown' : 'not-published';
    if (published) {
      try { guard(); if (JSON.stringify(readBundle(path.join(requested, BUNDLE_NAME), temporaryIdentity)) === JSON.stringify(output)) publication = 'published-verified'; }
      catch { /* Readback must use the originally requested directory. */ }
    }
    throw new BundlePublicationError(publication, failure);
  }
}
