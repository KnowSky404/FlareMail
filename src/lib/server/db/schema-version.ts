export const FLAREMAIL_SCHEMA_VERSION = 46;

export function isSupportedWorkspaceSchemaVersion(version: number | null | undefined): version is number {
  return version === 44 || version === 45 || version === FLAREMAIL_SCHEMA_VERSION;
}

/** Migrations 0043 through 0046 add optional integrations. The core runtime can be deployed before migrating. */
export function isWorkspaceRuntimeSchemaVersion(version: number | null | undefined): version is number {
  return version === 42 || version === 43 || isSupportedWorkspaceSchemaVersion(version);
}
