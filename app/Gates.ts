import type { GateUser } from '@stacksjs/auth'
import { defineGates } from '@stacksjs/auth'
import { hasAnyRole } from '@stacksjs/auth/rbac'

const ADMIN_ROLES = ['admin', 'superadmin', 'super-admin', 'owner']

async function hasAdminRole(user: GateUser | null): Promise<boolean> {
  if (!user)
    return false

  const id = Number(user.id)
  if (!Number.isInteger(id) || id <= 0)
    return false

  return await hasAnyRole(user as { id: number }, ADMIN_ROLES)
}

/**
 * Authorization Gates Configuration
 *
 * Registered at boot by `initializeAuthorization()`.
 *
 * @see https://docs.stacksjs.com/security/authorization
 */
export default defineGates({
  gates: {
    'access-admin': async (user: GateUser | null) => {
      return await hasAdminRole(user)
    },

    'edit-settings': async (user: GateUser | null) => {
      return await hasAdminRole(user)
    },

    'view-dashboard': (user: GateUser | null) => {
      return user !== null
    },

    'manage-quarantine': async (user: GateUser | null) => {
      return await hasAdminRole(user)
    },
  },

  policies: {},
  before: [],
  after: [],
})
