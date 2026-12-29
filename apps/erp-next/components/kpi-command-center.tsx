'use client';

import { ErpNavIcon } from './erp-nav-icon';
import { useEffect, useMemo, useState } from 'react';
import { ChartNoAxesCombined } from 'lucide-react';
import { useAuth } from '@/components/auth/auth-provider';
import { commercialWorkspaceEnabled } from '@/lib/commercial-feature';
import { AddonPerformance } from './commercial/addon-performance';
import { kpiMetrics, managementAlerts, monthProgress, type KpiMetric } from '@/lib/management-intelligence';

const categories = ['Company', 'Finance', 'Operations', 'Sales & CRM', 'Inventory', 'Communications'] as const;

function MetricCard({ metric }: { metric: KpiMetric }) {
  const paceGap = metric.progress - metric.pace;
  const paceWidth = Math.max(0, Math.min(100, metric.pace));
  const progressWidth = Math.max(0, Math.min(100, metric.progress));

  return (
    <article className="mi-kpi-card">
      <div className="mi-card-top">
        <div>
          <span className="mi-kpi-category">{metric.category}</span>
          <h3>{metric.label}</h3>
        </div>
        <span className={`mi-tone mi-tone-${metric.tone}`}>{metric.tone === 'good' ? 'Healthy' : metric.tone === 'danger' ? 'Critical' : metric.tone === 'warning' ? 'Watch' : 'Stable'}</span>
      </div>
      <div className="mi-kpi-value">{metric.value}</div>
      <div className="mi-kpi-target">{metric.target}</div>
      <div className="mi-dual-track" aria-label={`${metric.progress}% achieved, ${metric.pace}% elapsed pace`}>
        <span className="mi-pace-marker" style={{ left: `${paceWidth}%` }} />
        <span className={`mi-progress-fill mi-fill-${metric.tone}`} style={{ width: `${progressWidth}%` }} />
      </div>
      <div className="mi-kpi-foot">
        <span className={paceGap >= 0 && metric.tone !== 'danger' ? 'mi-positive' : metric.tone === 'danger' ? 'mi-negative' : ''}>{metric.paceLabel}</span>
        <span>{metric.forecast}</span>
      </div>
      <div className="mi-source-row"><span>{metric.source}</span><time>{metric.freshness}</time></div>
    </article>
  );
}

export function KpiCommandCenter() {
  const { principal, status } = useAuth();
  const canReport = commercialWorkspaceEnabled && status === 'ready' && principal.active &&
    principal.capabilities.has('kpi.view') && ['super_admin', 'finance', 'operations', 'office_operator'].includes(principal.role);
  const [report, setReport] = useState(false);
  useEffect(() => {
    const sync = () => setReport(window.location.hash === '#add-on-performance');
    sync();
    window.addEventListener('hashchange', sync);
    return () => window.removeEventListener('hashchange', sync);
  }, []);
  const showReport = canReport && report;
  function openReport(open: boolean) {
    if (open === report) return;
    window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search + (open ? '#add-on-performance' : ''));
    setReport(open);
  }
  const [category, setCategory] = useState<(typeof categories)[number]>('Company');
  const [showAll, setShowAll] = useState(true);
  const visibleMetrics = useMemo(() => showAll ? kpiMetrics : kpiMetrics.filter((metric) => metric.category === category), [category, showAll]);

  return (
    <div className="mi-stack">
      <section className="page-head mi-head">
        <div>
          <div className="eyebrow">Management Intelligence</div>
          <h1><ErpNavIcon href="/kpis" />KPI Command Center</h1>
          {showReport ? <p>Review recorded add-on decisions from estimates and direct invoices.</p> :
            <p>Targets are compared against elapsed time, not just historical totals. Every metric exposes forecast, source and freshness so management can distinguish real operating truth from stale reporting.</p>}
        </div>
        {!showReport && <div className="mi-month-chip"><strong>{monthProgress}%</strong><span>month elapsed</span></div>}
      </section>

      <section className="mi-filterbar" aria-label="KPI categories">
        <button className={!showReport && showAll ? 'active' : ''} type="button" onClick={() => { openReport(false); setShowAll(true); }}>All KPIs</button>
        {canReport && <button className={showReport ? 'active' : ''} type="button" aria-pressed={showReport} onClick={() => openReport(true)}>
          <ChartNoAxesCombined size={14} aria-hidden style={{ verticalAlign: 'middle', marginRight: 5 }} />Add-on Performance
        </button>}
        {categories.map((item) => <button className={!showReport && !showAll && category === item ? 'active' : ''} type="button" onClick={() => { openReport(false); setShowAll(false); setCategory(item); }} key={item}>{item}</button>)}
      </section>

      {showReport ? <AddonPerformance key={principal.userId + ':' + principal.role} uid={principal.userId} /> : <>
      <section className="mi-kpi-grid">
        {visibleMetrics.map((metric) => <MetricCard metric={metric} key={metric.id} />)}
      </section>

      <section className="mi-two-col">
        <article className="panel mi-forecast-panel">
          <header className="panel-head"><div><h2>Forward View</h2><span>Projected month-end position from current run-rate</span></div><span>Base case</span></header>
          <div className="mi-forecast-grid">
            <div><span>Sales</span><strong>Afl. 126K</strong><small className="mi-positive">~10% above target</small></div>
            <div><span>Collections</span><strong>Afl. 104K</strong><small className="mi-positive">Strong cash conversion</small></div>
            <div><span>Expenses</span><strong>Afl. 61K</strong><small className="mi-negative">~22% over budget</small></div>
            <div><span>Gross Margin</span><strong>42.1%</strong><small className="mi-positive">Above 40% minimum</small></div>
          </div>
          <div className="mi-forecast-note"><strong>Management interpretation</strong><p>Revenue is ahead, but the expense run-rate is consuming the benefit. The best intervention is cost discipline rather than chasing additional low-margin volume.</p></div>
        </article>

        <article className="panel">
          <header className="panel-head"><div><h2>Attention Queue</h2><span>Prioritized exceptions with an owner and next action</span></div><span>{managementAlerts.length} open</span></header>
          <div className="mi-alert-list">
            {managementAlerts.map((alert) => (
              <div className="mi-alert-row" key={alert.id}>
                <span className={`mi-alert-severity severity-${alert.severity.toLowerCase()}`}>{alert.severity}</span>
                <div className="mi-alert-copy"><strong>{alert.title}</strong><p>{alert.detail}</p><div><span>{alert.owner}</span><span>Next: {alert.nextAction}</span></div></div>
                <time>{alert.due}</time>
              </div>
            ))}
          </div>
        </article>
      </section>
      </>}
    </div>
  );
}
