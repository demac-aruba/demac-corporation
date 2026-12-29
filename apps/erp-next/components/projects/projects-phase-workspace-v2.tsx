'use client';

import { useErpDecision } from '../use-erp-decision';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
} from 'react';
import { useAuth } from '@/components/auth/auth-provider';
import { ProjectSlotBudgetProgress, useProjectSlotSources } from './project-slot-progress';
import { ProjectCapacityCorrection } from './project-capacity-correction';
import { commitSharedProjects, loadSharedProjects, PROJECTS_CHANGED_EVENT } from '@/lib/shared-projects';
import { projectSlotProgress } from '@/lib/project-slot-progress';
import {
  loadBookingMasterReferenceData,
  normalizeBookingPhone,
  type BookingCustomer,
  type BookingMasterReferenceData,
} from '@/lib/live-scheduling-booking-data';
import { createOfficeCustomer, createOfficeLifecycleRequestId } from '@/lib/office-booking-authority';
import { primeLiveSchedulingReferenceCache } from '@/lib/live-scheduling-fast';
import {
  normalizeOptionalMaterialBudget,
  projectCapacityPlan,
  projectHasOperationalActivity,
  projectMetrics,
  projectTypeUsesMaterialBudget,
  editBrowserProject,
  type BrowserProject,
  type BrowserProjectEditInput,
  type BrowserProjectsPreviewState,
  type ProjectAssignment,
  type ProjectStatus,
} from '@/lib/browser-projects';
import {
  EMPTY_PROJECTS_STATE,
  loadProjectsWithoutSamples,
} from '@/lib/project-record-sanitizer';
import {
  applyPhaseTemplate,
  companyTemplateFromProject,
  completePreviewPhaseAssignment,
  createProjectPhase,
  deleteProjectPhase,
  editProjectPhase,
  markProjectPhaseComplete,
  phaseAssignments,
  phaseBriefing,
  phaseCapacitySummary,
  phaseCompletionBlockers,
  phaseProgressPercent,
  phaseRemainingHours,
  phaseRisk,
  phaseScheduledHours,
  projectPhases,
  reorderProjectPhases,
  replaceProjectInState,
  schedulePreviewPhaseAssignment,
  suggestedPhaseTemplates,
  updatePreviewAssignmentStatus,
  type PhaseDraftInput,
  type PhaseTemplate,
  type PhaseWorkflowStatus,
  type PlannedProjectPhase,
  type PreviewPhaseAssignmentInput,
} from '@/lib/project-phase-planner';
import {
  PhaseDialog,
  SaveTemplateDialog,
  SchedulePhaseDialog,
  TemplateDialog,
} from './project-phase-planner-dialogs';
import { ProjectPhaseTechnicianPreview } from './project-phase-technician-preview';
import styles from './projects-phase-workspace.module.css';
import customerStyles from './projects-customer-picker.module.css';

const COMPANY_TEMPLATE_KEY = 'demac.erp-next.project-phase-templates.preview.v1';

type View = 'portfolio' | 'planner' | 'technician';
type NoticeTone = 'success' | 'warning';
type Tone = 'blue' | 'green' | 'amber' | 'red' | 'purple' | 'slate';

type ProjectCreateResult = {
  project: BrowserProject;
  customerCreated: boolean;
  customerName: string;
};

function number(value: number, digits = 0) {
  return new Intl.NumberFormat('en-US', { maximumFractionDigits: digits }).format(value);
}

function money(value: number) {
  return `Afl. ${new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value)}`;
}

function percent(value: number) {
  return `${number(Math.max(0, value), 1)}%`;
}

