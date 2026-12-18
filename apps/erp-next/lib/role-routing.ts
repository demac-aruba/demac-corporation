import type { UserRole } from './domain';
import { accountantReportRoles, commercialWorkspaceEnabled, navigationGroups } from './navigation';

function roleItems(role: UserRole) {
  return navigationGroups.flatMap((group) => group.items).filter((item) => item.roles.includes(role));
}

export function defaultAuthenticatedRoute(role: UserRole) {
  return roleItems(role)[0]?.href ?? '/login';
}

export function isAuthenticatedRouteAllowed(pathname: string, role: UserRole) {
  const normalized = pathname || '/';
  // The isolated exercise URL remains private and never appears in the ERP menu.
  if (normalized === '/pruebas' || normalized === '/pruebas/') return role === 'super_admin';
  const reports = [
    '/expenses/accountant-report', '/expenses/cash-distribution', '/expenses/stock-replenishment',
    '/expenses/bank-reconciliation', '/expenses/opening-review',
  ];
  if (reports.some((path) => normalized === path || normalized.startsWith(path + '/'))) {
    return commercialWorkspaceEnabled && accountantReportRoles.includes(role);
  }
  return roleItems(role).some((item) => normalized === item.href || normalized.startsWith(`${item.href}/`));
}
