/** Filter the rendered artifact tables in place by title, owner, or project; no server round trip. */

/** Case- and accent-insensitive form used for both rows and the query. */
export function normalizeFilterText(value: string): string {
  return value.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLocaleLowerCase();
}

/** Every whitespace-separated query term must appear somewhere in the row's text. */
export function matchesFilter(text: string, query: string): boolean {
  const terms = normalizeFilterText(query).split(/\s+/).filter(Boolean);
  const haystack = normalizeFilterText(text);
  return terms.every((term) => haystack.includes(term));
}

function rowText(row: HTMLTableRowElement): string {
  const owner = row.querySelector('.document-owner')?.textContent ?? '';
  return [row.dataset.sortTitle ?? '', owner, row.dataset.sortProject ?? ''].join(' ');
}

export function initDocumentFilter(): void {
  const input = document.querySelector<HTMLInputElement>('[data-document-filter]');
  if (!input) return;
  const scopes = [...document.querySelectorAll<HTMLElement>('[data-filter-scope]')];
  const status = document.getElementById('document-filter-status');

  const refreshBorders = (): void => {
    const filtering = input.value.trim() !== '';
    for (const scope of scopes) markLastVisibleRows(scope, filtering);
  };

  const apply = (): void => {
    const query = input.value.trim();
    const filtering = query !== '';
    let total = 0;

    for (const scope of scopes) {
      let scopeMatches = 0;
      let visibleProjects = 0;

      for (const table of scope.querySelectorAll<HTMLTableElement>('table.documents-table:not(.projects-table)')) {
        let tableMatches = 0;
        for (const row of table.tBodies[0]?.rows ?? []) {
          const match = !filtering || matchesFilter(rowText(row), query);
          row.hidden = !match;
          if (match) tableMatches += 1;
        }
        // Nested project tables are handled by their project row below.
        if (!table.closest('.project-contents')) {
          table.closest<HTMLElement>('.documents-table-scroll')!.hidden = filtering && tableMatches === 0;
          scopeMatches += tableMatches;
        }
      }

      const projectsTable = scope.querySelector<HTMLTableElement>('table.projects-table');
      if (projectsTable) {
        for (const button of projectsTable.querySelectorAll<HTMLButtonElement>('[data-project-toggle]')) {
          const projectRow = button.closest<HTMLTableRowElement>('.project-row')!;
          const contents = document.getElementById(button.getAttribute('aria-controls') ?? '') as HTMLTableRowElement | null;
          const docRows = [...contents?.querySelectorAll<HTMLTableRowElement>('tbody tr[data-document-id]') ?? []];
          const matches = docRows.filter((row) => !row.hidden).length;
          // An empty project can still be found by its own name.
          const visible = !filtering || matches > 0 || (docRows.length === 0 && matchesFilter(button.textContent ?? '', query));
          projectRow.hidden = !visible;
          if (contents) {
            if (filtering && matches > 0 && button.getAttribute('aria-expanded') !== 'true') {
              // Reveal matches temporarily; projectFolders does not persist filter-opened folders.
              button.dataset.filterExpanded = '';
              setOpen(button, contents, true);
            } else if ((!filtering || matches === 0) && 'filterExpanded' in button.dataset) {
              delete button.dataset.filterExpanded;
              setOpen(button, contents, false);
            }
            if (!visible) contents.hidden = true;
            else if (button.getAttribute('aria-expanded') === 'true') contents.hidden = false;
          }
          if (visible) visibleProjects += 1;
          scopeMatches += matches;
        }
        projectsTable.closest<HTMLElement>('.documents-table-scroll')!.hidden = filtering && visibleProjects === 0;
      }

      // Unfiled heading, "no unfiled" note, and "nothing published" notes are noise while filtering.
      for (const extra of scope.querySelectorAll<HTMLElement>('.unfiled-heading, .unfiled-empty, .empty-state')) {
        if (extra.closest('.project-contents')) continue;
        if (extra.classList.contains('unfiled-heading')) {
          const next = extra.nextElementSibling as HTMLElement | null;
          extra.hidden = filtering && (!next || next.hidden || next.classList.contains('unfiled-empty'));
        } else {
          extra.hidden = filtering;
        }
      }

      let empty = scope.querySelector<HTMLElement>(':scope > .filter-empty');
      if (!empty) {
        empty = document.createElement('p');
        empty.className = 'muted filter-empty';
        scope.appendChild(empty);
      }
      empty.hidden = !filtering || scopeMatches > 0 || visibleProjects > 0;
      empty.textContent = filtering ? `No artifacts match “${query}”.` : '';
      total += scopeMatches;
    }
    refreshBorders();

    if (status) status.textContent = filtering ? `${total} matching artifact${total === 1 ? '' : 's'}` : '';
  };

  input.addEventListener('input', apply);
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && input.value) {
      event.preventDefault();
      input.value = '';
      apply();
    }
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest('input, textarea, select, [contenteditable], dialog')) return;
    event.preventDefault();
    input.focus();
    input.select();
  });
  // Sorting and folder toggles change which row is last; bubbling runs after their own handlers.
  document.addEventListener('click', (event) => {
    if ((event.target as Element | null)?.closest?.('[data-sort-column], .project-row')) refreshBorders();
  });
  window.addEventListener('pageshow', apply);
  apply();
}

function setOpen(button: HTMLButtonElement, contents: HTMLElement, open: boolean): void {
  contents.hidden = !open;
  button.setAttribute('aria-expanded', String(open));
}

/** `tr:last-child` no longer matches once filtered rows are hidden, so mark the real last row. */
function markLastVisibleRows(scope: HTMLElement, filtering: boolean): void {
  for (const tbody of scope.querySelectorAll<HTMLTableSectionElement>('table tbody')) {
    const rows = [...tbody.rows];
    const last = filtering ? rows.filter((row) => !row.hidden).pop() : undefined;
    for (const row of rows) row.classList.toggle('filter-last-visible', row === last && row !== rows[rows.length - 1]);
  }
}
