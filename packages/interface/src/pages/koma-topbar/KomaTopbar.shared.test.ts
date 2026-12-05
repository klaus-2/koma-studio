import { describe, expect, it } from 'vitest';
import { createNavGroups } from './KomaTopbar.shared';

describe('KomaTopbar.shared createNavGroups', () => {
  it('exposes raw and proofreader modes in the production group by default (Classic)', () => {
    const groups = createNavGroups(((key: string) => key) as Parameters<typeof createNavGroups>[0]);
    const production = groups.find((group) => group.id === 'production');
    expect(production).toBeDefined();
    const modes = production?.items.map((item) => item.mode) ?? [];
    expect(modes).toEqual(['cleaner', 'typesetter', 'translator', 'raw', 'proofreader']);
  });

  it('omits under-development modes when includeUnderDevelopment is false (Noir)', () => {
    const groups = createNavGroups(
      ((key: string) => key) as Parameters<typeof createNavGroups>[0],
      { includeUnderDevelopment: false },
    );
    const production = groups.find((group) => group.id === 'production');
    expect(production).toBeDefined();
    const modes = production?.items.map((item) => item.mode) ?? [];
    expect(modes).toEqual(['cleaner', 'typesetter', 'translator']);
  });
});
