/**
 * Which accounts exist, what each one is, and which ones are the same money.
 *
 * This panel is the fix for the one error in the whole application that makes every
 * figure look better than it is. An off-budget "Investments" account in Actual and the
 * positions behind it in Ghostfolio are the same euros; counted twice, net worth is
 * flattering and nothing on screen says so. So the server offers `dedupe` — pairs it
 * suspects — and linking them keeps exactly one side counting. Linking is never
 * automatic: only the person who set both tools up knows whether the Ghostfolio
 * account really mirrors that Actual one.
 *
 * Two rows for one linked pair used to render as two independent list items, each with
 * its own badge and buttons — which is what actually caused #245: nothing on screen
 * said the two were already the same account, so unchecking "count toward net worth"
 * on what looked like a duplicate zeroed out real money instead of a real duplicate.
 * A link is now one block — one name pair, one net-worth toggle, one Unlink button —
 * because it is one pot of money and has exactly one on/off state. An account with no
 * equivalent on the other side still renders as its own row.
 *
 * Every control writes immediately rather than collecting into a form with a save
 * button. Each is a single independent judgement — this is a credit card, that one is
 * not part of net worth — and the response is the whole settings payload, so a row
 * that changes because another row changed arrives without this panel having to work
 * out which.
 *
 * A list of rows rather than a table: several columns of controls do not survive a
 * 375px screen, and the columns here have nothing to align across rows anyway.
 */
import { Fragment, type ReactNode } from 'react'
import { useT } from '../i18n.ts'
import { formatList } from '../shared.ts'
import type { AccountSetting, Settings } from '../shared.ts'
import { ACCOUNT_KINDS } from './kinds.ts'
import { Panel } from './Panel.tsx'
import type { SettingsPanelProps } from './state.ts'

/** One Wealthfolio account as the link control offers it: both part ids and a name. */
type WealthfolioAccount = Settings['wealthfolioAccounts'][number]

