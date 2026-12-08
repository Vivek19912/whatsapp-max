import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { useIsMobile } from './use-is-mobile';

// ---------------------------------------------------------------------------
// useIsMobile — SSR contract: the first paint (and any non-browser
// render) reports desktop so the desktop table is the only thing
// ever server-rendered. The live viewport sync runs in an effect.
// ---------------------------------------------------------------------------

function Probe() {
  return <span>{useIsMobile() ? 'mobile' : 'desktop'}</span>;
}

describe('useIsMobile', () => {
  it('renders desktop on the server (no window / matchMedia)', () => {
    expect(renderToStaticMarkup(<Probe />)).toContain('desktop');
  });
});
