// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { Storage as BrowserStorage } from 'happy-dom';
import { initDocumentFilter, matchesFilter } from '../src/client/documentFilter.js';
import { initDocumentSorting } from '../src/client/documentSorting.js';
import { initProjectFolders } from '../src/client/projectFolders.js';
import { DocumentsPage, type DocumentListRow, type DocumentsView } from '../src/server/pages/documents.js';
import type { User } from '../src/server/db/schema.js';

const rows: DocumentListRow[] = [
  { id: 'roadmap', title: 'Q3 Roadmap', ownerName: 'Ana', project: { id: 'plans', name: 'Plans' } },
  { id: 'budget', title: 'Budget', ownerName: 'José', project: { id: 'plans', name: 'Plans' } },
  { id: 'notes', title: 'Café notes', ownerName: 'Bo', project: null },
  { id: 'retro', title: 'Retro', ownerName: 'Bo', project: null },
].map((row) => ({
  ...row, teamId: 'team', visibility: 'team', versionCount: 1, openCommentCount: 0,
  lastPublishedAt: new Date('2026-01-01'), ownerEmail: null, canMoveProject: true,
})) as DocumentListRow[];
const projects = [
  { id: 'plans', teamId: 'team', name: 'Plans', artifactCount: 2, openCommentCount: 0, lastPublishedAt: null },
  { id: 'archive', teamId: 'team', name: 'Archive', artifactCount: 0, openCommentCount: 0, lastPublishedAt: null },
];
const shared = [{ ...rows[3], id: 'shared-retro', title: 'Shared retro', ownerName: 'Cy' }];
const user = { id: 'u1', name: 'Me', email: 'me@example.com' } as User;

async function render(view: DocumentsView): Promise<void> {
  const html = String(await DocumentsPage({
    user, csrfToken: 'csrf', isInstanceAdmin: false, view, shared,
    groups: [{ teamId: 'team', teamName: 'Team', isTeamAdmin: false, documents: rows, projects }],
  }));
  document.body.innerHTML = html.slice(html.indexOf('<body'), html.lastIndexOf('</body>')).replace(/^<body[^>]*>/, '');
  initProjectFolders('folders-user');
  initDocumentSorting('sort-user');
  initDocumentFilter();
}

const input = () => document.querySelector<HTMLInputElement>('[data-document-filter]')!;
const type = (value: string) => { input().value = value; input().dispatchEvent(new Event('input')); };
const visibleDocs = () => [...document.querySelectorAll<HTMLTableRowElement>('tr[data-document-id]')]
  .filter((row) => !row.hidden && !row.closest('[hidden]')).map((row) => row.dataset.documentId);
const toggle = (id: string) => document.querySelector<HTMLButtonElement>(`[data-project-toggle][data-project-id="${id}"]`)!;

beforeEach(() => {
  vi.stubGlobal('localStorage', new BrowserStorage());
  vi.stubGlobal('sessionStorage', new BrowserStorage());
});
afterEach(() => { vi.unstubAllGlobals(); document.body.innerHTML = ''; });

test('matching ignores case and accents and requires every term', () => {
  expect(matchesFilter('Café notes Bo', 'cafe')).toBe(true);
  expect(matchesFilter('Budget José Plans', 'jose plans')).toBe(true);
  expect(matchesFilter('Budget José Plans', 'jose retro')).toBe(false);
});

test('tags view filters rows by title, owner, and project, with an empty-state message', async () => {
  await render('tags');
  expect(visibleDocs()).toHaveLength(5);
  type('plans');
  expect(visibleDocs().sort()).toEqual(['budget', 'roadmap']);
  // Rows sort by title here, so hidden "Retro" was the last row.
  expect(document.querySelector('tr.filter-last-visible')?.getAttribute('data-document-id')).toBe('roadmap');
  type('bo');
  expect(visibleDocs().sort()).toEqual(['notes', 'retro']);
  expect(document.getElementById('document-filter-status')!.textContent).toBe('2 matching artifacts');
  const sharedEmpty = [...document.querySelectorAll<HTMLElement>('.filter-empty')].at(-1)!;
  expect(sharedEmpty.hidden).toBe(false);
  expect(sharedEmpty.textContent).toContain('bo');
  type('');
  expect(visibleDocs()).toHaveLength(5);
  expect(document.querySelectorAll<HTMLElement>('.filter-empty:not([hidden])')).toHaveLength(0);
  expect(document.querySelectorAll('.filter-last-visible')).toHaveLength(0);
});

test('folders view reveals matching projects temporarily without persisting them', async () => {
  await render('folders');
  expect(toggle('plans').getAttribute('aria-expanded')).toBe('false');
  type('budget');
  expect(visibleDocs()).toEqual(['budget']);
  expect(toggle('plans').getAttribute('aria-expanded')).toBe('true');
  expect(toggle('archive').closest('tr')!.hidden).toBe(true);
  expect(document.querySelector<HTMLElement>('.unfiled-heading')!.hidden).toBe(true);
  // Another folder toggle saves state, but not the filter-opened folder.
  toggle('archive').click();
  expect(JSON.parse(sessionStorage.getItem('folders-user')!)).toEqual(['archive']);
  type('');
  expect(toggle('plans').getAttribute('aria-expanded')).toBe('false');
  expect(toggle('archive').getAttribute('aria-expanded')).toBe('true');
  expect(visibleDocs().sort()).toEqual(['notes', 'retro', 'shared-retro']);
});

test('unfiltered folders keep their original row borders', async () => {
  await render('folders');
  expect(document.querySelectorAll('.filter-last-visible')).toHaveLength(0);
});

test('empty projects are found by name and Escape clears the filter', async () => {
  await render('folders');
  type('archive');
  expect(toggle('archive').closest('tr')!.hidden).toBe(false);
  expect(toggle('plans').closest('tr')!.hidden).toBe(true);
  expect(document.querySelector<HTMLElement>('[data-filter-scope] > .filter-empty')!.hidden).toBe(true);
  input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  expect(input().value).toBe('');
  expect(toggle('plans').closest('tr')!.hidden).toBe(false);
});
