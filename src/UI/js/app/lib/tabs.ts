/**
 * The window's tabs: one panel shown at a time.
 *
 * Each tab names its panel with `aria-controls`, so the pairing is written once,
 * in index.html. Only the selected tab is in the Tab order, and the arrow keys
 * move between them, as in any tab list.
 *
 * Each tab also names the heading of the user guide that covers it (`data-help`),
 * where the footer's "?" goes while that tab is open. The guide is in the
 * ShowTrakPortal repo (public/docs/client.md), whose tests/docsAppLinks.test.js
 * lists these headings and fails when one goes.
 */
import { byId, onOnly } from './dom';

const TAB_ID_PREFIX = 'TAB_';

function allTabs(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>('[role="tab"]')];
}

function select(Selected: HTMLElement): void {
  const Help = byId('HELP_LINK') as HTMLAnchorElement | null;
  if (Help) Help.hash = Selected.dataset.help ?? '';
  for (const Tab of allTabs()) {
    const On = Tab === Selected;
    Tab.setAttribute('aria-selected', String(On));
    Tab.tabIndex = On ? 0 : -1;
    const Panel = byId(Tab.getAttribute('aria-controls') || '');
    if (Panel) Panel.hidden = !On;
  }
}

/** Show the tab called `Name` ('updates' is TAB_UPDATES). An unknown name changes nothing. */
export function SelectTab(Name: string): void {
  const Tab = allTabs().find((One) => One.id === TAB_ID_PREFIX + Name.toUpperCase());
  if (Tab) select(Tab);
}

/** Where a key press moves to from tab `Index` of `Count`, or null for any other key. */
export function NextTabIndex(Key: string, Index: number, Count: number): number | null {
  switch (Key) {
    case 'ArrowRight':
      return (Index + 1) % Count;
    case 'ArrowLeft':
      return (Index - 1 + Count) % Count;
    case 'Home':
      return 0;
    case 'End':
      return Count - 1;
    default:
      return null;
  }
}

/**
 * The tab the main process asks for, as the page's hash (openConfigureWindow in
 * src/main/app-window.ts). The hash is taken off again once followed, so asking
 * for the same tab later is a new request and not a reload of the page.
 */
function followHash(): void {
  const Name = window.location.hash.slice(1);
  if (!Name) return;
  window.history.replaceState(null, '', window.location.pathname);
  SelectTab(Name);
}

export function BindTabs(): void {
  const Tabs = allTabs();
  Tabs.forEach((Tab, Index) => {
    onOnly(Tab, 'click', () => select(Tab));
    onOnly(Tab, 'keydown', (Event) => {
      const Next = NextTabIndex((Event as KeyboardEvent).key, Index, Tabs.length);
      const Target = Next === null ? undefined : Tabs[Next];
      if (!Target) return;
      Event.preventDefault();
      select(Target);
      Target.focus();
    });
  });
  window.addEventListener('hashchange', followHash);
  followHash();
}
