// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { landingMessages } from '../i18n/landing.ts';
import { commonMessages } from '../i18n/common.ts';
import { useOfficeStore } from '../state/store.ts';
import { commandsFromLines, copyToClipboard } from './clipboard.ts';
import Landing from './Landing.tsx';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const placeholders = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe('landing messages', () => {
  const en = landingMessages.en;
  const pt = landingMessages['pt-BR'];

  it('has the same keys in English and Portuguese', () => {
    expect(Object.keys(pt).sort()).toEqual(Object.keys(en).sort());
  });

  it('has non-empty strings with matching placeholders', () => {
    for (const key of Object.keys(en)) {
      expect(en[key].trim(), key).not.toBe('');
      expect(pt[key].trim(), key).not.toBe('');
      expect(placeholders(pt[key]), key).toEqual(placeholders(en[key]));
    }
  });

  it('only defines landing.* keys and keeps the same slogan in both locales', () => {
    for (const key of Object.keys(en)) expect(key.startsWith('landing.'), key).toBe(true);
    expect(commonMessages['pt-BR']['brand.slogan']).toBe('Os agentes da GD Sistemas, trabalhando ao vivo.');
  });
});

describe('clipboard helpers', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    Reflect.deleteProperty(navigator, 'clipboard');
  });

  it('strips prompts and comment lines from snippets', () => {
    expect(commandsFromLines(['# comment', '> npm install', '$ npm start', 'cd agent-office-3d', ''])).toBe(
      'npm install\nnpm start\ncd agent-office-3d',
    );
  });

  it('uses the async Clipboard API when available', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    await expect(copyToClipboard('npm start')).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith('npm start');
  });

  it('falls back to execCommand when the Clipboard API fails', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('denied'));
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const exec = vi.fn().mockReturnValue(true);
    Object.defineProperty(document, 'execCommand', { value: exec, configurable: true });
    await expect(copyToClipboard('npm run setup')).resolves.toBe(true);
    expect(exec).toHaveBeenCalledWith('copy');
    expect(document.querySelector('textarea')).toBeNull();
  });
});

describe('<Landing />', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeAll(() => {
    // jsdom has no WebGL: report "unsupported" quietly instead of logging "not implemented".
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  });

  beforeEach(async () => {
    window.location.hash = '';
    useOfficeStore.getState().updateSettings({ locale: 'en' });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root.render(<Landing />));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it('renders every navigable section', () => {
    for (const id of ['preview', 'features', 'how-it-works', 'install', 'claude-code', 'faq', 'roadmap', 'credits']) {
      expect(document.getElementById(id), id).not.toBeNull();
    }
    expect(container.querySelector('h1')?.textContent).toContain('Agent Office');
    // Nav anchors point at real sections.
    const hrefs = [...container.querySelectorAll('nav a[href^="#"]')].map((a) => a.getAttribute('href')!);
    for (const href of hrefs.filter((h) => h !== '#/' && h !== '#main')) {
      expect(document.getElementById(href.slice(1)), href).not.toBeNull();
    }
  });

  it('shows the demo badge on the preview frame', () => {
    expect(document.getElementById('preview')?.textContent).toContain('DEMO MODE — SIMULATED DATA');
  });

  it('has no untranslated keys in either language', async () => {
    expect(container.innerHTML).not.toMatch(/landing\.[a-z]/);
    await act(async () => useOfficeStore.getState().updateSettings({ locale: 'pt-BR' }));
    expect(container.innerHTML).not.toMatch(/landing\.[a-z]/);
    expect(container.textContent).toContain('MODO DEMONSTRAÇÃO — DADOS SIMULADOS');
    expect(container.textContent).toContain('Os agentes da GD Sistemas, trabalhando ao vivo.');
    expect(document.documentElement.lang).toBe('pt-BR');
  });

  it('switches language from the nav toggle', async () => {
    const pt = container.querySelector<HTMLButtonElement>('button[lang="pt-BR"]');
    expect(pt).not.toBeNull();
    await act(async () => pt!.click());
    expect(useOfficeStore.getState().settings.locale).toBe('pt-BR');
    expect(container.textContent).toContain('Experimentar a demo');
  });

  it('opens the demo office from the hero', async () => {
    const button = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('Try Live Demo'));
    expect(button).toBeDefined();
    await act(async () => button!.click());
    expect(window.location.hash).toBe('#/office?demo=1');
  });

  it('opens external links safely', () => {
    const external = [...container.querySelectorAll<HTMLAnchorElement>('a[target="_blank"]')];
    expect(external.length).toBeGreaterThan(5);
    for (const a of external) {
      expect(a.rel).toContain('noopener');
      expect(a.href.startsWith('https://')).toBe(true);
    }
  });
});
