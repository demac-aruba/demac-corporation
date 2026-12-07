import type { UserRole } from './domain';
import { accountantReportRoles, navigationGroups } from './navigation';

import { commercialWorkspaceEnabled } from './commercial-feature';

function roleItems(role: UserRole) {
  return navigationGroups.flatMap((group) => group.items).filter((item) => item.roles.includes(role));
}

export function defaultAuthenticatedRoute(role: UserRole) {
  return roleItems(role)[0]?.href ?? '/login';
}

export function isAuthenticatedRouteAllowed(pathname: string, role: UserRole) {
  const normalized = pathname || '/';
  if (normalized === '/expenses/accountant-report' || normalized.startsWith('/expenses/accountant-report/')) {
    return commercialWorkspaceEnabled && accountantReportRoles.includes(role);
  }
  return roleItems(role).some((item) => normalized === item.href || normalized.startsWith(`${item.href}/`));
}
