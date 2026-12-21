import type { UserRole } from './domain';
import { commercialWorkspaceEnabled, navigationGroups, type NavigationItem } from './navigation';

export function canCreateCatalogItem(role: UserRole) {
  return role === 'super_admin' || role === 'operations' || role === 'office_operator';
}

type SidebarItem = NavigationItem & { create?: 'Invoice' | 'Estimate' };
type SidebarGroup = { label: string; items: SidebarItem[] };

// Presentation only. Keep the route allowlist and each role's landing page in their original order.
export function sidebarGroups(role: UserRole): SidebarGroup[] {
  const daily: SidebarItem[] = [];
  const groups = navigationGroups.map(group => ({
    ...group, items: group.items.filter(item => item.roles.includes(role)),
  }));
  const byPath = new Map(groups.flatMap(group => group.items).map(item => [item.href, item]));
  for (const path of ['/invoices', '/estimates', '/scheduling', '/crm', '/catalog']) {
    const item = byPath.get(path);
    if (!item) continue;
    byPath.delete(path);
    if (path === '/catalog' && canCreateCatalogItem(role)) {
      daily.push(
        { ...item, label: 'Create Product', short: '+P', href: '/catalog/?create=product' },
        { ...item, label: 'Create Service', short: '+S', href: '/catalog/?create=service' },
      );
    }
    if (commercialWorkspaceEnabled && role !== 'auditor' && (path === '/invoices' || path === '/estimates')) {
      daily.push({ ...item, create: path === '/invoices' ? 'Invoice' : 'Estimate' });
    } else daily.push(item);
  }
  return [
    { label: 'Daily Work', items: daily },
    ...groups.map(group => ({ ...group, items: group.items.filter(item => byPath.has(item.href)) })),
  ].filter(group => group.items.length > 0);
}
