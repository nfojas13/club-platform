import fs from 'node:fs';
import path from 'node:path';

/** These folders hold only generated files; anything else in them is a leftover. */
const GENERATED_FOLDERS = ['generated', 'src/generated', 'csharp/Club.Contracts/Generated'];

/** Path relative to the package, with forward slashes, and the exact content. */
export type Output = ReadonlyMap<string, string>;

const listFiles = (root: string): string[] =>
  GENERATED_FOLDERS.map((folder) => path.join(root, folder))
    .filter((folder) => fs.existsSync(folder))
    .flatMap((folder) => fs.readdirSync(folder, { recursive: true, withFileTypes: true }))
    .filter((entry) => !entry.isDirectory())
    .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)))
    .map((file) => file.replaceAll('\\', '/'));

export function findDrift(root: string, expected: Output): string[] {
  const actual = new Set(listFiles(root));
  const problems = [...expected].flatMap(([file, content]) => {
    if (!actual.has(file)) return [`missing: ${file}`];
    return fs.readFileSync(path.join(root, file), 'utf8') === content ? [] : [`differs: ${file}`];
  });
  const leftovers = [...actual].filter((file) => !expected.has(file));
  return [...problems, ...leftovers.map((file) => `leftover: ${file}`)];
}

export function writeOutput(root: string, expected: Output): void {
  for (const folder of GENERATED_FOLDERS) {
    fs.rmSync(path.join(root, folder), { recursive: true, force: true });
  }
  for (const [file, content] of expected) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
  }
}
