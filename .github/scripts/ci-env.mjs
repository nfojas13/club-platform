// Writes .env and .env.admin for a CI run from the two example files, with random throwaway values.
// No repository secret is involved. Every value is masked in the job log before it is used.
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const repo = resolve(import.meta.dirname, '../..');
// Another folder only to try the script on a developer's machine.
const target = resolve(process.argv[2] ?? repo);

function secret(bytes, encoding) {
  const value = randomBytes(bytes).toString(encoding);
  if (process.env.GITHUB_ACTIONS === 'true') console.log(`::add-mask::${value}`);
  return value;
}

/** Replaces `from` once. It fails when the example no longer has it, instead of leaving a gap. */
function fill(text, from, to) {
  if (!from.test(text)) throw new Error(`The example file has nothing that matches ${from}`);
  return text.replace(from, () => to);
}

function write(name, fills) {
  const file = join(target, name);
  if (existsSync(file)) throw new Error(`${file} exists. This script never overwrites one.`);
  let text = readFileSync(join(repo, `${name}.example`), 'utf8');
  for (const [from, to] of fills) text = fill(text, from, to);
  writeFileSync(file, text, { mode: 0o600 });
}

const password = () => secret(24, 'hex');
const redis = password();

write('.env', [
  [/^REDIS_PASSWORD=$/m, `REDIS_PASSWORD=${redis}`],
  [/<APP_PASSWORD>/, password()],
  [/<REDIS_PASSWORD>/, redis],
  [/^AUTH_JWT_SIGNING_KEY=$/m, `AUTH_JWT_SIGNING_KEY=${secret(48, 'base64')}`],
  [/^AUTH_IDENTIFIER_HMAC_KEY=$/m, `AUTH_IDENTIFIER_HMAC_KEY=${secret(48, 'base64')}`],
]);
write('.env.admin', [
  [/^POSTGRES_SUPERUSER_PASSWORD=$/m, `POSTGRES_SUPERUSER_PASSWORD=${password()}`],
  [/<MIGRATOR_PASSWORD>/, password()],
]);
console.log('Wrote .env and .env.admin with throwaway values.');
