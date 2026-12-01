// @vitest-environment node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const adminStyles = readFileSync(resolve('src/features/admin/lesson-management.css'), 'utf8');
const sharedStyles = readFileSync(resolve('src/styles/index.css'), 'utf8');

describe('Admin workspace layout styles', () => {
  it('spaces downloadable backup actions and keeps them responsive', () => {
    expect(adminStyles).toMatch(/\.application-backup \.admin-actions\s*\{[^}]*display: flex;[^}]*flex-wrap: wrap;[^}]*gap: 0\.75rem;/);
    expect(adminStyles).toMatch(/\.application-backup \.admin-actions > \.button\s*\{[^}]*min-width: 0;[^}]*max-width: 100%;[^}]*white-space: normal;/);
    expect(adminStyles).toContain('.application-backup__restore-block');
  });

  it('uses a responsive sidebar and keeps a compact mobile navigation available', () => {
    expect(adminStyles).toContain('.admin-sidebar');
    expect(adminStyles).toContain('.admin-mobile-nav');
    expect(adminStyles).toContain('@media (max-width: 650px)');
  });

  it('keeps ordered tokens and user actions as distinct non-overlapping controls', () => {
    expect(adminStyles).toContain('.admin-token-order__item');
    expect(adminStyles).toContain('grid-template-columns: minmax(0, 1fr) auto');
    expect(adminStyles).toContain('.admin-token-order__controls');
    expect(adminStyles).toContain('.admin-user-actions');
    expect(adminStyles).toContain('white-space: normal');
  });

  it('uses visible button boundaries without requiring a drop shadow', () => {
    expect(sharedStyles).toMatch(/\.button\s*\{[\s\S]*border: 2px solid var\(--line-strong\)/);
    expect(sharedStyles).toMatch(/\.button\s*\{[\s\S]*background: var\(--control-bg\)/);
    expect(adminStyles).toContain('border: 1px solid var(--line-strong)');
  });

  it('keeps account columns readable in a local scroll region on constrained desktops', () => {
    expect(adminStyles).toMatch(
      /\.admin-table\s*\{[\s\S]*max-width: 100%;[\s\S]*overflow-x: auto/,
    );
    expect(adminStyles).toMatch(
      /\.admin-user-table table\s*\{[\s\S]*min-width: 1000px;[\s\S]*table-layout: auto/,
    );
    expect(adminStyles).not.toContain('word-break: break-all');
  });

  it('turns account rows into labeled cards on phones', () => {
    expect(adminStyles).toMatch(
      /@media \(max-width: 650px\) \{[\s\S]*\.admin-user-table tbody\s*\{[\s\S]*display: grid;[\s\S]*\.admin-user-table td::before\s*\{[\s\S]*content: attr\(data-label\)/,
    );
    expect(adminStyles).toContain('.admin-user-table td[data-label="Actions"]');
  });

  it('centers admin page loading in a viewport layer', () => {
    expect(adminStyles).toMatch(
      /\.admin-content-loading\s*\{[\s\S]*position: fixed;[\s\S]*inset: 0;[\s\S]*min-height: 100svh;/,
    );
    expect(sharedStyles).toMatch(/#root\s*\{[\s\S]*min-height: 100svh;/);
  });

  it('keeps assessment tables locally scrollable and stacks question choices on phones', () => {
    expect(adminStyles).toMatch(
      /\.admin-assessment-table table\s*\{[\s\S]*?min-width: 760px;/,
    );
    expect(adminStyles).toMatch(
      /@media \(max-width: 650px\) \{[\s\S]*?\.admin-assessment-choice\s*\{[\s\S]*?grid-template-columns: 1fr;/,
    );
    expect(adminStyles).toMatch(/\.admin-table:focus-visible\s*\{[\s\S]*?outline:/);
  });

  it('separates lesson preview navigation and stacks it on narrow screens', () => {
    expect(adminStyles).toMatch(
      /\.lesson-preview-navigation\s*\{[\s\S]*display: grid;[\s\S]*grid-template-columns: repeat\(3, minmax\(0, 1fr\)\);[\s\S]*gap:/,
    );
    expect(adminStyles).toMatch(
      /@media \(max-width: 650px\) \{[\s\S]*\.lesson-preview-navigation\s*\{[\s\S]*grid-template-columns: 1fr;/,
    );
  });

  it('overlays the expanded admin menu so it does not push page content down on mobile', () => {
    expect(adminStyles).toMatch(
      /@media \(max-width: 650px\) \{[\s\S]*?\.admin-mobile-nav__panel\s*\{[\s\S]*?position: absolute;[\s\S]*?max-height: calc\(100svh - 4rem\);[\s\S]*?overflow-y: auto;/,
    );
  });

  it('uses labeled stacked dynamic-table rows and wrapping text-size controls on phones', () => {
    expect(sharedStyles).toMatch(
      /@media \(max-width: 600px\) \{[\s\S]*?\.content-table-wrap\s*\{[\s\S]*?overflow: visible;[\s\S]*?\.content-table td::before\s*\{[\s\S]*?content: attr\(data-label\);/,
    );
    expect(sharedStyles).toMatch(
      /@media \(max-width: 600px\) \{[\s\S]*?\.choice-setting--text-size \.segmented-control\s*\{[\s\S]*?flex-wrap: wrap;/,
    );
    expect(sharedStyles).toMatch(/\.chapter-teaching__block > p\s*\{\s*white-space: pre-line;/);
  });
});
