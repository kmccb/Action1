/**
 * Every Action1 REST path the app uses, in one file.
 *
 * Two tiers, deliberately marked:
 *
 *   VERIFIED   corroborated against Action1's public API surface / PSAction1.
 *   UNVERIFIED best inference. Action1's docs host was unreachable when this was
 *              written, so the exact on-demand script-execution contract could
 *              not be confirmed. Correct these against
 *              https://app.action1.com/apidocs/ and record findings in
 *              docs/action1-api-notes.md. Nothing outside this file needs to
 *              change when they turn out different.
 *
 * The client also normalizes responses in `normalize.ts`, so field-name
 * surprises are absorbed there rather than leaking into the orchestrator.
 */

export const action1Paths = {
  /** VERIFIED: OAuth2 client-credentials exchange. */
  token: () => '/oauth2/token',

  /** VERIFIED: all managed endpoints in an org. */
  managedEndpoints: (orgId: string) => `/endpoints/managed/${enc(orgId)}`,

  /** VERIFIED: detail for a single managed endpoint. */
  managedEndpoint: (orgId: string, endpointId: string) =>
    `/endpoints/managed/${enc(orgId)}/${enc(endpointId)}/general`,

  /** VERIFIED: group metadata. */
  endpointGroup: (orgId: string, groupId: string) =>
    `/endpoints/groups/${enc(orgId)}/${enc(groupId)}`,

  /** VERIFIED: group membership — the allowlist source. */
  endpointGroupContents: (orgId: string, groupId: string) =>
    `/endpoints/groups/${enc(orgId)}/${enc(groupId)}/contents`,

  /** VERIFIED: data rows for a report (inventory queries). */
  reportData: (orgId: string, reportId: string) =>
    `/reportdata/${enc(orgId)}/${enc(reportId)}/data`,

  /**
   * UNVERIFIED: create a one-off automation/action that runs a script now.
   * Expected to accept the script body plus a target endpoint list, and to
   * return an execution id.
   */
  runScript: (orgId: string) => `/automations/instant/${enc(orgId)}`,

  /** UNVERIFIED: status + captured stdout for a previously created execution. */
  scriptExecution: (orgId: string, executionId: string) =>
    `/automations/instant/${enc(orgId)}/${enc(executionId)}`,

  /** UNVERIFIED: reboot an endpoint without going through a script. */
  rebootEndpoint: (orgId: string, endpointId: string) =>
    `/endpoints/managed/${enc(orgId)}/${enc(endpointId)}/reboot`,

  /** UNVERIFIED: ask the agent to re-run inventory collection now. */
  refreshInventory: (orgId: string, endpointId: string) =>
    `/endpoints/managed/${enc(orgId)}/${enc(endpointId)}/refresh`,
} as const;

function enc(segment: string): string {
  return encodeURIComponent(segment);
}

/**
 * Paths whose shape is unconfirmed. Startup logs a single warning listing these
 * so a deployment never quietly depends on a guess.
 */
export const UNVERIFIED_PATHS = [
  'runScript',
  'scriptExecution',
  'rebootEndpoint',
  'refreshInventory',
] as const;
