import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { AppDestination } from './AppDestination.js';

const shown = (localAgent: boolean, host: string | null) =>
  renderToStaticMarkup(createElement(AppDestination, { clientName: 'Claude', localAgent, host }));

describe('AppDestination', () => {
  it('says "this computer" only for an agent known to be on it', () => {
    expect(shown(true, null)).toContain('this computer');
    expect(shown(false, 'example.com')).toContain('example.com');
    expect(shown(false, 'example.com')).not.toContain('this computer');
    expect(shown(false, null)).not.toContain('this computer');
  });
});
