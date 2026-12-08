'use client';
import { useState } from 'react';
import { useAuth } from '@/components/auth/auth-provider';
import { Account, AccountType, accountTypes, isDescendant, orderedAccounts } from './accounting-model';
import { AccountingShell, useAccountList, useAccountingMutation } from './accounting-shell';
import styles from './accounting.module.css';

const blank = (): Account => ({
  id: crypto.randomUUID(),
  name: '',
  code: '',
  type: 'income',
  active: true,
  parentId: null,
  version: 0,
});

function Accounts({ userId, canEdit }: { userId: string; canEdit: boolean }) {
  const [revision, setRevision] = useState(0);
  const [draft, setDraft] = useState<Account | null>(null);
  const [filter, setFilter] = useState('');
  const [typeFilter, setTypeFilter] = useState('');
  const { accounts, error } = useAccountList(revision);
  const mutation = useAccountingMutation('accounts', userId, () => {
    setDraft(null);
    setRevision((r) => r + 1);
  });
  const tree = accounts ? orderedAccounts(accounts) : [];
  const branchIds = new Set(tree.map(({ account }) => account.parentId));
  const patch = (values: Partial<Account>) => setDraft((d) => (d ? { ...d, ...values } : null));
  return (
    <AccountingShell view="accounts">
      {mutation.status}
      {error && (
        <div className={styles.error} role="alert">
          {error} <button onClick={() => setRevision((r) => r + 1)}>Actualizar</button>
        </div>
      )}
      {draft && (
        <form
          className={styles.panel}
          onSubmit={(e) => {
            e.preventDefault();
            mutation.save('save_account', {
              id: draft.id,
              code: draft.code.trim(),
              name: draft.name.trim(),
              type: draft.type,
              parentId: draft.parentId,
              active: draft.active,
              expectedVersion: draft.version,
            });
          }}
        >
          <h2>{draft.version ? 'Editar cuenta' : 'Nueva cuenta'}</h2>
          <fieldset disabled={mutation.locked || !accounts}>
            <div className={styles.fields}>
              <label>
                Código
                <input
                  required
                  maxLength={32}
                  value={draft.code}
                  onChange={(e) => patch({ code: e.target.value })}
                />
              </label>
              <label>
                Nombre
                <input
                  required
                  maxLength={100}
                  value={draft.name}
                  onChange={(e) => patch({ name: e.target.value })}
                />
              </label>
              <label>
                Tipo
                <select
                  disabled={!!draft.version}
                  value={draft.type}
                  onChange={(e) => patch({ type: e.target.value as AccountType, parentId: null })}
                >
                  {Object.entries(accountTypes).map(([id, name]) => (
                    <option value={id} key={id}>
                      {name}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Cuenta superior
                <select
                  value={draft.parentId ?? ''}
                  onChange={(e) => patch({ parentId: e.target.value || null })}
                >
                  <option value="">Sin cuenta superior</option>
                  {tree
                    .filter(
                      ({ account }) =>
                        account.type === draft.type &&
                        account.active &&
                        account.id !== draft.id &&
                        !isDescendant(account, draft.id, accounts ?? []),
                    )
                    .map(({ account }) => (
                      <option value={account.id} key={account.id}>
                        {account.code} · {account.name}
                      </option>
                    ))}
                </select>
              </label>
              {draft.version > 0 && (
                <label>
                  Estado
                  <select
                    value={draft.active ? 'active' : 'archived'}
                    onChange={(e) => patch({ active: e.target.value === 'active' })}
                  >
                    <option value="active">Activa</option>
                    <option value="archived">Archivada</option>
                  </select>
                </label>
              )}
            </div>
            <div className={styles.actions}>
              <button
                type="button"
                onClick={() => {
                  setDraft(null);
                  setRevision((r) => r + 1);
                }}
              >
                Cancelar
              </button>
              <button className={styles.primary}>{draft.version ? 'Guardar cambios' : 'Crear cuenta'}</button>
            </div>
          </fieldset>
        </form>
      )}
      <section className={styles.panel}>
        <header className={styles.head}>
          <h2>Cuentas y subcuentas</h2>
          {canEdit && !draft && (
            <button
              className={styles.primary}
              disabled={!accounts || mutation.locked}
              onClick={() => setDraft(blank())}
            >
              Nueva cuenta
            </button>
          )}
        </header>
        <div className={styles.fields}>
          <label>
            Buscar por nombre o código
            <input type="search" value={filter} onChange={(e) => setFilter(e.target.value)} />
          </label>
          <label>
            Filtrar por tipo
            <select value={typeFilter} onChange={(e) => setTypeFilter(e.target.value)}>
              <option value="">Todos los tipos</option>
              {Object.entries(accountTypes).map(([id, name]) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>
          </label>
        </div>
        {!accounts ? (
          !error && <p role="status">Cargando cuentas…</p>
        ) : (
          <div className={styles.scroll}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th>Código</th>
                  <th>Cuenta</th>
                  <th>Tipo</th>
                  <th>Estado</th>
                  {canEdit && <th>Acción</th>}
                </tr>
              </thead>
              <tbody>
                {tree
                  .filter(
                    ({ account }) =>
                      (!typeFilter || account.type === typeFilter) &&
                      (account.code + ' ' + account.name)
                        .toLocaleLowerCase()
                        .includes(filter.trim().toLocaleLowerCase()),
                  )
                  .map(({ account, depth }) => (
                    <tr
                      key={account.id}
                      className={branchIds.has(account.id) ? styles.groupAccount : undefined}
                    >
                      <td>{account.code}</td>
                      <td style={{ paddingInlineStart: Math.min(depth, 8) * 13 + 9 + 'px' }}>
                        {account.name}
                      </td>
                      <td>{accountTypes[account.type]}</td>
                      <td>
                        <span className={styles.accountStatus} data-active={account.active}>
                          {account.active ? 'Activa' : 'Archivada'}
                        </span>
                      </td>
                      {canEdit && (
                        <td>
                          <button
                            disabled={!!draft || mutation.locked}
                            onClick={() => setDraft({ ...account })}
                            aria-label={'Editar ' + account.name}
                          >
                            Editar
                          </button>
                        </td>
                      )}
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </AccountingShell>
  );
}

export function CommercialAccounts() {
  const { principal } = useAuth();
  return (
    <Accounts
      key={principal.userId}
      userId={principal.userId}
      canEdit={['super_admin', 'finance'].includes(principal.role)}
    />
  );
}
