/** Patterns shared by the audit module (one copy, so they cannot drift apart). */
export const UUID_PATTERN = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export const ACTION_PATTERN = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/;
export const ENTITY_TYPE_PATTERN = /^[a-z][a-z0-9_]*$/;
