import type { UserRole } from './domain';

export const commercialWorkspaceEnabled = process.env.NEXT_PUBLIC_DEMAC_COMMERCIAL_ENABLED === 'true';

export type NavigationItem = {
  label: string;
  href: string;
  short: string;
  roles: UserRole[];
};

export type NavigationGroup = {
  label: string;
  items: NavigationItem[];
};

const allManagementRoles: UserRole[] = ['super_admin', 'operations', 'office_operator', 'finance', 'warehouse', 'sales', 'project_manager', 'auditor'];
const schedulingRoles: UserRole[] = ['super_admin', 'operations', 'office_operator', 'project_manager'];
const taskTrackerRoles: UserRole[] = ['super_admin', 'operations', 'office_operator', 'project_manager'];

const commercialRoles: UserRole[] = ['super_admin', 'operations', 'office_operator', 'finance', 'auditor'];
export const accountantReportRoles: UserRole[] = ['super_admin', 'finance', 'auditor'];

export const navigationGroups: NavigationGroup[] = [
  {
    label: 'Operations',
    items: [
      { label: 'Command Center', href: '/dashboard', short: 'CC', roles: allManagementRoles },
      { label: 'KPIs', href: '/kpis', short: 'KP', roles: allManagementRoles },
      { label: 'Scheduling & Dispatch', href: '/scheduling', short: 'SD', roles: schedulingRoles },
      { label: 'Projects', href: '/projects', short: 'PR', roles: ['super_admin', 'operations', 'project_manager', 'finance'] },
      { label: 'Task Tracker', href: '/tasks', short: 'TT', roles: taskTrackerRoles },
      { label: 'Daily Dispatch Control', href: '/scheduling/dispatch', short: 'DC', roles: schedulingRoles },
      { label: 'Dispatch Readiness Board', href: '/scheduling/readiness', short: 'RB', roles: schedulingRoles },
      { label: 'Work Orders', href: '/work-orders', short: 'WO', roles: schedulingRoles },
      { label: 'Services & Products', href: '/catalog', short: 'SP', roles: allManagementRoles },
      { label: 'Field App', href: '/field', short: 'FA', roles: ['super_admin', 'technician'] },
      { label: 'Technicians', href: '/technicians', short: 'TE', roles: ['super_admin', 'operations', 'project_manager'] },
    ],
  },
  {
    label: 'Customers',
    items: [
      { label: 'CRM', href: '/crm', short: 'CR', roles: ['super_admin', 'operations', 'office_operator', 'finance', 'sales', 'project_manager'] },
      { label: 'Leads', href: '/leads', short: 'LE', roles: ['super_admin', 'operations', 'office_operator', 'sales'] },
      { label: 'Opportunities', href: '/opportunities', short: 'OP', roles: ['super_admin', 'operations', 'office_operator', 'sales', 'project_manager'] },
      { label: 'Estimates', href: '/estimates', short: 'ES', roles: commercialWorkspaceEnabled ? commercialRoles : ['super_admin', 'operations', 'office_operator', 'sales', 'project_manager'] },
      { label: 'Maintenance', href: '/maintenance', short: 'MA', roles: ['super_admin', 'operations', 'office_operator', 'sales'] },
    ],
  },
  {
    label: 'Communications',
    items: [
      { label: 'Communication Center', href: '/communication-center', short: 'CO', roles: ['super_admin', 'operations', 'office_operator', 'sales'] },
      { label: 'AI Customer Agent', href: '/customer-ai', short: 'AI', roles: ['super_admin', 'operations'] },
      { label: 'Escalations', href: '/escalations', short: 'EC', roles: ['super_admin', 'operations', 'office_operator'] },
    ],
  },
  {
    label: 'Marketing',
    items: [
      { label: 'Marketing Center', href: '/marketing', short: 'MK', roles: ['super_admin', 'office_operator'] },
      { label: 'Creative Studio', href: '/marketing/creative-studio', short: 'CS', roles: ['super_admin', 'office_operator'] },
      { label: 'Approved Creatives', href: '/marketing/approved', short: 'AC', roles: ['super_admin', 'office_operator'] },
    ],
  },
  {
    label: 'Inventory',
    items: [
      { label: 'Inventory', href: '/inventory', short: 'IN', roles: ['super_admin', 'operations', 'warehouse'] },
      { label: 'Vans', href: '/vans', short: 'VA', roles: ['super_admin', 'operations', 'warehouse'] },
      { label: 'Purchasing', href: '/purchasing', short: 'PU', roles: ['super_admin', 'operations', 'warehouse', 'finance'] },
      { label: 'Price Calculator', href: '/purchasing/calculations', short: 'PC', roles: ['super_admin', 'operations', 'warehouse', 'finance'] },
      { label: 'Tools', href: '/tools', short: 'TO', roles: ['super_admin', 'operations', 'warehouse'] },
    ],
  },
  {
    label: 'Finance',
    items: [
      { label: commercialWorkspaceEnabled ? 'Accounting Report' : 'Finance Center', href: '/finance', short: 'FI', roles: ['super_admin', 'finance'] },
      { label: 'Payroll Review', href: '/finance/payroll', short: 'PR', roles: ['super_admin', 'finance'] },
      { label: 'Invoices', href: '/invoices', short: 'IN', roles: commercialWorkspaceEnabled ? commercialRoles : ['super_admin', 'finance', 'office_operator'] },
      { label: 'Payments', href: '/payments', short: 'PA', roles: ['super_admin', 'finance', 'office_operator'] },
      { label: commercialWorkspaceEnabled ? 'Bank Reconciliation' : 'Banking Monitor', href: '/banking', short: 'BK', roles: ['super_admin', 'finance'] },
      { label: commercialWorkspaceEnabled ? 'Expenses' : 'Expenses & Budgets', href: '/expenses', short: 'EX', roles: commercialWorkspaceEnabled ? commercialRoles : ['super_admin', 'finance'] },
      ...(commercialWorkspaceEnabled ? [
        { label: 'Chart of Accounts', href: '/expenses/accounts', short: 'CA', roles: commercialRoles },
        { label: 'Cash Allocation', href: '/expenses/cash-distribution', short: 'AL', roles: accountantReportRoles },
        { label: 'Stock Replenishment', href: '/expenses/stock-replenishment', short: 'SR', roles: accountantReportRoles },
        { label: 'Opening Balances', href: '/expenses/opening-review', short: 'OB', roles: accountantReportRoles },
      ] : []),
    ],
  },
  {
    label: 'Management',
    items: [
      { label: 'Recruitment', href: '/recruitment', short: 'RC', roles: ['super_admin'] },
      { label: 'Employees', href: '/employees', short: 'EM', roles: ['super_admin', 'operations'] },
      { label: 'Reports', href: '/reports', short: 'RE', roles: ['super_admin', 'operations', 'finance', 'project_manager', 'auditor'] },
      { label: 'Executive AI', href: '/executive-ai', short: 'EA', roles: ['super_admin'] },
    ],
  },
  {
    label: 'System',
    items: [
      { label: 'Website Manager', href: '/website-manager', short: 'WM', roles: ['super_admin'] },
      { label: 'Settings', href: '/settings', short: 'ST', roles: ['super_admin'] },
      { label: 'Message Templates', href: '/settings/messages', short: 'MT', roles: ['super_admin'] },
      { label: 'Messaging Monitor', href: '/settings/system/messaging', short: 'MS', roles: ['super_admin', 'operations', 'office_operator'] },
      { label: 'Performance & Health', href: '/settings/system/performance', short: 'PH', roles: ['super_admin'] },
      { label: 'Automations', href: '/automations', short: 'AU', roles: ['super_admin'] },
      { label: 'Integrations', href: '/integrations', short: 'IG', roles: ['super_admin'] },
      { label: 'Access Control', href: '/access-control', short: 'AC', roles: ['super_admin'] },
      { label: 'Audit Log', href: '/audit', short: 'AL', roles: ['super_admin', 'auditor'] },
    ],
  },
];

export const foundationRole: UserRole = 'super_admin';