export function AccountsPanel({ settings, state, owner }: SettingsPanelProps): ReactNode {
  const { t, language } = useT()
  const { accounts, dedupe, wealthfolioAccounts, wealthfolioLinkNotice } = settings

  const nameOf = (id: string): string =>
    accounts.find((account) => account.id === id)?.name ?? id

  const patch = (id: string, body: Record<string, unknown>): void => {
    state.save(`account:${id}`, 'PATCH', `/api/settings/accounts/${id}`, body)
  }

  /** The Actual row a Wealthfolio account is linked to, by its holdings part (#657). */
  const twinOf = (pair: WealthfolioAccount): string | null =>
    accounts.find((account) => account.id === pair.holdingsId)?.actualTwinId ?? null

  const mirror = (actualId: string, pair: WealthfolioAccount, linked: boolean): void => {
    state.save(`mirror:${pair.holdingsId}`, 'POST', `/api/settings/accounts/${actualId}/mirror`, {
      partIds: [pair.holdingsId, pair.cashId],
      linked,
    })
  }

  /** The link control for one Actual row: its linked accounts and the unlinked ones. */
  const mirrorControl = (account: AccountSetting): ReactNode => {
    if (account.source !== 'actual') return null
    const offered = wealthfolioAccounts.filter((pair) => {
      const twin = twinOf(pair)
      return twin === null || twin === account.id
    })
    if (offered.length === 0) return null
    return (
      <MirrorChecklist
        actualId={account.id}
        offered={offered}
        isLinked={(pair) => twinOf(pair) === account.id}
        locked={!owner || state.busy}
        onToggle={(pair, linked) => mirror(account.id, pair, linked)}
      />
    )
  }

  /** "Mirrors X (Actual Budget)" under a linked Wealthfolio part. */
  const mirrorsLabel = (account: AccountSetting): ReactNode =>
    account.source !== 'wealthfolio' || account.actualTwinId === null ? null : (
      <p className="account__linked muted">
        {t('settings:accounts.mirror.mirrors', {
          name: nameOf(account.actualTwinId),
          source: t('source.actual'),
        })}
      </p>
    )

  return (
    <Panel
      title={t('settings:accounts.title')}
      hint={t('settings:accounts.hint')}
      notice={owner ? null : <p className="panel__meta muted">{t('settings:viewerOnly')}</p>}
    >
      {accounts.length === 0 ? (
        <p className="muted">{t('settings:accounts.none')}</p>
      ) : (
        <>
          {/*
            Neutral, not a warning (O2): net worth is still written, and only the owner
            knows whether an Actual account tracks a Wealthfolio one.
          */}
          {wealthfolioLinkNotice ? (
            <p className="notice notice--info">
              {t(owner ? 'settings:accounts.mirror.notice' : 'settings:accounts.mirror.noticeViewer')}
            </p>
          ) : null}
          {dedupe.length === 0 ? null : (
            <div className="notice notice--warn">
              <p className="notice__lead">{t('settings:accounts.dedupe.title')}</p>
              <p className="notice__hint">{t('settings:accounts.dedupe.hint')}</p>
              <ul className="dedupe">
                {dedupe.map((pair) => (
                  <li className="dedupe__pair" key={`${pair.ghostfolioId}:${pair.actualId}`}>
                    <p className="dedupe__text">
                      {t('settings:accounts.dedupe.pair', {
                        ghostfolio: nameOf(pair.ghostfolioId),
                        actual: nameOf(pair.actualId),
                      })}
                    </p>
                    {/*
                      The evidence, in words. A suggestion a person cannot audit gets
                      either accepted blindly or silenced destructively, and silencing
                      it used to mean grouping two unrelated accounts — which drops
                      real money out of net worth. Saying why is what makes the
                      dismissal an informed answer rather than an escape.
                    */}
                    <p className="dedupe__why">
                      {t('settings:accounts.dedupe.because', {
                        signals: formatList(
                          pair.signals.map((signal) =>
                            t(`settings:accounts.dedupe.signal.${signal}`),
                          ),
                          language,
                        ),
                      })}
                    </p>
                    <div className="dedupe__actions">
                      {[pair.ghostfolioId, pair.actualId].map((truthId) => (
                        <button
                          key={truthId}
                          type="button"
                          className="button button--quiet"
                          disabled={!owner || state.busy}
                          onClick={() => {
                            state.save(
                              `group:${truthId}`,
                              'POST',
                              '/api/settings/accounts/group',
                              {
                                accountMapIds: [pair.ghostfolioId, pair.actualId],
                                sourceOfTruthId: truthId,
                              },
                            )
                          }}
                        >
                          {t('settings:accounts.dedupe.link', { name: nameOf(truthId) })}
                        </button>
                      ))}
                      <button
                        type="button"
                        className="button button--quiet"
                        disabled={!owner || state.busy}
                        title={t('settings:accounts.dedupe.notMirroredHint')}
                        onClick={() => {
                          state.save(
                            `dismiss:${pair.ghostfolioId}`,
                            'POST',
                            `/api/settings/accounts/${pair.ghostfolioId}/not-mirrored`,
                            {},
                          )
                        }}
                      >
                        {t('settings:accounts.dedupe.notMirrored')}
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          )}

          <ul className="accounts">
            {(() => {
              const seenGroups = new Set<string>()
              return accounts.flatMap((account) => {
                if (account.dedupeGroup === null) {
                  return [
                    <SingleRow
                      key={account.id}
                      account={account}
                      busy={state.busy}
                      owner={owner}
                      onPatch={patch}
                      extra={
                        <>
                          {mirrorsLabel(account)}
                          {mirrorControl(account)}
                        </>
                      }
                    />,
                  ]
                }
                // One block per group: the first member seen renders the whole pair,
                // every later member with the same group is already on screen.
                if (seenGroups.has(account.dedupeGroup)) return []
                seenGroups.add(account.dedupeGroup)
                return [
                  <LinkedRow
                    key={account.dedupeGroup}
                    members={accounts.filter(
                      (candidate) => candidate.dedupeGroup === account.dedupeGroup,
                    )}
                    busy={state.busy}
                    owner={owner}
                    onPatch={patch}
                    extraFor={(member) => (
                      <>
                        {mirrorsLabel(member)}
                        {mirrorControl(member)}
                      </>
                    )}
                    onUnlink={(id) => {
                      state.save(
                        `ungroup:${id}`,
                        'POST',
                        `/api/settings/accounts/${id}/ungroup`,
                        undefined,
                      )
                    }}
                  />,
                ]
              })
            })()}
          </ul>
        </>
      )}
    </Panel>
  )
}

interface FieldsProps {
  id: string
  /** The row's own `<h3 className="account__name">` id — every label here is repeated
   *  once per account, so the accessible name also needs the name it belongs to (#779). */
  nameId: string
  kind: AccountSetting['kind']
  includeInNetWorth: boolean
  locked: boolean
  onPatch: (id: string, body: Record<string, unknown>) => void
}

/** The two judgements every account (or linked pair) carries, shared by both row shapes. */
function AccountFields({
  id,
  nameId,
  kind,
  includeInNetWorth,
  locked,
  onPatch,
}: FieldsProps): ReactNode {
  const { t } = useT()
  const kindLabelId = `account-kind-label-${id}`
  const networthLabelId = `account-networth-label-${id}`
  return (
    <div className="account__controls">
      <div className="field field--inline">
        <label id={kindLabelId} className="field__label" htmlFor={`account-kind-${id}`}>
          {t('settings:accounts.kind')}
        </label>
        <select
          id={`account-kind-${id}`}
          className="field__input"
          aria-labelledby={`${nameId} ${kindLabelId}`}
          value={kind}
          disabled={locked}
          onChange={(event) => onPatch(id, { kind: event.target.value })}
        >
          {ACCOUNT_KINDS.map((option) => (
            <option key={option} value={option}>
              {t(`accountKind.${option}`)}
            </option>
          ))}
        </select>
      </div>

      <label className="account__toggle" htmlFor={`account-networth-${id}`}>
        <input
          id={`account-networth-${id}`}
          type="checkbox"
          aria-labelledby={`${nameId} ${networthLabelId}`}
          checked={includeInNetWorth}
          disabled={locked}
          onChange={(event) => onPatch(id, { includeInNetWorth: event.target.checked })}
        />
        <span id={networthLabelId}>{t('settings:accounts.includeInNetWorth')}</span>
      </label>
    </div>
  )
}

interface SingleRowProps {
  account: AccountSetting
  busy: boolean
  owner: boolean
  onPatch: (id: string, body: Record<string, unknown>) => void
  /** The Wealthfolio link's label or control for this row (#657), if any. */
  extra?: ReactNode
}

/** An account with no equivalent on the other side. */
function SingleRow({ account, busy, owner, onPatch, extra }: SingleRowProps): ReactNode {
  const { t } = useT()
  const { id, includeInNetWorth, kind, name, netWorthExclusionReason, source } = account
  const locked = !owner || busy

  return (
    <li className="account">
      {/*
        A heading rather than a span: the controls below repeat their labels on every
        row, and its `id` is what lets `AccountFields` tie each one's accessible name
        back to this account, not just visually group them (#779).
      */}
      <div className="account__head">
        <h3 id={`account-name-${id}`} className="account__name">
          {name}
        </h3>
        <span className="account__source muted">{t(`source.${source}`)}</span>
      </div>

      {netWorthExclusionReason === null ? null : (
        <p className="notice notice--warn">
          {t(`settings:accounts.excluded.${netWorthExclusionReason}`)}
        </p>
      )}

      <AccountFields
        id={id}
        nameId={`account-name-${id}`}
        kind={kind}
        includeInNetWorth={includeInNetWorth}
        locked={locked}
        onPatch={onPatch}
      />

      {extra}
    </li>
  )
}

interface MirrorChecklistProps {
  actualId: string
  /** The Wealthfolio accounts this row may link: unlinked ones and its own. */
  offered: WealthfolioAccount[]
  isLinked: (pair: WealthfolioAccount) => boolean
  locked: boolean
  onToggle: (pair: WealthfolioAccount, linked: boolean) => void
}

/**
 * Which Wealthfolio accounts this Actual account mirrors (#657).
 *
 * One checkbox per Wealthfolio account, not per part: a link always moves both the
 * holdings and the cash together (O3), so there is no way to tick half of one. Several
 * may be ticked, because one Actual account can track more than one (O5). An account
 * already linked to another Actual row is not offered here; it is unlinked there.
 */
function MirrorChecklist({ actualId, offered, isLinked, locked, onToggle }: MirrorChecklistProps): ReactNode {
  const { t } = useT()
  const hintId = `account-mirror-hint-${actualId}`
  return (
    <fieldset className="account__mirror" aria-describedby={hintId}>
      <legend className="field__label">{t('settings:accounts.mirror.legend')}</legend>
      <p id={hintId} className="account__linked muted">
        {t('settings:accounts.mirror.hint')}
      </p>
      {offered.map((pair) => {
        const inputId = `account-mirror-${actualId}-${pair.holdingsId}`
        return (
          <label key={pair.holdingsId} className="account__toggle" htmlFor={inputId}>
            <input
              id={inputId}
              type="checkbox"
              checked={isLinked(pair)}
              disabled={locked}
              onChange={(event) => onToggle(pair, event.target.checked)}
            />
            <span>{`${pair.name} (${t('source.wealthfolio')})`}</span>
          </label>
        )
      })}
    </fieldset>
  )
}

interface LinkedRowProps {
  /** Every account in the group, source of truth included. Never empty. */
  members: AccountSetting[]
  busy: boolean
  owner: boolean
  onPatch: (id: string, body: Record<string, unknown>) => void
  onUnlink: (id: string) => void
  /** The Wealthfolio link's label or control for one member (#657), if any. */
  extraFor?: (member: AccountSetting) => ReactNode
}

/**
 * One block for a whole linked pair — the fix for #245.
 *
 * The source of truth's own fields are what net worth actually reads, so that is
 * what the Kind selector and the toggle act on; the other member(s) are shown as
 * plain text underneath, not as a second set of controls, because there is only one
 * pot of money here and one on/off state for it.
 */
function LinkedRow({ members, busy, owner, onPatch, onUnlink, extraFor }: LinkedRowProps): ReactNode {
  const { t } = useT()
  const truth = members.find((member) => member.isSourceOfTruth) ?? members[0]
  if (truth === undefined) return null
  const others = members.filter((member) => member.id !== truth.id)
  const { id, includeInNetWorth, kind, name, netWorthExclusionReason, source } = truth
  const locked = !owner || busy

  return (
    <li className="account">
      <div className="account__head">
        <h3 id={`account-name-${id}`} className="account__name">
          {name}
        </h3>
        <span className="account__source muted">{t(`source.${source}`)}</span>
        <span className="badge badge--truth">{t('settings:accounts.linked.badge')}</span>
      </div>

      {others.map((other) => (
        <p className="account__linked muted" key={other.id}>
          {t('settings:accounts.linked.with', {
            name: other.name,
            source: t(`source.${other.source}`),
          })}
        </p>
      ))}

      {netWorthExclusionReason === null ? null : (
        <p className="notice notice--warn">
          {t(`settings:accounts.excluded.${netWorthExclusionReason}`)}
        </p>
      )}

      <AccountFields
        id={id}
        nameId={`account-name-${id}`}
        kind={kind}
        includeInNetWorth={includeInNetWorth}
        locked={locked}
        onPatch={onPatch}
      />

      {members.map((member) => (
        <Fragment key={member.id}>{extraFor?.(member)}</Fragment>
      ))}

      <div className="account__group">
        <button
          type="button"
          className="button button--quiet"
          disabled={locked}
          onClick={() => onUnlink(id)}
        >
          {t('settings:accounts.linked.unlink')}
        </button>
      </div>
    </li>
  )
}