function text(value: unknown) {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizedCustomerText(value: unknown) {
  return text(value)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLocaleLowerCase('en')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function customerLabel(customer: BookingCustomer) {
  return text(customer.name) || text(customer.company) || text(customer.legalName) || customer.id;
}

function propertiesForCustomer(references: BookingMasterReferenceData | null, customerId: string) {
  if (!references || !customerId) return [];
  return references.properties.filter((property) => property.clientId === customerId && property.active !== false);
}

function exactCustomerMatches(references: BookingMasterReferenceData | null, query: string) {
  const normalized = normalizedCustomerText(query);
  if (!references || !normalized) return [];
  return references.clients.filter((customer) => customer.active !== false
    && [customer.name, customer.company, customer.legalName]
      .some((candidate) => normalizedCustomerText(candidate) === normalized));
}

function matchingCustomers(references: BookingMasterReferenceData | null, query: string) {
  const tokens = normalizedCustomerText(query).split(' ').filter(Boolean);
  if (!references || !tokens.length) return [];
  return references.clients
    .filter((customer) => customer.active !== false)
    .filter((customer) => {
      const properties = propertiesForCustomer(references, customer.id);
      const values = [
        customer.name,
        customer.company,
        customer.legalName,
        customer.phone,
        customer.whatsapp,
        customer.email,
        customer.address,
        customer.zone,
        ...properties.flatMap((property) => [
          property.name,
          property.address,
          property.addressNormalized,
          property.zone,
          property.neighborhood,
        ]),
      ].map(normalizedCustomerText).filter(Boolean);
      return tokens.every((token) => values.some((value) => value.includes(token)));
    })
    .slice(0, 8);
}

function dateLabel(value: string) {
  const parsed = new Date(`${value}T12:00:00Z`);
  return Number.isNaN(parsed.getTime())
    ? value
    : parsed.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}

function nextDate(days: number) {
  const value = new Date();
  value.setDate(value.getDate() + days);
  return value.toISOString().slice(0, 10);
}

function nextProjectNumber(projects: BrowserProject[]) {
  const numbers = projects
    .map((project) => /^PRJ-(\d+)$/.exec(project.projectNumber.trim().toLocaleUpperCase('en')))
    .map((match) => Number(match?.[1] ?? 0))
    .filter((value) => Number.isInteger(value) && value > 0);
  return `PRJ-${Math.max(1007, ...numbers) + 1}`;
}

function statusTone(status: PhaseWorkflowStatus): Tone {
  if (status === 'Completed' || status === 'Ready to Schedule') return 'green';
  if (status === 'In Progress' || status === 'Near Completion') return 'blue';
  if (status === 'Blocked' || status === 'Cancelled') return 'red';
  if (status === 'On Hold') return 'amber';
  return 'slate';
}

function riskTone(risk: ReturnType<typeof phaseRisk>): Tone {
  return risk === 'On Track' ? 'green' : risk === 'At Risk' ? 'amber' : 'red';
}

function projectStatusTone(status: BrowserProject['status']): Tone {
  if (status === 'Completed') return 'green';
  if (status === 'Active' || status === 'Planned' || status === 'Near Completion') return 'blue';
  if (status === 'On Hold') return 'amber';
  if (status === 'Cancelled') return 'red';
  return 'slate';
}

function Pill({ label, tone = 'slate' }: { label: string; tone?: Tone }) {
  return <span className={`${styles.pill} ${styles[`tone${tone[0].toUpperCase()}${tone.slice(1)}`]}`}>{label}</span>;
}

function Progress({ value, tone = 'blue' }: { value: number; tone?: Tone }) {
  return <div className={styles.progressTrack}><i className={styles[`fill${tone[0].toUpperCase()}${tone.slice(1)}`]} style={{ width: `${Math.min(100, Math.max(0, value))}%` }} /></div>;
}

function Metric({ code, label, value, note, tone }: { code: string; label: string; value: string; note: string; tone: Tone }) {
  return <article className={styles.metric}><span className={`${styles.metricIcon} ${styles[`icon${tone[0].toUpperCase()}${tone.slice(1)}`]}`}>{code}</span><div><small>{label}</small><strong>{value}</strong><p>{note}</p></div></article>;
}

function loadCompanyTemplates(): PhaseTemplate[] {
  if (typeof window === 'undefined') return [];
  try {
    const value = JSON.parse(window.localStorage.getItem(COMPANY_TEMPLATE_KEY) ?? '[]');
    return Array.isArray(value) ? value.filter((item) => item?.source === 'Company' && Array.isArray(item.phases)) : [];
  } catch {
    return [];
  }
}

function persistCompanyTemplates(templates: PhaseTemplate[]) {
  try {
    window.localStorage.setItem(COMPANY_TEMPLATE_KEY, JSON.stringify(templates));
    return true;
  } catch {
    return false;
  }
}

function CanonicalCreateProjectDialog({
  existingProjects,
  busy,
  onClose,
  onSave,
}: {
  existingProjects: BrowserProject[];
  busy: boolean;
  onClose: () => void;
  onSave: (result: ProjectCreateResult) => Promise<void>;
}) {
  const [references, setReferences] = useState<BookingMasterReferenceData | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [projectType, setProjectType] = useState('Installation Project');
  const [workDays, setWorkDays] = useState('1');
  const [customerQuery, setCustomerQuery] = useState('');
  const [selectedCustomerId, setSelectedCustomerId] = useState('');
  const [createCustomer, setCreateCustomer] = useState(false);
  const [customerRequestId] = useState(() => createOfficeLifecycleRequestId('projects-customer-create'));

  const refreshReferences = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      setReferences(await loadBookingMasterReferenceData());
    } catch (cause) {
      setLoadError(cause instanceof Error ? cause.message : 'Canonical CRM could not be loaded.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshReferences();
  }, [refreshReferences]);

  const parsedWorkDays = Number(workDays);
  const validWorkDays = Number.isInteger(parsedWorkDays) && parsedWorkDays > 0;
  const capacity = validWorkDays ? projectCapacityPlan(parsedWorkDays) : null;
  const exactCustomers = exactCustomerMatches(references, customerQuery);
  const exactCustomer = exactCustomers.length === 1 ? exactCustomers[0] : undefined;
  const ambiguousCustomer = exactCustomers.length > 1;
  const selectedCustomer = references?.clients.find((customer) => customer.id === selectedCustomerId);
  const resolvedCustomer = selectedCustomer ?? exactCustomer;
  const results = useMemo(() => matchingCustomers(references, customerQuery), [customerQuery, references]);
  const customerProperties = propertiesForCustomer(references, resolvedCustomer?.id ?? '');
  const canOfferCreate = customerQuery.trim().length >= 2 && exactCustomers.length === 0 && !loading && !loadError;
  const customerReady = Boolean(resolvedCustomer || createCustomer);

  const chooseCustomer = (customer: BookingCustomer) => {
    setCustomerQuery(customerLabel(customer));
    setSelectedCustomerId(customer.id);
    setCreateCustomer(false);
    setSaveError('');
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving || busy) return;
    const form = new FormData(event.currentTarget);
    setSaveError('');
    setSaving(true);
    try {
      if (!references) throw new Error('Canonical CRM is not available. Retry customer data before saving.');
      if (!capacity) throw new Error('Estimated work days must be a positive whole number.');
      const name = String(form.get('name') ?? '').trim();
      const customerNameInput = customerQuery.trim();
      if (!name || !customerNameInput) throw new Error('Project name and customer are required.');

      let customer = references.clients.find((candidate) => candidate.id === resolvedCustomer?.id && candidate.active !== false);
      let customerCreated = false;
      if (!customer) {
        if (!createCustomer) throw new Error('Select an existing CRM customer or explicitly choose Create new customer.');
        const phone = normalizeBookingPhone(String(form.get('customerPhone') ?? ''));
        const email = String(form.get('customerEmail') ?? '').trim();
        if (!phone) throw new Error('Phone / WhatsApp is required to create a canonical customer.');
        const duplicate = references.clients.find((candidate) => {
          const phones = [candidate.phone, candidate.whatsapp]
            .map((value) => normalizeBookingPhone(text(value)))
            .filter(Boolean);
          return phones.includes(phone)
            || Boolean(email && text(candidate.email).toLocaleLowerCase('en') === email.toLocaleLowerCase('en'));
        });
        if (duplicate) throw new Error(`This phone, WhatsApp, or email already belongs to ${customerLabel(duplicate)}. Select that existing customer instead.`);
        const result = await createOfficeCustomer({
          requestId: customerRequestId,
          customer: {
            name: customerNameInput,
            company: customerNameInput,
            legalName: customerNameInput,
            type: 'Commercial',
            phone,
            whatsapp: phone,
            email,
            preferredLanguage: 'Papiamento',
          },
        });
        customer = result.customer as unknown as BookingCustomer;
        customerCreated = true;
        primeLiveSchedulingReferenceCache({ clients: [customer] });
        setReferences((current) => current ? {
          ...current,
          clients: [customer!, ...current.clients.filter((candidate) => candidate.id !== customer!.id)],
        } : current);
      }

      const projectNumber = String(form.get('projectNumber') ?? '').trim().toLocaleUpperCase('en');
      if (!projectNumber) throw new Error('Project number is required.');
      if (existingProjects.some((candidate) => candidate.projectNumber.trim().toLocaleUpperCase('en') === projectNumber)) {
        throw new Error(`Project number ${projectNumber} already exists.`);
      }
      const propertyId = String(form.get('propertyId') ?? '').trim();
      const property = references.properties.find((candidate) => candidate.id === propertyId && candidate.clientId === customer.id && candidate.active !== false);
      if (propertyId && !property) throw new Error('Select an active Service Property that belongs to the selected customer.');
      const startsOn = String(form.get('startsOn') ?? '').trim();
      const estimatedCompletionOn = String(form.get('endsOn') ?? '').trim();
      if (!startsOn || !estimatedCompletionOn || estimatedCompletionOn < startsOn) throw new Error('Enter a valid project date range.');
      const totalUnits = Number(form.get('units'));
      if (!Number.isInteger(totalUnits) || totalUnits < 1) throw new Error('Total units must be a positive whole number.');
      const materialBudgetValue = normalizeOptionalMaterialBudget(form.get('materialBudget'));
      const materialBudget = projectTypeUsesMaterialBudget(projectType) ? materialBudgetValue : null;
      const customerName = customerLabel(customer);
      const stamp = Date.now();
      const project: BrowserProject = {
        id: `PRJ-LOCAL-${stamp}`,
        projectNumber,
        name,
        customerId: customer.id,
        customerName,
        siteId: property?.id ?? '',
        location: text(property?.address) || text(property?.zone) || 'Property to be confirmed',
        contactPerson: customerName,
        type: projectType,
        description: String(form.get('description') ?? '').trim() || `${name} · ${projectType}.`,
        technicianInstructions: String(form.get('technicianInstructions') ?? '').trim() || undefined,
        status: 'Draft',
        priority: 'Normal',
        managerId: '',
        managerName: String(form.get('managerName') ?? '').trim() || 'Not assigned',
        startsOn,
        estimatedCompletionOn,
        totalUnits,
        completedUnits: 0,
        unitType: 'Units',
        ...capacity,
        scheduledFutureHours: 0,
        actualLaborHours: 0,
        materialBudget,
        materialActual: 0,
        assignedVans: [],
        phases: [],
        materials: [],
        expenses: [],
        costEntries: [],
        assignments: [],
      };
      await onSave({ project, customerCreated, customerName });
    } catch (cause) {
      setSaveError(cause instanceof Error ? cause.message : 'The project could not be saved.');
    } finally {
      setSaving(false);
    }
  };

  return <div className={styles.overlay} role="presentation" onMouseDown={(event) => {
    if (event.target === event.currentTarget && !saving && !busy) onClose();
  }}>
    <section className={styles.modal} role="dialog" aria-modal="true" aria-label="Create Project">
      <header><div><span>Projects · Canonical CRM</span><h2>Create Project</h2><p>Search the same customer and property records used by CRM and Scheduling. A new CRM customer is created only after you explicitly select that option and save.</p></div><button type="button" onClick={onClose} disabled={saving || busy}>×</button></header>
      <form onSubmit={submit}>
        <div className={styles.formGrid}>
          <label><span>Project number *</span><input name="projectNumber" required defaultValue={nextProjectNumber(existingProjects)} /></label>
          <label><span>Project type *</span><select name="type" value={projectType} onChange={(event) => setProjectType(event.target.value)}><option>Installation Project</option><option>Service Project</option><option>VRF Project</option><option>Maintenance Contract</option></select></label>
          <label className={styles.formWide}><span>Project name *</span><input name="name" required autoFocus placeholder="Enter the project name" /></label>

          <div className={`${styles.formWide} ${customerStyles.customerPicker}`}>
            <label htmlFor="project-customer-search"><span>Customer name *</span></label>
            <input
              id="project-customer-search"
              name="customerName"
              value={customerQuery}
              required
              role="combobox"
              aria-autocomplete="list"
              aria-expanded={Boolean(customerQuery.trim() && !selectedCustomerId && !createCustomer)}
              aria-controls="project-customer-results"
              aria-describedby="project-customer-help"
              placeholder={loading ? 'Loading customers from CRM…' : 'Start typing a customer name…'}
              onChange={(event) => {
                setCustomerQuery(event.target.value);
                setSelectedCustomerId('');
                setCreateCustomer(false);
                setSaveError('');
              }}
            />
            <small id="project-customer-help" className={customerStyles.fieldHelp}>
              {loading ? 'Searching canonical CRM customers and Service Properties…'
                : loadError ? 'Customer search is unavailable; retry before saving.'
                  : ambiguousCustomer ? 'More than one active CRM customer has this exact name. Select the correct record below.'
                    : resolvedCustomer ? `Existing CRM customer selected · ${resolvedCustomer.id}`
                      : createCustomer ? `New canonical CRM customer: ${customerQuery.trim()}`
                        : 'Select an existing customer or explicitly create a new one.'}
            </small>

            {loadError ? <div className={customerStyles.inlineError} role="alert"><span>{loadError}</span><button type="button" onClick={() => void refreshReferences()}>Retry CRM</button></div> : null}
            {!selectedCustomerId && !createCustomer && customerQuery.trim() && !loading && !loadError ? <div id="project-customer-results" className={customerStyles.customerResults} role="listbox" aria-label="Customer search results">
              {results.map((candidate) => {
                const property = propertiesForCustomer(references, candidate.id)[0];
                return <button key={candidate.id} type="button" role="option" aria-selected={resolvedCustomer?.id === candidate.id} onClick={() => chooseCustomer(candidate)}>
                  <span><strong>{customerLabel(candidate)}</strong><small>{text(candidate.company) && text(candidate.company) !== customerLabel(candidate) ? candidate.company : text(candidate.phone) || text(candidate.email) || candidate.id}</small></span>
                  <em>{text(property?.address) || text(candidate.zone) || 'No property yet'}</em>
                </button>;
              })}
              {canOfferCreate ? <button type="button" className={customerStyles.createCustomerOption} onClick={() => { setSelectedCustomerId(''); setCreateCustomer(true); }}>
                <span><strong>＋ Create “{customerQuery.trim()}”</strong><small>No exact CRM customer selected</small></span><em>New customer</em>
              </button> : null}
              {!results.length && !canOfferCreate ? <p>No matching customer.</p> : null}
            </div> : null}
          </div>

          {createCustomer ? <>
            <label><span>Customer phone / WhatsApp *</span><input name="customerPhone" type="tel" required placeholder="+297 5XX XXXX" /></label>
            <label><span>Customer email · optional</span><input name="customerEmail" type="email" placeholder="name@example.com" /></label>
          </> : null}

          {resolvedCustomer && customerProperties.length ? <label className={styles.formWide}><span>Property / service location</span><select name="propertyId" defaultValue={customerProperties.length === 1 ? customerProperties[0].id : ''} key={resolvedCustomer.id}><option value="">Select later — project remains Draft</option>{customerProperties.map((property) => <option key={property.id} value={property.id}>{text(property.name) || 'Property'} · {text(property.address) || text(property.zone) || property.id}</option>)}</select></label> : null}
          {resolvedCustomer && !customerProperties.length ? <div className={`${styles.formWide} ${customerStyles.inlineNote}`}>This customer has no active Service Property yet. The project can remain Draft, but Scheduling will require a property before work is booked.</div> : null}
          {createCustomer ? <div className={`${styles.formWide} ${customerStyles.inlineNote}`}>The new customer will be created in canonical CRM when you save. No property, appointment, Work Order, or Scheduling capacity will be created automatically.</div> : null}

          <label><span>Total units *</span><input name="units" type="number" min="1" step="1" required defaultValue="1" /></label>
          <label><span>Estimated work days *</span><input name="workDays" type="number" min="1" step="1" required value={workDays} onChange={(event) => setWorkDays(event.target.value)} /></label>
          <label><span>Start date *</span><input name="startsOn" type="date" required defaultValue={nextDate(0)} /></label>
          <label><span>Estimated completion *</span><input name="endsOn" type="date" required defaultValue={nextDate(30)} /></label>
          <label><span>Capacity preview</span><input value={capacity ? `${capacity.estimatedLaborHours}h · ${capacity.estimatedSlots} slots · ${capacity.estimatedWorkDays} van-days` : ''} readOnly /></label>
          <label><span>Project manager</span><input name="managerName" placeholder="Not assigned" /></label>
          {projectTypeUsesMaterialBudget(projectType) ? <label className={styles.formWide}><span>Material budget (Afl.) · optional</span><input name="materialBudget" type="number" min="0" step="0.01" placeholder="No material budget set" /></label> : <div className={`${styles.formWide} ${customerStyles.inlineNote}`}>Service Projects do not require a material-budget baseline. Actual material expenses can still be tracked.</div>}
          <label className={styles.formWide}><span>Project description</span><textarea name="description" rows={3} placeholder="Project objective and general scope" /></label>
          <label className={styles.formWide}><span>Project instructions for all technicians</span><textarea name="technicianInstructions" rows={4} maxLength={2000} placeholder="Access, safety, site, customer, and reporting instructions" /></label>
        </div>
        <div className={customerStyles.dataRule}><strong>CANONICAL CUSTOMER AND PROPERTY</strong><p>Existing customers and properties come from CRM. Phase planning here does not reserve Van capacity; book real visits through Scheduling.</p></div>
        {saveError ? <div className={styles.formError} role="alert">{saveError}</div> : null}
        <footer><button type="button" className={styles.secondaryButton} onClick={onClose} disabled={saving || busy}>Cancel</button><button type="submit" className={styles.primaryButton} disabled={saving || busy || loading || Boolean(loadError) || !customerReady || !validWorkDays}>{saving ? 'Saving…' : 'Create Project'}</button></footer>
      </form>
    </section>
  </div>;
}

