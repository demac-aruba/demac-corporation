import {
  Activity, Banknote, Bot, Boxes, Calculator, CalendarDays, ChartNoAxesCombined, ChartPie, ClipboardCheck,
  ClipboardList, ContactRound, FileText, FolderKanban, Images, Landmark, LayoutDashboard, ListChecks, ListPlus,
  Megaphone, MessageCircleWarning, MessagesSquare, PackagePlus, Palette, ReceiptText, Route, Settings, Smartphone,
  TrendingUp, Truck, Users, Wallet, Wrench, ShoppingCart, ShieldCheck, Globe, History, UserPlus, Plug,
  type LucideIcon,
} from 'lucide-react';

// Short labels such as IN are shared by multiple routes (Invoices and Inventory).
const icons: Record<string, LucideIcon> = {
  '/invoices': ReceiptText, '/estimates': FileText, '/scheduling': CalendarDays, '/crm': ContactRound,
  '/catalog/?create=product': PackagePlus, '/catalog/?create=service': ListPlus, '/catalog': Boxes,
  '/dashboard': LayoutDashboard, '/kpis': ChartNoAxesCombined, '/tasks': ListChecks, '/scheduling/dispatch': Route,
  '/scheduling/readiness': ClipboardCheck, '/work-orders': ClipboardList, '/leads': Users,
  '/opportunities': TrendingUp, '/maintenance': Wrench, '/communication-center': MessagesSquare,
  '/escalations': MessageCircleWarning, '/marketing': Megaphone, '/marketing/creative-studio': Palette,
  '/marketing/approved': Images, '/projects': FolderKanban, '/field': Smartphone, '/technicians': Users,
  '/customer-ai': Bot, '/inventory': Boxes, '/vans': Truck, '/purchasing/calculations': Calculator,
  '/purchasing': ShoppingCart, '/tools': Wrench, '/finance': ChartPie, '/finance/payroll': Banknote,
  '/payments': Wallet, '/banking': Landmark, '/expenses': ReceiptText, '/expenses/accounts': ChartPie,
  '/expenses/cash-distribution': Wallet, '/expenses/stock-replenishment': Boxes, '/expenses/opening-review': ClipboardCheck,
  '/recruitment': UserPlus, '/employees': Users, '/reports': FileText, '/executive-ai': Bot, '/website-manager': Globe,
  '/settings': Settings, '/settings/messages': MessagesSquare, '/settings/system/messaging': Activity,
  '/settings/system/performance': Activity, '/automations': Bot, '/integrations': Plug,
  '/access-control': ShieldCheck, '/audit': History,
};

export function ErpNavIcon({ href }: { href: string }) {
  const Glyph = icons[href] ?? FileText;
  return <Glyph aria-hidden size={17} strokeWidth={1.9} />;
}
