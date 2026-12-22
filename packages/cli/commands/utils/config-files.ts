import fs from 'node:fs';
import path from 'node:path';

/**
 * Lists the entity config files in `configDir` and its subdirectories, so a
 * large project can group related entities, e.g. `payment/order.ts` and
 * `payment/refund.ts`.
 *
 * `isConfigFile` receives each file's base name. Entries whose name starts
 * with `.` are skipped, and symlinked directories are not followed. A
 * symlinked config file whose target is missing is an error that names it.
 *
 * Returns paths relative to `configDir`, joined with `/` so they can be used
 * in generated import paths, and sorted so the output doesn't depend on the
 * order the filesystem lists them in.
 */
export function listConfigFiles(
  configDir: string,
  isConfigFile: (fileName: string) => boolean,
): string[] {
  const files: string[] = [];

  const walk = (relativeDir: string) => {
    const entries = fs.readdirSync(path.join(configDir, relativeDir), {
      withFileTypes: true,
    });
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const relativePath = relativeDir
        ? `${relativeDir}/${entry.name}`
        : entry.name;
      if (entry.isDirectory()) {
        walk(relativePath);
      } else if (
        isConfigFile(entry.name) &&
        (entry.isFile() ||
          (entry.isSymbolicLink() && isSymlinkedFile(configDir, relativePath)))
      ) {
        files.push(relativePath);
      }
    }
  };

  walk('');
  return files.sort();
}

function isSymlinkedFile(configDir: string, relativePath: string): boolean {
  const linkPath = path.join(configDir, relativePath);
  try {
    return fs.statSync(linkPath).isFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(
        `${relativePath} in configDir is a symlink to ${fs.readlinkSync(linkPath)}, which doesn't exist. Fix or remove the link.`,
      );
    }
    throw error;
  }
}
