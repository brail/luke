import { describe, expect, it } from 'vitest';

import { inactiveLabel, markedLabel, versionLabel } from '../text.js';

describe('versionLabel', () => {
  it('prefixes one v to a version number', () => {
    expect(versionLabel('3.0.0-rc.1')).toBe('v3.0.0-rc.1');
  });

  it('leaves the dev sentinel bare — never vdev', () => {
    expect(versionLabel('dev')).toBe('dev');
  });

  it('never doubles a v the value already carries', () => {
    expect(versionLabel('v2.1.4')).toBe('v2.1.4');
  });
});

describe('inactiveLabel', () => {
  it('marks each kind with its own phrase', () => {
    expect(inactiveLabel('phase', 'Design')).toBe('Design (non attiva)');
    expect(inactiveLabel('catalogItem', 'Core')).toBe('Core (non attiva)');
    expect(inactiveLabel('companyFunction', 'Stile')).toBe('Stile (non attiva)');
    expect(inactiveLabel('brand', 'Acme')).toBe('Acme (non attivo)');
    expect(inactiveLabel('user', 'Mario Rossi')).toBe('Mario Rossi (disattivato)');
  });
});

describe('markedLabel', () => {
  it('leaves an active value bare', () => {
    expect(markedLabel('brand', { label: 'Acme', isActive: true })).toBe('Acme');
  });

  it('marks an inactive value with its kind\'s phrase', () => {
    expect(markedLabel('brand', { label: 'Acme', isActive: false })).toBe('Acme (non attivo)');
    expect(markedLabel('user', { label: 'Mario Rossi', isActive: false })).toBe('Mario Rossi (disattivato)');
  });
});
