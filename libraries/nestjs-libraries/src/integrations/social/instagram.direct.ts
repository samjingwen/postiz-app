// AGPL-3.0-only. Local Postiz change, 2026-12-22.
import type { ProviderContext } from '../direct.access';
import { hold } from '../../database/prisma/posts/direct.approval';

// This path is only for the linked Page flow. A connection created through
// Instagram Login is a different grant and must never be tried as a fallback.
export function instagramEligibility({
  pin,
  proof,
}: Pick<ProviderContext, 'pin' | 'proof'>) {
  if (
    pin.platform !== 'instagram' ||
    proof.login !== 'business' ||
    !['page', 'user'].includes(proof.grantType) ||
    proof.compatibleGrant !== true ||
    proof.publishingAuthorized !== true
  )
    hold('verify Instagram business login and grant');
  if (
    pin.native !== proof.native ||
    proof.linkedAccount !== pin.native ||
    !/^[1-9][0-9]{1,39}$/.test(proof.selectedPage) ||
    proof.selectedPage !== proof.linkedPage ||
    pin.account !== proof.account ||
    !(
      pin.account === 'business' ||
      (pin.account === 'creator' && pin.format === 'reel')
    )
  )
    hold('verify linked Page and professional account');
  if (
    !proof.tasks?.some((task) => ['MANAGE', 'CREATE_CONTENT'].includes(task)) ||
    ![
      'pages_show_list',
      'pages_read_engagement',
      'instagram_basic',
      'instagram_content_publish',
    ].every((scope) => proof.scopes.includes(scope)) ||
    typeof proof.businessManaged !== 'boolean' ||
    (proof.businessManaged &&
      !proof.scopes.some((scope) =>
        ['ads_read', 'ads_management'].includes(scope)
      ))
  )
    hold('missing Instagram Page tasks or permissions');
  const quota = proof.quota;
  if (
    !quota ||
    !Number.isSafeInteger(quota.checkedAt) ||
    quota.checkedAt > Date.now() ||
    Date.now() - quota.checkedAt > 60000 ||
    !Number.isSafeInteger(quota.used) ||
    quota.used < 0 ||
    !Number.isSafeInteger(quota.limit) ||
    quota.used >= quota.limit
  )
    hold('Instagram quota unavailable');
  if (proof.disclosureSupported !== true)
    hold('Instagram disclosure unverified');
  return quota;
}
