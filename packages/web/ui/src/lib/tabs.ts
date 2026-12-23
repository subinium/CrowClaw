/**
 * Keyboard support for WAI-ARIA tablists (automatic activation).
 *
 * Markup contract: a `[role="tablist"]` container whose `[role="tab"]`
 * children are buttons. Only the selected tab has tabindex="0" (roving
 * tabindex), so Tab moves into the list once and arrows move within it.
 * Arrow/Home/End move focus and click the target tab, which reuses the
 * component's existing click handler to switch panels.
 */
export function onTablistKeydown(e: KeyboardEvent): void {
  const keys = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'];
  if (!keys.includes(e.key)) return;
  const current = (e.target as HTMLElement | null)?.closest<HTMLElement>('[role="tab"]');
  const list = e.currentTarget as HTMLElement | null;
  if (!current || !list) return;
  const tabs = Array.from(list.querySelectorAll<HTMLElement>('[role="tab"]')).filter(
    (t) => !t.hasAttribute('disabled'),
  );
  const index = tabs.indexOf(current);
  if (index < 0) return;
  let next = index;
  if (e.key === 'Home') next = 0;
  else if (e.key === 'End') next = tabs.length - 1;
  else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') next = (index - 1 + tabs.length) % tabs.length;
  else next = (index + 1) % tabs.length;
  e.preventDefault();
  const target = tabs[next];
  target.focus();
  target.click();
}
