export const FLAREMAIL_SCHEMA_VERSION = 56;

export function isSupportedWorkspaceSchemaVersion(version: number | null | undefined): version is number {
  return version === 44 || version === 45 || version === 46 || version === 47 || version === 48 || version === 49 || version === 50 || version === 51 || version === 52 || version === 53 || version === 54 || version === 55 || version === FLAREMAIL_SCHEMA_VERSION;
}

/** Migrations 0043 through 0056 add optional integrations. The core runtime can be deployed before migrating. */
export function isWorkspaceRuntimeSchemaVersion(version: number | null | undefined): version is number {
  return version === 42 || version === 43 || isSupportedWorkspaceSchemaVersion(version);
}
