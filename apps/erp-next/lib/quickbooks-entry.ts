import type { UserRole } from './domain';
import { commercialWorkspaceEnabled, navigationGroups } from './navigation';
import { defaultAuthenticatedRoute, isAuthenticatedRouteAllowed } from './role-routing';
import { canCreateCatalogItem } from './sidebar-navigation';

const menu = new Map(navigationGroups.flatMap(group => group.items).map(item => [item.href, item]));
const otherRoutes = new Set([
  '/pruebas',
  ...(commercialWorkspaceEnabled ? [
    '/expenses/accountant-report', '/expenses/bank-reconciliation', '/expenses/new-internal-stock-item',
  ] : []),
]);
const shortcuts = new Set([
  '/catalog/?create=product', '/catalog/?create=service',
  ...(commercialWorkspaceEnabled ? ['/invoices/?create=invoice', '/estimates/?create=estimate'] : []),
]);

// Forward only the menu's fixed actions. Never put record IDs, arbitrary parameters
// or callback fragments from a protected page into a login URL.
export function loginForRoute(pathname: string | null, search: string) {
  const path = pathname?.replace(/\/$/, '');
  if (!path || (!menu.has(path) && !otherRoutes.has(path))) return '/login';
  const page = path + '/';
  return '/login?next=' + encodeURIComponent(shortcuts.has(page + search) ? page + search : page);
}

export function quickBooksLoginDestination(search: string, role: UserRole) {
  const fallback = defaultAuthenticatedRoute(role);
  const targets = new URLSearchParams(search).getAll('next');
  if (targets.length !== 1) return fallback;
  const next = targets[0];
  if (role === 'super_admin' && ['/quickbooks/connect/', '/quickbooks/disconnect/', '/quickbooks/compare/'].includes(next)) return next;

  // Match an exact known page before checking permission. Route access alone
  // allows nested paths and must never be used to validate a redirect.
  const path = next.split('?', 1)[0].replace(/\/$/, '');
  const item = menu.get(path);
  if (item ? !item.roles.includes(role) : !otherRoutes.has(path)) return fallback;
  if (!isAuthenticatedRouteAllowed(path, role)) return fallback;
  if (path === '/expenses/new-internal-stock-item' && role !== 'super_admin' && role !== 'finance') return fallback;
  if (!next.includes('?')) return path + '/';
  if (!shortcuts.has(next)) return fallback;
  return (path === '/catalog' ? canCreateCatalogItem(role) : role !== 'auditor') ? next : fallback;
}
