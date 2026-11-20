// Which tab a page opens on after a refresh: the one named in the address (#intros), kept there by rememberTab.
/** The tab named by `hash` ('#intros' or 'intros') if it is one of `tabs`, else `fallback`. */
export function tabFromHash(hash, tabs, fallback) {
  const h = String(hash || '').replace(/^#/, '');
  return tabs.includes(h) ? h : fallback;
}
/** Write the tab into the address without adding a history entry, so a refresh comes back to it. */
export function rememberTab(t) {
  try { if (location.hash.slice(1) !== t) history.replaceState(null, '', `${location.pathname}${location.search}#${t}`); } catch {}
}
