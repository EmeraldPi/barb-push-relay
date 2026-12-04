import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import packageJson from '../package.json';

function minimumVersion(range: string): number[] {
  const match = /^>=(\d+)\.(\d+)\.(\d+)$/.exec(range);
  if (match === null) throw new Error(`Unsupported Node engine range: ${range}`);
  return match.slice(1).map(Number);
}

function isAtLeast(actual: number[], required: number[]): boolean {
  for (let index = 0; index < required.length; index += 1) {
    if (actual[index] !== required[index]) {
      return actual[index]! > required[index]!;
    }
  }
  return true;
}

describe('runtime configuration', () => {
  it('requires and configures a Node version supported by Wrangler', async () => {
    const wranglerPackage = JSON.parse(
      await readFile(
        new URL('../node_modules/wrangler/package.json', import.meta.url),
        'utf8',
      ),
    ) as { engines: { node: string } };
    const wranglerMinimum = minimumVersion(wranglerPackage.engines.node);
    const projectMinimum = minimumVersion(packageJson.engines.node);

    expect(isAtLeast(projectMinimum, wranglerMinimum)).toBe(true);

    for (const workflow of ['ci.yml', 'deploy.yml', 'health.yml']) {
      const source = await readFile(
        new URL(`../.github/workflows/${workflow}`, import.meta.url),
        'utf8',
      );
      const configuredMajors = [
        ...source.matchAll(/node-version:\s*['"]?(\d+)/g),
      ].map((match) => Number(match[1]));

      expect(configuredMajors.length, workflow).toBeGreaterThan(0);
      expect(
        configuredMajors.every((major) => major >= wranglerMinimum[0]!),
        workflow,
      ).toBe(true);
    }
  });
});
