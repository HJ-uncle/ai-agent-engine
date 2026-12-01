import type { Transaction } from '@libsql/client'
import { userTableSql } from './migrations/001_initial.js'
import { up as userNames } from './migrations/013_add_user_name.js'
import { up as accounts } from './migrations/021_accounts.js'
import { up as externalFlows } from './migrations/022_account_external_flows.js'
import { up as accessTokens } from './migrations/023_account_access_tokens.js'
import { up as identities } from './migrations/024_account_identity_profiles.js'
import { up as families } from './migrations/033_account_families.js'
import { up as activation } from './migrations/034_account_activation.js'
import { up as audit } from './migrations/035_account_admin_audit.js'
import { up as passwords } from './migrations/036_child_passwords.js'
import { up as defaultQuota } from './migrations/038_account_default_child_quota.js'

/** Lite engines acquire account tables only when the operator requests accounts; never install legacy history/model tables. */
export async function prepareLiteAccounts(tx: Transaction) {
  await tx.execute(userTableSql)
  for (const up of [userNames, accounts, externalFlows, accessTokens, identities, families, activation, audit, passwords, defaultQuota]) await up(tx)
}
