/**
 * Minimal hash router (GitHub Pages friendly, no server rewrites needed).
 *   #/office            -> 3D office app (live mode locally, demo mode on GitHub Pages)
 *   #/office?demo=1     -> 3D office app forced into demo mode
 *   anything else       -> landing page; "#features" style hashes scroll to the section id
 */
import { lazy, Suspense, useEffect, useState } from 'react';
import { translate } from './i18n/index.ts';
import { useOfficeStore, type DataMode } from './state/store.ts';

const Landing = lazy(() => import('./landing/Landing.tsx'));
const OfficeApp = lazy(() => import('./app/OfficeApp.tsx'));

export interface Route {
  name: 'landing' | 'office';
  mode: DataMode;
  anchor: string | null;
}

export const IS_PAGES_BUILD = __DEPLOY_TARGET__ === 'pages';

export function parseHash(hash: string): Route {
  const h = hash.replace(/^#/, '');
  if (h.startsWith('/office')) {
    const query = h.split('?')[1] ?? '';
    const params = new URLSearchParams(query);
    const forcedDemo = params.get('demo') === '1' || params.get('mode') === 'demo';
    return { name: 'office', mode: IS_PAGES_BUILD || forcedDemo ? 'demo' : 'live', anchor: null };
  }
  if (__OFFICE_ONLY__) return { name: 'office', mode: 'live', anchor: null };
  const anchor = h.replace(/^\//, '');
  return { name: 'landing', mode: 'demo', anchor: anchor || null };
}

/** Navigate helpers used across the app. */
export function goToOffice(mode: DataMode = IS_PAGES_BUILD ? 'demo' : 'live'): void {
  window.location.hash = mode === 'demo' ? '#/office?demo=1' : '#/office';
}

export function goToLanding(anchor?: string): void {
  window.location.hash = anchor ? `#${anchor}` : '#/';
}

function Splash() {
  // Rendered before the lazy chunks, so read the locale straight from the store.
  const locale = useOfficeStore((s) => s.settings.locale);
  return (
    <div className="grid h-dvh place-items-center bg-ink-950 font-mono text-sm text-ink-300">
      <span>
        <span className="text-brand">&gt;</span> {translate(locale, 'app.splash.loading')}<span className="animate-pulse">_</span>
      </span>
    </div>
  );
}

export function Router() {
  const [route, setRoute] = useState<Route>(() => parseHash(window.location.hash));

  useEffect(() => {
    const onHash = () => setRoute(parseHash(window.location.hash));
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  useEffect(() => {
    if (route.name === 'landing' && route.anchor) {
      const el = document.getElementById(route.anchor);
      el?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } else if (route.name === 'landing') {
      window.scrollTo({ top: 0 });
    }
  }, [route]);

  return (
    <Suspense fallback={<Splash />}>
      {route.name === 'office' ? <OfficeApp key={route.mode} mode={route.mode} /> : <Landing />}
    </Suspense>
  );
}
