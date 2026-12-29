import fs from 'node:fs';
import path from 'node:path';

/**
 * Detects whether the combined 'monorise' package is installed by walking up
 * the directory tree. This handles monorepo setups where dependencies are
 * hoisted to the root node_modules.
 */
export function detectCombinedPackage(startDir: string): boolean {
  let dir = startDir;
  while (true) {
    if (fs.existsSync(path.join(dir, 'node_modules', 'monorise'))) {
      return true;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break; // reached filesystem root
    dir = parent;
  }
  return false;
}

/**
 * The `monorise` this CLI is part of, as npm installs it: `monorise@<version>`,
 * so a new project gets the version its templates are for. Just `monorise` when
 * the CLI runs on its own.
 */
export function ownPackage(startDir: string): string {
  let dir = startDir;
  while (true) {
    const file = path.join(dir, 'package.json');
    if (fs.existsSync(file)) {
      const { name, version } = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (name) return name === 'monorise' ? `monorise@${version}` : 'monorise';
    }
    const parent = path.dirname(dir);
    if (parent === dir) return 'monorise';
    dir = parent;
  }
}
