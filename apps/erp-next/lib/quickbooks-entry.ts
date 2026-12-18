import type { UserRole } from './domain';
import { commercialWorkspaceEnabled } from './navigation';
import { defaultAuthenticatedRoute, isAuthenticatedRouteAllowed } from './role-routing';
export function quickBooksLoginDestination(search: string, role: UserRole) {
  const next = new URLSearchParams(search).get('next');
  if (role === 'super_admin' && (next === '/pruebas' || next === '/pruebas/')) return '/pruebas/';
  if (role === 'super_admin' && ['/quickbooks/connect/', '/quickbooks/disconnect/', '/quickbooks/compare/', '/integrations/'].includes(next || '')) return next!;
  const target = next?.replace(/\/$/, '');
  if (commercialWorkspaceEnabled && target && [
    '/estimates', '/invoices', '/payments', '/banking', '/finance', '/catalog', '/inventory', '/purchasing',
    '/purchasing/calculations', '/expenses', '/expenses/accounts', '/expenses/accountant-report',
    '/expenses/cash-distribution', '/expenses/stock-replenishment', '/expenses/bank-reconciliation',
    '/expenses/opening-review', '/expenses/new-internal-stock-item',
  ].includes(target) && isAuthenticatedRouteAllowed(target, role)) return target + '/';
  return defaultAuthenticatedRoute(role);
}