const editableProjectStatuses: ProjectStatus[] = ['Draft', 'Planned', 'Active', 'On Hold', 'Near Completion', 'Cancelled'];
const projectPriorities: BrowserProject['priority'][] = ['Low', 'Normal', 'High', 'Critical'];

function CanonicalEditProjectDialog({ project, busy, onClose, onSave }: {
  project: BrowserProject;
  busy: boolean;
  onClose: () => void;
  onSave: (input: BrowserProjectEditInput) => Promise<void>;
}) {
  const [references, setReferences] = useState<BookingMasterReferenceData | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [saveError, setSaveError] = useState('');
  const [saving, setSaving] = useState(false);
  const [projectType, setProjectType] = useState(project.type);
  const [workDays, setWorkDays] = useState(String(project.estimatedWorkDays));
  const [propertyId, setPropertyId] = useState(project.siteId);
  const hasActivity = projectHasOperationalActivity(project);
  const identityLocked = hasActivity || project.status === 'Completed';
  const canChangeProperty = !identityLocked && (!project.serverVersion || !project.siteId);
  const statusLocked = hasActivity || project.status === 'Completed' || !project.siteId;
  const parsedWorkDays = Number(workDays);
  const capacity = Number.isInteger(parsedWorkDays) && parsedWorkDays > 0 ? projectCapacityPlan(parsedWorkDays) : null;
  const committedHours = project.actualLaborHours + project.scheduledFutureHours;
  const allocatedPhaseHours = project.phases.reduce((sum, phase) => sum + phase.estimatedLaborHours, 0);
  const minimumWorkDays = Math.max(1, Math.ceil(Math.max(committedHours, allocatedPhaseHours) / 6), project.serverVersion ? project.estimatedWorkDays : 1);

  const refreshReferences = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      setReferences(await loadBookingMasterReferenceData());
    } catch (cause) {
      setLoadError(cause instanceof Error ? cause.message : 'Canonical CRM could not be loaded.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (canChangeProperty) void refreshReferences();
  }, [canChangeProperty, refreshReferences]);

  const properties = propertiesForCustomer(references, project.customerId);
  const selectedProperty = properties.find((candidate) => candidate.id === propertyId);
  const propertyUnavailable = canChangeProperty && Boolean(propertyId) && Boolean(references) && !selectedProperty;

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving || busy) return;
    const form = new FormData(event.currentTarget);
    setSaveError('');
    setSaving(true);
    try {
      if (!capacity) throw new Error('Estimated work days must be a positive whole number.');
      if (canChangeProperty && (!references || loadError)) throw new Error('Verify this customer’s Service Properties in CRM before saving.');
      if (propertyUnavailable) throw new Error('Select an active Service Property belonging to this Project customer.');
      const siteId = canChangeProperty ? propertyId : project.siteId;
      const type = identityLocked ? project.type : projectType;
      const location = selectedProperty
        ? text(selectedProperty.address) || text(selectedProperty.zone) || text(selectedProperty.name) || project.location
        : siteId === project.siteId ? project.location : 'Property to be confirmed';
      await onSave({
        projectId: project.id,
        name: String(form.get('name') ?? ''),
        managerName: String(form.get('managerName') ?? ''),
        description: String(form.get('description') ?? ''),
        type,
        siteId,
        location,
        status: statusLocked ? project.status : String(form.get('status') ?? project.status) as ProjectStatus,
        priority: String(form.get('priority') ?? project.priority) as BrowserProject['priority'],
        totalUnits: Number(form.get('totalUnits')),
        materialBudget: projectTypeUsesMaterialBudget(type)
          ? normalizeOptionalMaterialBudget(form.get('materialBudget')) : null,
        startsOn: String(form.get('startsOn') ?? ''),
        estimatedCompletionOn: String(form.get('estimatedCompletionOn') ?? ''),
        estimatedWorkDays: parsedWorkDays,
        technicianInstructions: String(form.get('technicianInstructions') ?? ''),
      });
    } catch (cause) {
      setSaveError(cause instanceof Error ? cause.message : 'The Project changes could not be saved.');
    } finally {
      setSaving(false);
    }
  };

  return <div className={styles.overlay} role="presentation" onMouseDown={(event) => {
    if (event.target === event.currentTarget && !saving && !busy) onClose();
  }}>
    <section className={styles.modal} role="dialog" aria-modal="true" aria-labelledby="edit-project-title" aria-describedby="edit-project-description">
      <header><div><span>{project.projectNumber} · Project details</span><h2 id="edit-project-title">Edit Project</h2><p id="edit-project-description">Update the plan and default instructions for future technician visits. Existing Appointments and Work Orders keep their historical details.</p></div><button type="button" aria-label="Close Edit Project" onClick={onClose} disabled={saving || busy}>×</button></header>
      <form onSubmit={submit}>
        <div className={styles.formGrid}>
          <label className={styles.formWide}><span>Project name *</span><input name="name" required autoFocus maxLength={180} defaultValue={project.name} /></label>
          <label><span>Project number · locked</span><input value={project.projectNumber} readOnly /></label>
          <label><span>Customer · locked CRM identity</span><input value={project.customerName} readOnly /></label>
          {canChangeProperty ? <label className={styles.formWide}><span>Property / service location{project.serverVersion ? ' · one-time Draft link' : ''}</span><select name="propertyId" value={propertyId} onChange={(event) => setPropertyId(event.target.value)} disabled={loading || Boolean(loadError)}><option value="">Select later — Project remains Draft</option>{propertyId && !selectedProperty && references ? <option value={propertyId}>{project.location} · current link unavailable in CRM</option> : null}{properties.map((property) => <option key={property.id} value={property.id}>{text(property.name) || 'Property'} · {text(property.address) || text(property.zone) || property.id}</option>)}</select></label> : <label className={styles.formWide}><span>Property / service location · locked</span><input value={project.location} readOnly /></label>}
          {canChangeProperty && loading ? <div className={`${styles.formWide} ${customerStyles.inlineNote}`}>Loading this customer’s active Service Properties…</div> : null}
          {canChangeProperty && loadError ? <div className={`${styles.formWide} ${customerStyles.inlineError}`} role="alert"><span>{loadError}</span><button type="button" onClick={() => void refreshReferences()}>Retry CRM</button></div> : null}
          {propertyUnavailable ? <div className={`${styles.formWide} ${customerStyles.inlineError}`} role="alert"><span>The selected Service Property is inactive or unavailable. Choose an active property before saving.</span></div> : null}
          <label><span>Project type{identityLocked ? ' · locked' : ''}</span><select name="type" value={projectType} onChange={(event) => setProjectType(event.target.value)} disabled={identityLocked}><option>Installation Project</option><option>Service Project</option><option>VRF Project</option><option>Maintenance Contract</option></select></label>
          <label><span>Status{statusLocked ? ' · locked' : ''}</span><select name="status" defaultValue={project.status} disabled={statusLocked}>{project.status === 'Completed' ? <option>Completed</option> : editableProjectStatuses.map((option) => <option key={option}>{option}</option>)}</select></label>
          <label><span>Priority</span><select name="priority" defaultValue={project.priority}>{projectPriorities.map((option) => <option key={option}>{option}</option>)}</select></label>
          <label><span>Project manager</span><input name="managerName" maxLength={180} defaultValue={project.managerName} placeholder="Not assigned" /></label>
          <label><span>Total units *</span><input name="totalUnits" type="number" min={project.completedUnits} step="1" required defaultValue={project.totalUnits} /></label>
          <label><span>Start date *</span><input name="startsOn" type="date" required defaultValue={project.startsOn} /></label>
          <label><span>Estimated completion *</span><input name="estimatedCompletionOn" type="date" required defaultValue={project.estimatedCompletionOn} /></label>
          <label><span>Estimated work days *</span><input name="estimatedWorkDays" type="number" min={minimumWorkDays} step="1" required value={workDays} onChange={(event) => setWorkDays(event.target.value)} /></label>
          <label><span>Labor capacity · 6 one-hour slots/day</span><input value={capacity ? `${capacity.estimatedSlots} slots / ${capacity.estimatedLaborHours}h` : ''} readOnly /></label>
          <label className={styles.formWide}><span>Project description</span><textarea name="description" rows={3} maxLength={5000} defaultValue={project.description} placeholder="Project objective and general scope" /></label>
          <label className={styles.formWide}><span>Technician instructions · default for future visits</span><textarea name="technicianInstructions" rows={4} maxLength={2000} defaultValue={project.technicianInstructions ?? ''} placeholder="Access, safety, site, customer, and reporting instructions" /></label>
          {projectTypeUsesMaterialBudget(projectType) ? <label className={styles.formWide}><span>Material budget (Afl.) · optional</span><input name="materialBudget" type="number" min="0" step="0.01" defaultValue={project.materialBudget ?? ''} placeholder="No material budget set" /></label> : <div className={`${styles.formWide} ${customerStyles.inlineNote}`}>{projectType === project.type ? 'Service Projects do not require a material-budget baseline. Any existing Service Project budget stays unchanged.' : 'Switching to a Service Project removes the old material-budget baseline; recorded actual costs remain unchanged.'}</div>}
        </div>
        <div className={customerStyles.dataRule}><strong>CANONICAL LINKS STAY INTACT</strong><p>Project number and customer cannot change. A shared Project’s existing Service Property is locked. Scheduling uses updated instructions for new visits; existing bookings are not rewritten.</p></div>
        {project.serverVersion ? <div className={customerStyles.inlineNote}>For a shared Project, this editor can increase the approved slot plan but cannot reduce it yet. A reduction needs a canonical Scheduling budget check.</div> : committedHours > 0 || allocatedPhaseHours > 0 ? <div className={customerStyles.inlineNote}>The plan must cover {number(Math.max(committedHours, allocatedPhaseHours), 1)}h already committed or allocated to phases.</div> : null}
        {saveError ? <div className={styles.formError} role="alert">{saveError}</div> : null}
        <footer><button type="button" className={styles.secondaryButton} onClick={onClose} disabled={saving || busy}>Cancel</button><button type="submit" className={styles.primaryButton} disabled={saving || busy || !capacity || Boolean(loadError) || (canChangeProperty && !references) || propertyUnavailable}>{saving || busy ? 'Saving…' : 'Save changes'}</button></footer>
      </form>
    </section>
  </div>;
}

