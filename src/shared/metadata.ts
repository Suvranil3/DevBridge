import { readFileSync } from 'node:fs';

export const APP_NAME = 'devbridge';
export const APP_DESCRIPTION =
  'Secure AI-to-IDE Communication and Orchestration Bridge';

export interface PackageMetadata {
  readonly name: string;
  readonly version: string;
  readonly description: string;
}

/**
 * Reads package metadata from the root package.json relative to the compiled
 * module location so version output stays synchronized with package.json.
 */
export function getPackageMetadata(): PackageMetadata {
  const packageJsonUrl = new URL('../../package.json', import.meta.url);
  const rawJson = readFileSync(packageJsonUrl, 'utf8');
  const parsed: unknown = JSON.parse(rawJson);

  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error('Invalid package.json format: expected a JSON object.');
  }

  const record = parsed as Record<string, unknown>;
  const name =
    typeof record['name'] === 'string' && record['name'].length > 0
      ? record['name']
      : APP_NAME;
  const version = record['version'];
  const description =
    typeof record['description'] === 'string' &&
    record['description'].length > 0
      ? record['description']
      : APP_DESCRIPTION;

  if (typeof version !== 'string' || version.length === 0) {
    throw new Error('Invalid package.json: missing string "version" field.');
  }

  return { name, version, description };
}
