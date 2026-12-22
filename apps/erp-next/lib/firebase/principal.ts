import type { UserRole } from '../domain';
import { roleCapabilities, type AuthPrincipal } from '../security';
import { getFirebaseUserProfile } from './firestore-rest';
import { FirebaseRequestError } from './request-error';
import { requireFirebaseWebSession } from './session';

type FirebaseUserProfile = {
  id: string;
  name?: string;
  displayName?: string;
  email?: string;
  role?: string;
  staffId?: string | null;
  vanId?: string | null;
  active?: boolean;
};

function normalizeRole(value?: string): UserRole | null {
  const role = (value ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (role === 'owner' || role === 'admin' || role === 'superadmin' || role === 'super_admin') return 'super_admin';
  if (role === 'operation' || role === 'operations' || role === 'manager' || role === 'supervisor') return 'operations';
  if (role === 'office' || role === 'operator' || role === 'office_operator') return 'office_operator';
  if (role === 'finance' || role === 'accounting') return 'finance';
  if (role === 'warehouse' || role === 'inventory') return 'warehouse';
  if (role === 'sales') return 'sales';
  if (role === 'project_manager' || role === 'projects') return 'project_manager';
  if (role === 'technician' || role === 'tech') return 'technician';
  if (role === 'auditor' || role === 'readonly' || role === 'read_only') return 'auditor';
  return null;
}

function optionalId(value?: string | null) {
  const normalized = value?.trim();
  return normalized || undefined;
}

export async function loadFirebasePrincipal(): Promise<AuthPrincipal> {
  const session = await requireFirebaseWebSession();
  const profile = await getFirebaseUserProfile<FirebaseUserProfile>(session.uid);
  if (!profile) throw new FirebaseRequestError('This Firebase account has no DEMAC ERP profile and is not provisioned for access.', 403);
  if (profile.active !== true) throw new FirebaseRequestError('This DEMAC ERP account is inactive.', 403);

  const role = normalizeRole(profile.role);
  if (!role) throw new FirebaseRequestError('ERP role is not recognized for this account.', 403);

  const staffId = optionalId(profile.staffId);
  const vanId = optionalId(profile.vanId);
  if (role === 'technician' && !staffId) {
    throw new FirebaseRequestError('This technician account is not linked to a canonical DEMAC staff profile.', 403);
  }

  return {
    userId: session.uid,
    displayName: profile.name ?? profile.displayName ?? session.displayName ?? session.email,
    role,
    active: true,
    staffId,
    vanId,
    capabilities: roleCapabilities[role],
  };
}
