import { describe, expect, it } from 'vitest';

import { workspaceName } from './index.js';

describe('shared workspace', () => {
  it('exports its stable package name', () => {
    expect(workspaceName).toBe('@boss-auto/shared');
  });
});
