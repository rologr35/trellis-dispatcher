/// <reference types="vite/client" />
import {describe, expect, it} from 'vitest';
import readme from '../README.md?raw';
import packageJson from '../package.json?raw';
import * as root from './index';

/** The template's sources, by path. */
const TEMPLATE = import.meta.glob<string>('../template/src/**/*.ts', {query: '?raw', import: 'default', eager: true});

/** Every module of the package, by its subpath, so each one's values can be compared with the root's. */
const MODULES = import.meta.glob<Record<string, unknown>>(['./**/*.ts', '!./**/*.test.ts', '!./**/*.d.ts'], {eager: true});

const EXPORTS: Readonly<Record<string, string>> = JSON.parse(packageJson).exports;

/** The subpaths the root re-exports: all but the root itself and the fakes of a suite. */
const SUBPATHS = Object.keys(EXPORTS).filter(subpath => subpath !== '.' && subpath !== './testing');

/**
 * The module specifiers a source imports or re-exports, static or dynamic.
 * @param source - The source
 * @returns The specifiers
 */
function specifiersOf(source: string): string[] {
  const pattern = /\b(?:import|export)\b[^'";]*?\bfrom\s*['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]|\bimport\s+['"]([^'"]+)['"]/g;
  return [...source.matchAll(pattern)].map(match => match[1] ?? match[2] ?? match[3]);
}

describe('the root', () => {
  it('is src/index.ts', () => {
    expect(EXPORTS['.']).toBe('./src/index.ts');
  });

  it.each(SUBPATHS)('re-exports every value of %s', subpath => {
    const module = MODULES[EXPORTS[subpath].replace(/^\.\/src\//, './')];
    expect(module, `${EXPORTS[subpath]} is a module of src/`).toBeDefined();
    for(const [name, value] of Object.entries(module)) expect(root, name).toHaveProperty(name, value);
  });
});

describe('the template', () => {
  it('has sources', () => {
    expect(Object.keys(TEMPLATE)).not.toEqual([]);
  });

  it('imports only the root', () => {
    for(const [path, source] of Object.entries(TEMPLATE)) {
      for(const specifier of specifiersOf(source)) expect(specifier, path).toBe('trellis-dispatcher');
    }
  });
});

describe('the README', () => {
  it('lists every outcome and hold the root exports, with its value', () => {
    const table = /<!-- outcomes -->([\s\S]*?)<!-- \/outcomes -->/.exec(readme)?.[1] ?? '';
    const listed = Object.fromEntries([...table.matchAll(/^\| `([A-Z_]+)` \| `([^`]*)` \|$/gm)].map(match => [match[1], match[2]]));
    const exported = Object.fromEntries(Object.entries(root).filter(([name, value]) => /^(?:OUTCOME|HOLD)_/.test(name) && typeof value === 'string'));
    expect(exported).not.toEqual({});
    expect(listed).toEqual(exported);
  });
});
