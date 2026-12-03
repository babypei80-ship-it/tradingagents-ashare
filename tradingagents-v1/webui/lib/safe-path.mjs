import { realpath } from 'node:fs/promises';
import nodePath from 'node:path';

export function isInside(root, target, path = nodePath) {
  const rel = path.relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

export function resolveInside(root, name, path = nodePath) {
  if (path.isAbsolute(name) || name.split(/[\\/]/).includes('..')) return null;
  const target = path.resolve(root, name);
  return isInside(root, target, path) ? target : null;
}

export async function safePath(root, name = '.') {
  const candidate = resolveInside(root, name);
  if (candidate === null) return null;
  const base = await realpath(root);
  const target = await realpath(candidate);
  const within = isInside(base, target);
  return within && (target !== base || name === '.') ? target : null;
}