export function ProjectsPhaseWorkspaceV2() {
  const { principal } = useAuth();
  const canView = principal.active && principal.capabilities.has('projects.view');
  const canManage = canView && principal.capabilities.has('projects.manage');
  const ask = useErpDecision(`${principal.userId}:${canManage}`);
  const canManageRef = useRef(canManage);
  canManageRef.current = canManage;
  const principalRef = useRef(principal.userId);
  principalRef.current = principal.userId;
  const [loadedFor, setLoadedFor] = useState('');

  const [state, setState] = useState<BrowserProjectsPreviewState>(EMPTY_PROJECTS_STATE);
  const [ready, setReady] = useState(false);
  const [view, setView] = useState<View>('portfolio');
  const [projectId, setProjectId] = useState('');
  const [query, setQuery] = useState('');
  const [createProjectOpen, setCreateProjectOpen] = useState(false);
  const [editProjectOpen, setEditProjectOpen] = useState(false);
  const [phaseDialog, setPhaseDialog] = useState<{ mode: 'create' | 'edit'; phaseId?: string } | null>(null);
  const [templatesOpen, setTemplatesOpen] = useState(false);
  const [saveTemplateOpen, setSaveTemplateOpen] = useState(false);
  const [schedulePhaseId, setSchedulePhaseId] = useState('');
  const [selectedPhaseId, setSelectedPhaseId] = useState('');
  const [technicianAssignmentId, setTechnicianAssignmentId] = useState('');
  const [companyTemplates, setCompanyTemplates] = useState<PhaseTemplate[]>([]);
  const [notice, setNotice] = useState('');
  const [noticeTone, setNoticeTone] = useState<NoticeTone>('success');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let active = true;
    let sequence = 0;
    setState(EMPTY_PROJECTS_STATE);
    setReady(false);
    if (!canView) {
      setReady(true);
      return undefined;
    }
    const reload = async () => {
      const attempt = ++sequence;
      let loaded;
      try { loaded = await loadSharedProjects(principal.userId); }
      catch (error) {
        if (!active || attempt !== sequence) return;
        loaded = canManage ? loadProjectsWithoutSamples().state : EMPTY_PROJECTS_STATE;
        setNotice(`Shared Projects are unavailable. ${error instanceof Error ? error.message : 'Try again.'}`);
        setNoticeTone('warning');
      }
      if (!active || attempt !== sequence) return;
      setState(loaded);
      setLoadedFor(principal.userId);
      setReady(true);
      setProjectId((current) => loaded.projects.some((project) => project.id === current)
        ? current
        : loaded.selectedProjectId || loaded.projects[0]?.id || '');
      if (!loaded.projects.length) setView('portfolio');
    };
    void reload();
    setCompanyTemplates(loadCompanyTemplates());
    const onStorage = () => { void reload(); };
    window.addEventListener('storage', onStorage);
    window.addEventListener('focus', onStorage);
    window.addEventListener(PROJECTS_CHANGED_EVENT, onStorage);
    return () => {
      active = false;
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('focus', onStorage);
      window.removeEventListener(PROJECTS_CHANGED_EVENT, onStorage);
    };
  }, [canView, canManage, principal.userId]);

  useEffect(() => {
    if (canManage) return;
    setCreateProjectOpen(false);
    setEditProjectOpen(false);
    setPhaseDialog(null);
    setTemplatesOpen(false);
    setSaveTemplateOpen(false);
    setSchedulePhaseId('');
  }, [canManage]);

  const project = state.projects.find((candidate) => candidate.id === projectId);
  const slotSource = useProjectSlotSources(ready && canView ? state.projects : [], principal);
  const phases = useMemo(() => project ? projectPhases(project) : [], [project]);
  const summary = useMemo(() => project ? phaseCapacitySummary(project) : null, [project]);
  const metrics = useMemo(() => project ? projectMetrics(project) : null, [project]);
  const selectedPhase = phases.find((phase) => phase.id === selectedPhaseId) ?? phases[0];
  const editPhase = phaseDialog?.mode === 'edit' ? phases.find((phase) => phase.id === phaseDialog.phaseId) : undefined;
  const schedulePhase = phases.find((phase) => phase.id === schedulePhaseId);
  const technicianAssignment = project?.assignments.find((assignment) => assignment.id === technicianAssignmentId);
  const technicianPhase = technicianAssignment ? phases.find((phase) => phase.id === technicianAssignment.phaseId) : undefined;

  useEffect(() => {
    if (!phases.length) {
      setSelectedPhaseId('');
      return;
    }
    if (!phases.some((phase) => phase.id === selectedPhaseId)) setSelectedPhaseId(phases[0].id);
  }, [phases, selectedPhaseId]);

  const showNotice = (message: string, tone: NoticeTone = 'success') => {
    setNotice(message);
    setNoticeTone(tone);
  };

  const openProject = (candidate: BrowserProject) => {
    const next = { ...state, selectedProjectId: candidate.id };
    setState(next);
    setProjectId(candidate.id);
    setSelectedPhaseId('');
    setTechnicianAssignmentId('');
    setEditProjectOpen(false);
    setView('planner');
    setNotice('');
  };

  const createProject = async ({ project: created, customerCreated, customerName }: ProjectCreateResult) => {
    if (!canManageRef.current) throw new Error('Projects management permission is required.');
    setBusy(true);
    try {
      const next = await commitSharedProjects(state, (latest) => {
        if (latest.projects.some((candidate) => candidate.projectNumber.trim().toLocaleUpperCase('en') === created.projectNumber.trim().toLocaleUpperCase('en'))) {
          throw new Error(`Project number ${created.projectNumber} already exists.`);
        }
        return { ...latest, selectedProjectId: created.id, projects: [created, ...latest.projects] };
      }, {
        uid: principal.userId,
        authorize: () => {
          if (!canManageRef.current || principalRef.current !== principal.userId) throw new Error('Projects management permission changed before save.');
        },
      });
      setState(next);
      setProjectId(created.id);
      setCreateProjectOpen(false);
      setView('planner');
      showNotice(customerCreated
        ? `${customerName} was created in canonical CRM and ${created.projectNumber} was created for phase planning.`
        : `${created.projectNumber} was linked to ${customerName}. You can now create its phases.`);
    } finally {
      setBusy(false);
    }
  };

  const commitProject = async (reducer: (latest: BrowserProject) => BrowserProject) => {
    if (!project) throw new Error('Select a project first.');
    if (!canManageRef.current) throw new Error('Projects management permission is required.');
    setBusy(true);
    try {
      const next = await commitSharedProjects(state, (latest) => {
        const latestProject = latest.projects.find((candidate) => candidate.id === project.id);
        if (!latestProject) throw new Error('The project is no longer available.');
        return replaceProjectInState(latest, reducer(latestProject));
      }, {
        uid: principal.userId,
        authorize: () => {
          if (!canManageRef.current || principalRef.current !== principal.userId) throw new Error('Projects management permission changed before save.');
        },
      });
      setState(next);
      return next.projects.find((candidate) => candidate.id === project.id)!;
    } finally {
      setBusy(false);
    }
  };

  const saveProjectDetails = async (input: BrowserProjectEditInput) => {
    const updated = await commitProject((latest) => editBrowserProject({
      version: 1,
      selectedProjectId: latest.id,
      projects: [latest],
    }, input).projects[0]);
    setEditProjectOpen(false);
    showNotice(`${updated.projectNumber} was updated. New Scheduling visits use the latest Project details and technician instructions; existing bookings were not rewritten.`);
  };

  const savePhase = async (input: PhaseDraftInput) => {
    if (!project) return;
    const before = new Set(project.phases.map((phase) => phase.id));
    const updated = await commitProject((latest) => input.phaseId ? editProjectPhase(latest, input) : createProjectPhase(latest, input));
    const saved = input.phaseId
      ? updated.phases.find((phase) => phase.id === input.phaseId)
      : updated.phases.find((phase) => !before.has(phase.id));
    if (saved) setSelectedPhaseId(saved.id);
    setPhaseDialog(null);
    showNotice(input.phaseId ? `${input.name} was updated.` : `${input.name} was created with ${input.plannedHours}h of phase capacity.`);
  };

  const removePhase = async (phase: PlannedProjectPhase) => {
    if (!await ask(`Delete ${phase.name}? Only phases without scheduled or actual activity may be removed.`)) return;
    try {
      await commitProject((latest) => deleteProjectPhase(latest, phase.id));
      showNotice(`${phase.name} was removed.`);
    } catch (cause) {
      showNotice(cause instanceof Error ? cause.message : 'The phase could not be removed.', 'warning');
    }
  };

  const movePhase = async (phase: PlannedProjectPhase, direction: -1 | 1) => {
    if (!project) return;
    const ordered = projectPhases(project);
    const index = ordered.findIndex((candidate) => candidate.id === phase.id);
    const target = index + direction;
    if (index < 0 || target < 0 || target >= ordered.length) return;
    const ids = ordered.map((candidate) => candidate.id);
    [ids[index], ids[target]] = [ids[target], ids[index]];
    try {
      await commitProject((latest) => reorderProjectPhases(latest, ids));
      showNotice('Phase order updated.');
    } catch (cause) {
      showNotice(cause instanceof Error ? cause.message : 'The phase order could not be saved.', 'warning');
    }
  };

  const applyTemplate = async (template: PhaseTemplate) => {
    const updated = await commitProject((latest) => applyPhaseTemplate(latest, template));
    setTemplatesOpen(false);
    setSelectedPhaseId(projectPhases(updated)[0]?.id ?? '');
    showNotice(`${template.name} was copied into this project. Every phase remains editable.`);
  };

  const saveCompanyTemplate = async (name: string) => {
    if (!project) return;
    const template = companyTemplateFromProject(project, name);
    const next = [template, ...companyTemplates.filter((candidate) => candidate.name.toLocaleLowerCase('en') !== template.name.toLocaleLowerCase('en'))];
    if (!persistCompanyTemplates(next)) throw new Error('The company template could not be saved in this browser.');
    setCompanyTemplates(next);
    setSaveTemplateOpen(false);
    showNotice(`${template.name} is now available under My Company Templates.`);
  };

  const deleteCompanyTemplate = (templateId: string) => {
    const next = companyTemplates.filter((template) => template.id !== templateId);
    if (!persistCompanyTemplates(next)) {
      showNotice('The company template could not be removed.', 'warning');
      return;
    }
    setCompanyTemplates(next);
    showNotice('Company template removed.');
  };

  const createAssignment = async (input: PreviewPhaseAssignmentInput) => {
    if (!project) return;
    const before = new Set(project.assignments.map((assignment) => assignment.id));
    const updated = await commitProject((latest) => schedulePreviewPhaseAssignment(latest, input));
    const assignment = updated.assignments.find((candidate) => !before.has(candidate.id));
    setSchedulePhaseId('');
    if (assignment) setTechnicianAssignmentId(assignment.id);
    showNotice('This simulated phase visit did not reserve capacity in the live Scheduling agenda.');
  };

  const updateAssignment = async (assignmentId: string, status: ProjectAssignment['status']) => {
    try {
      await commitProject((latest) => updatePreviewAssignmentStatus(latest, assignmentId, status));
      showNotice(`Assignment ${assignmentId} is now ${status.toLocaleLowerCase('en')}.`);
    } catch (cause) {
      showNotice(cause instanceof Error ? cause.message : 'The assignment status could not be saved.', 'warning');
    }
  };

  const completeAssignment = async (input: { actualHours: number; unitsCompleted: number; note: string; evidenceCount: number; checklistCompletedIds: string[] }) => {
    try {
      await commitProject((latest) => completePreviewPhaseAssignment(latest, {
        assignmentId: technicianAssignmentId,
        actualHours: input.actualHours,
        unitsCompleted: input.unitsCompleted,
        note: input.note,
        evidenceCount: input.evidenceCount,
        checklistCompletedIds: input.checklistCompletedIds,
        postedAt: new Date().toISOString(),
        technicianName: principal.displayName,
      }));
      showNotice('Simulated technician progress was recorded in phase planning, not in the live Field app.');
    } catch (cause) {
      showNotice(cause instanceof Error ? cause.message : 'The assignment could not be completed.', 'warning');
      throw cause;
    }
  };

  const completePhase = async (phase: PlannedProjectPhase) => {
    try {
      await commitProject((latest) => markProjectPhaseComplete(latest, phase.id));
      showNotice(`${phase.name} was marked complete after its blockers were revalidated.`);
    } catch (cause) {
      showNotice(cause instanceof Error ? cause.message : 'The phase could not be completed.', 'warning');
    }
  };

  const copyBriefing = async (phase: PlannedProjectPhase) => {
    if (!project) return;
    try {
      await navigator.clipboard.writeText(phaseBriefing(project, phase));
      showNotice('Structured project and phase briefing copied.');
    } catch {
      showNotice('The browser could not copy the briefing.', 'warning');
    }
  };

  if (!canView) return <section className={styles.workspace}><article className={styles.panel}><div className={styles.emptyState}><span>PR</span><h2>Projects access required</h2><p>Your role does not have permission to view Projects.</p></div></article></section>;
  if (!ready || loadedFor !== principal.userId) return <div className={styles.loading}>Loading Projects…</div>;

  if (view === 'technician' && project) {
    return <ProjectPhaseTechnicianPreview
      project={project}
      phase={technicianPhase}
      assignment={technicianAssignment}
      canManage={canManage}
      busy={busy}
      notice={notice}
      noticeTone={noticeTone}
      onDismissNotice={() => setNotice('')}
      onBack={() => setView('planner')}
      onStart={() => void updateAssignment(technicianAssignmentId, 'In Progress')}
      onPause={() => void updateAssignment(technicianAssignmentId, 'Paused')}
      onComplete={completeAssignment}
    />;
  }

  const filtered = state.projects.filter((candidate) => {
    const needle = query.trim().toLocaleLowerCase('en');
    return !needle || [candidate.projectNumber, candidate.name, candidate.customerName, candidate.location, candidate.type]
      .some((value) => value.toLocaleLowerCase('en').includes(needle));
  });
  const portfolioHours = state.projects.reduce((sum, candidate) => sum + candidate.actualLaborHours, 0);
  const portfolioSpend = state.projects.reduce((sum, candidate) => sum + candidate.materialActual, 0);
  const atRisk = state.projects.filter((candidate) => projectSlotProgress(candidate, state.projects, slotSource.sources).overBudget > 0
    || (candidate.materialBudget !== null && candidate.materialActual > candidate.materialBudget)).length;
  const slotsVerified = slotSource.ready && state.projects.every((candidate) => projectSlotProgress(candidate, state.projects, slotSource.sources).complete);

  if (view === 'portfolio' || !project || !summary || !metrics) {
    return <section className={styles.workspace} aria-busy={busy}>
      {notice ? <div className={`${styles.notice} ${noticeTone === 'warning' ? styles.noticeWarning : ''}`}><span>{noticeTone === 'warning' ? '!' : '✓'}</span><p>{notice}</p><button type="button" onClick={() => setNotice('')}>×</button></div> : null}
      <header className={styles.pageHeader}><div><span>Commercial & Project Operations</span><h1>Projects</h1><p>Select an existing Project or create one by choosing its canonical CRM customer and property. Then define the phases according to your own execution plan.</p></div><div className={styles.headerActions}><button type="button" className={styles.primaryButton} onClick={() => setCreateProjectOpen(true)} disabled={!canManage}>＋ Create Project</button></div></header>
      <div className={styles.metrics}>
        <Metric code="PR" label="Project records" value={String(state.projects.length)} note="No seeded samples" tone="blue" />
        <Metric code="AR" label="Over budget" value={slotsVerified ? String(atRisk) : '—'} note={slotsVerified ? 'Verified slot or material overruns' : 'Slot totals pending verification'} tone={!slotsVerified ? 'amber' : atRisk ? 'red' : 'green'} />
        <Metric code="HR" label="Actual project hours" value={`${number(portfolioHours, 1)}h`} note="Across visible Project records" tone="purple" />
        <Metric code="AF" label="Material actuals" value={money(portfolioSpend)} note="Recorded Project consumption" tone="green" />
      </div>
      <article className={styles.panel}>
        <div className={styles.portfolioToolbar}><label><span>⌕</span><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search Project number, customer, location…" /></label><strong>{filtered.length} project{filtered.length === 1 ? '' : 's'}</strong></div>
        {!state.projects.length ? <div className={styles.emptyState}><span>PR</span><h2>No Projects available</h2><p>Create a Project by selecting its CRM customer and property. Existing browser Projects remain available on the browser where they were created until you save them for shared access.</p><button type="button" className={styles.primaryButton} onClick={() => setCreateProjectOpen(true)} disabled={!canManage}>Create Project from CRM</button></div> : <div className={styles.projectTable}>
          <div className={styles.projectTableHeader}><span>Project</span><span>Customer / Location</span><span>Physical</span><span>Van slots</span><span>Materials</span><span>Status</span><span>Action</span></div>
          {filtered.map((candidate) => {
            const candidateMetrics = projectMetrics(candidate);
            return <div className={styles.projectRow} key={candidate.id}>
              <div><strong>{candidate.name}</strong><small>{candidate.projectNumber} · {candidate.type}</small></div>
              <div><strong>{candidate.customerName}</strong><small>{candidate.location}</small></div>
              <div><strong>{percent(candidateMetrics.physicalCompletion)}</strong><Progress value={candidateMetrics.physicalCompletion} /><small>Recorded completion</small></div>
              <div><ProjectSlotBudgetProgress project={candidate} projects={state.projects} source={slotSource} compact /></div>
              <div><strong>{money(candidate.materialActual)}</strong><small>{candidate.materialBudget === null ? 'No baseline' : `of ${money(candidate.materialBudget)}`}</small></div>
              <div><Pill label={candidate.status} tone={projectStatusTone(candidate.status)} /></div>
              <div><button type="button" className={styles.primaryButton} onClick={() => openProject(candidate)}>Open Phases</button></div>
            </div>;
          })}
        </div>}
      </article>
      {createProjectOpen ? <CanonicalCreateProjectDialog existingProjects={state.projects} busy={busy} onClose={() => setCreateProjectOpen(false)} onSave={createProject} /> : null}
    </section>;
  }

  const allocationStyle = { '--allocation': `${Math.min(360, summary.allocationPercent * 3.6)}deg` } as CSSProperties;
  const selectedAssignments = selectedPhase ? phaseAssignments(project, selectedPhase.id) : [];
  const blockers = selectedPhase ? phaseCompletionBlockers(project, selectedPhase.id) : [];
  const completedPhases = phases.filter((phase) => phase.workflowStatus === 'Completed').length;

  return <section className={styles.workspace} aria-busy={busy}>
    {!canManage ? <div className={`${styles.notice} ${styles.noticeWarning}`}><span>i</span><p>Your account has read-only Projects access.</p></div> : null}
    {notice ? <div className={`${styles.notice} ${noticeTone === 'warning' ? styles.noticeWarning : ''}`}><span>{noticeTone === 'warning' ? '!' : '✓'}</span><p>{notice}</p><button type="button" onClick={() => setNotice('')}>×</button></div> : null}

    <header className={styles.pageHeader}><div><nav><button type="button" onClick={() => setView('portfolio')}>Projects</button><span>›</span><span>{project.projectNumber}</span></nav><div className={styles.titleLine}><h1>{project.name}</h1><Pill label={project.status} tone={projectStatusTone(project.status)} /></div><p>{project.projectNumber} · {project.type} · {project.location}</p></div><div className={styles.headerActions}><button type="button" className={styles.secondaryButton} onClick={() => setView('portfolio')}>← Portfolio</button><button type="button" className={styles.secondaryButton} onClick={() => setEditProjectOpen(true)} disabled={!canManage}>✎ Edit Project</button><button type="button" className={styles.primaryButton} onClick={() => setPhaseDialog({ mode: 'create' })} disabled={!canManage}>＋ Create Custom Phase</button></div></header>

    <div className={styles.projectContext}><label><span>Current project</span><select value={project.id} onChange={(event) => { const next = state.projects.find((candidate) => candidate.id === event.target.value); if (next) openProject(next); }}>{state.projects.map((candidate) => <option key={candidate.id} value={candidate.id}>{candidate.projectNumber} · {candidate.name}</option>)}</select></label><div><span>Customer</span><strong>{project.customerName}</strong></div><div><span>Project manager</span><strong>{project.managerName}</strong></div><div><span>Project dates</span><strong>{dateLabel(project.startsOn)} – {dateLabel(project.estimatedCompletionOn)}</strong></div></div>

    <div className={styles.metrics}>
      <Metric code="ST" label="Status" value={project.status} note={metrics.health} tone={metrics.health === 'On Track' ? 'green' : metrics.health === 'At Risk' ? 'amber' : 'red'} />
      <Metric code="PC" label="Physical completion" value={percent(metrics.physicalCompletion)} note={`${project.completedUnits} / ${project.totalUnits} ${project.unitType.toLocaleLowerCase('en')}`} tone="purple" />
      <Metric code="LB" label="Labor budget" value={`${number(project.estimatedLaborHours)}h`} note={`${project.estimatedSlots} slots · ${project.estimatedWorkDays} van-days`} tone="green" />
      <Metric code="PA" label="Phase allocation" value={`${number(summary.allocated)}h`} note={`${number(summary.unallocated)}h unallocated`} tone={summary.unallocated ? 'blue' : 'green'} />
      <Metric code="SC" label="Scheduled" value={`${number(summary.scheduled, 1)}h`} note="Phase preview reservations" tone="blue" />
      <Metric code="AC" label="Actual phase labor" value={`${number(summary.actual, 1)}h`} note={`${completedPhases} / ${phases.length} phases complete`} tone="amber" />
    </div>

    <ProjectSlotBudgetProgress project={project} projects={state.projects} source={slotSource} />
    {canManage ? <ProjectCapacityCorrection key={`${principal.userId}:${project.id}`} project={project} uid={principal.userId} onSaved={(saved) => {
      if (principalRef.current !== principal.userId) return;
      if (saved) setState(current => replaceProjectInState(current, saved));
      else window.dispatchEvent(new Event(PROJECTS_CHANGED_EVENT));
      slotSource.refresh();
    }} /> : null}

    <div className={styles.tabs}><button type="button" disabled>Overview</button><button type="button" className={styles.activeTab}>Phases</button><button type="button" disabled>Materials</button><button type="button" disabled>Expenses</button><button type="button" disabled>Financials</button><span /><small>Phase planning is available here; other sections are not active yet.</small></div>

    <div className={styles.mainLayout}>
      <main className={styles.mainColumn}>
        <article className={styles.panel}>
          <div className={styles.panelHeader}><div><span>Owner-defined execution plan</span><h2>Project Phases</h2><p>Create each phase manually or copy an optional editable template. The combined phase allocation cannot exceed the Project’s approved labor capacity.</p></div><div className={styles.panelActions}><button type="button" className={styles.primaryButton} onClick={() => setPhaseDialog({ mode: 'create' })} disabled={!canManage}>＋ Create Custom Phase</button><button type="button" className={styles.secondaryButton} onClick={() => setTemplatesOpen(true)} disabled={!canManage}>Templates</button><button type="button" className={styles.secondaryButton} onClick={() => setSaveTemplateOpen(true)} disabled={!canManage || !phases.length}>Save as Template</button></div></div>
          <div className={styles.capacityStrip}><div><span>Total approved</span><strong>{number(summary.total)}h</strong><small>{project.estimatedSlots} slots</small></div><div><span>Allocated</span><strong>{number(summary.allocated)}h</strong><small>{percent(summary.allocationPercent)}</small></div><div><span>Unallocated</span><strong>{number(summary.unallocated)}h</strong></div><div><span>Scheduled</span><strong>{number(summary.scheduled, 1)}h</strong></div><div><span>Actual</span><strong>{number(summary.actual, 1)}h</strong></div></div>
          {!phases.length ? <div className={styles.emptyState}><span>PH</span><h2>No phases yet</h2><p>Create the phases according to your own project plan. Suggested and company templates are optional and fully editable.</p><div><button type="button" className={styles.primaryButton} onClick={() => setPhaseDialog({ mode: 'create' })} disabled={!canManage}>＋ Create First Phase</button><button type="button" className={styles.secondaryButton} onClick={() => setTemplatesOpen(true)} disabled={!canManage}>Browse Optional Templates</button></div></div> : <div className={styles.phaseList}>
            {phases.map((phase, index) => {
              const progress = phaseProgressPercent(phase);
              const risk = phaseRisk(project, phase);
              const scheduled = phaseScheduledHours(project, phase.id);
              const remaining = phaseRemainingHours(project, phase);
              return <article key={phase.id} className={`${styles.phaseCard} ${selectedPhase?.id === phase.id ? styles.phaseCardSelected : ''}`}>
                <div className={styles.phaseOrder}><button type="button" onClick={() => void movePhase(phase, -1)} disabled={!canManage || index === 0}>↑</button><i>{index + 1}</i><button type="button" onClick={() => void movePhase(phase, 1)} disabled={!canManage || index === phases.length - 1}>↓</button></div>
                <button type="button" className={styles.phaseMain} onClick={() => setSelectedPhaseId(phase.id)}><div><strong>{phase.name}</strong><small>{phase.scopeOfWork}</small><span><Pill label={phase.workflowStatus} tone={statusTone(phase.workflowStatus)} /><Pill label={risk} tone={riskTone(risk)} /></span></div></button>
                <div className={styles.phaseNumbers}><div><span>Planned</span><strong>{number(phase.estimatedLaborHours)}h</strong></div><div><span>Scheduled</span><strong>{number(scheduled, 1)}h</strong></div><div><span>Actual</span><strong>{number(phase.actualLaborHours, 1)}h</strong></div><div><span>Available</span><strong>{number(remaining, 1)}h</strong></div></div>
                <div className={styles.phaseProgress}><span>{percent(progress)} · {phase.progressMethod}</span><Progress value={progress} tone={risk === 'On Track' ? 'green' : risk === 'At Risk' ? 'amber' : 'red'} /><small>{dateLabel(phase.startsOn)} – {dateLabel(phase.endsOn)}</small></div>
                <div className={styles.phaseActions}><button type="button" onClick={() => setPhaseDialog({ mode: 'edit', phaseId: phase.id })} disabled={!canManage}>Edit</button><button type="button" onClick={() => project.serverVersion ? window.location.assign('/scheduling/') : setSchedulePhaseId(phase.id)} disabled={!canManage || phase.workflowStatus === 'Completed' || phase.workflowStatus === 'Cancelled'}>{project.serverVersion ? 'Open Scheduling' : 'Plan Visit'}</button><button type="button" onClick={() => void completePhase(phase)} disabled={!canManage || Boolean(project.serverVersion) || phase.workflowStatus === 'Completed'}>Complete</button><button type="button" onClick={() => void removePhase(phase)} disabled={!canManage}>Delete</button></div>
              </article>;
            })}
          </div>}
        </article>

        {selectedPhase ? <article className={styles.panel}><div className={styles.panelHeader}><div><span>Phase activity</span><h2>{selectedPhase.name}</h2><p>Planned visits and technician progress associated with this phase.</p></div><button type="button" className={styles.secondaryButton} onClick={() => void copyBriefing(selectedPhase)}>Copy Technician Briefing</button></div>{selectedAssignments.length ? <div className={styles.assignmentList}>{selectedAssignments.map((assignment) => <div key={assignment.id}><div><strong>{assignment.scheduledDate ? dateLabel(assignment.scheduledDate) : 'Date pending'} · {assignment.vanId.replace('VAN-', 'Van ')}</strong><small>{assignment.scheduledHours}h · {assignment.technicianIds.join(' · ') || 'Crew not entered'}</small></div><Pill label={assignment.postedAt ? 'Posted' : assignment.status} tone={assignment.postedAt ? 'green' : assignment.status === 'Paused' ? 'amber' : 'blue'} /><button type="button" className={styles.primaryButton} onClick={() => { setTechnicianAssignmentId(assignment.id); setView('technician'); }}>Open Technician View</button></div>)}</div> : <div className={styles.emptyInline}><p>No visits have been planned for this phase.</p><button type="button" className={styles.secondaryButton} onClick={() => project.serverVersion ? window.location.assign('/scheduling/') : setSchedulePhaseId(selectedPhase.id)} disabled={!canManage}>{project.serverVersion ? 'Open Scheduling' : 'Plan First Visit'}</button></div>}</article> : null}
      </main>

      <aside className={styles.rightRail}>
        <article className={styles.panel}><div className={styles.railHeader}><span>Phase capacity allocation</span><h2>{number(summary.allocated)}h of {number(summary.total)}h</h2></div><div className={styles.capacityRing} style={allocationStyle}><div><strong>{percent(summary.allocationPercent)}</strong><span>allocated</span></div></div><dl className={styles.summaryList}><div><dt>Unallocated</dt><dd>{number(summary.unallocated)}h</dd></div><div><dt>Scheduled</dt><dd>{number(summary.scheduled, 1)}h</dd></div><div><dt>Actual</dt><dd>{number(summary.actual, 1)}h</dd></div></dl></article>
        {selectedPhase ? <article className={styles.panel}><div className={styles.railHeader}><span>Selected phase</span><h2>{selectedPhase.name}</h2></div><dl className={styles.detailList}><div><dt>Objective</dt><dd>{selectedPhase.objective}</dd></div><div><dt>Scope of work</dt><dd>{selectedPhase.scopeOfWork}</dd></div><div><dt>Out of scope</dt><dd>{selectedPhase.outOfScope || 'Not specified'}</dd></div><div><dt>Technician instructions</dt><dd>{selectedPhase.technicianInstructions || 'Not specified'}</dd></div><div><dt>Completion criteria</dt><dd>{selectedPhase.completionCriteria}</dd></div><div><dt>Manager</dt><dd>{selectedPhase.responsibleManager}</dd></div></dl>{blockers.length ? <div className={styles.blockerBox}><strong>Completion blockers</strong>{blockers.map((blocker) => <span key={blocker}>• {blocker}</span>)}</div> : <div className={styles.readyBox}>No completion blockers detected.</div>}</article> : null}
      </aside>
    </div>

    {editProjectOpen ? <CanonicalEditProjectDialog key={`${project.id}:${project.serverVersion ?? 0}`} project={project} busy={busy} onClose={() => setEditProjectOpen(false)} onSave={saveProjectDetails} /> : null}
    {phaseDialog ? <PhaseDialog project={project} phase={editPhase} busy={busy} onClose={() => setPhaseDialog(null)} onSave={savePhase} /> : null}
    {templatesOpen ? <TemplateDialog project={project} suggested={suggestedPhaseTemplates} company={companyTemplates} busy={busy} onClose={() => setTemplatesOpen(false)} onApply={applyTemplate} onDeleteCompany={deleteCompanyTemplate} /> : null}
    {saveTemplateOpen ? <SaveTemplateDialog project={project} busy={busy} onClose={() => setSaveTemplateOpen(false)} onSave={saveCompanyTemplate} /> : null}
    {schedulePhase ? <SchedulePhaseDialog project={project} phase={schedulePhase} busy={busy} onClose={() => setSchedulePhaseId('')} onSave={createAssignment} /> : null}
  </section>;
}
