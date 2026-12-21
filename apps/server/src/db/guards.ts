/**
 * The [F] tables that migrations make append-only (`club_append_only`, migration 0002), by the
 * migration that created them. The start-up check refuses to serve when one of them has lost a
 * trigger or the application role has gained a right. A migration that adds an [F] table adds a
 * line here in the same change; `test/integration` checks every line against a real database.
 */
export interface AppendOnlyRegistration {
  /** The check applies once this migration (number and name) is among the migration files. */
  readonly migration: { readonly version: number; readonly name: string };
  readonly tables: readonly string[];
}

export const APPEND_ONLY_REGISTRY: readonly AppendOnlyRegistration[] = [
  { migration: { version: 2, name: 'foundation' }, tables: ['audit_log'] },
];

/** Trigger function behind `club_append_only`; the check looks for it by this name. */
export const APPEND_ONLY_GUARD_FUNCTION = 'public.club_append_only_guard';

/**
 * SHA-256 (hex) of the source text (`pg_proc.prosrc`) of `club_append_only_guard()` as migration 0002
 * creates it. The start-up check compares it, so a `CREATE OR REPLACE FUNCTION` with a body that
 * no longer raises is found. An integration test proves the constant equals what 0002 creates; it
 * changes only with a new guard function, never by editing 0002.
 */
export const APPEND_ONLY_GUARD_SOURCE_SHA256 =
  '9a40f674f7530c9c5afeff03b6ea940b918a9900f7459beda36dde9d6b958d51';

/**
 * The security triggers, functions and CHECKs of migrations 0002-0005, checked at start-up once migration
 * `SECURITY_MIGRATION` is among the files.
 *  - A trigger must exist on its table, call its function, be ENABLE ALWAYS and have the recorded
 *    fingerprint (SHA-256 of tgtype, the WHEN expression, the UPDATE OF columns and the arguments).
 *  - A function must have the recorded source text (SHA-256 of `pg_proc.prosrc`), language, SECURITY
 *    DEFINER setting and `search_path=pg_catalog`; the application role may execute it or not as recorded.
 *  - A CHECK must exist, be validated and have the recorded definition hash (public. removed).
 * An integration test proves the constants equal what the migrations create. Replacing a function is a
 * new function and a new trigger in a new migration, with a new line here (the lint refuses CREATE OR
 * REPLACE of these).
 */
export const SECURITY_MIGRATION = { version: 5, name: 'foundation_hardening_3' } as const;

export interface SecurityTrigger {
  readonly table: string;
  readonly name: string;
  readonly function: string;
  readonly fingerprint: string;
}

export const SECURITY_TRIGGERS: readonly SecurityTrigger[] = [
  {
    table: 'operators',
    name: 'operators_immutable',
    function: 'club_immutable_columns_guard',
    fingerprint: 'a78abb426e59b1b48abef3a6ef7c5fc48762915a7b3c88a89a21f30c8e36d542',
  },
  {
    table: 'operators',
    name: 'operators_auth_guard',
    function: 'club_operator_guard',
    fingerprint: '4761bf1a2ea0b474eeaad0a29273771e8322b017313544d4e1cd520ebac23cb1',
  },
  {
    table: 'operators',
    name: 'operators_revoke_sessions',
    function: 'club_operator_revoke_sessions',
    fingerprint: '30728385b698e56c1fa7642fe79db78dec5e845d8d763a1a37117b6971c90765',
  },
  {
    table: 'operator_sessions',
    name: 'operator_sessions_immutable',
    function: 'club_immutable_columns_guard',
    fingerprint: 'a6643e0a2dccce7aa020bf8259b82347f229873b7ae349e32bc2b8e9242f79e4',
  },
  {
    table: 'operator_sessions',
    name: 'operator_sessions_guard',
    function: 'club_session_guard',
    fingerprint: '4761bf1a2ea0b474eeaad0a29273771e8322b017313544d4e1cd520ebac23cb1',
  },
  {
    table: 'operator_sessions',
    name: 'operator_sessions_retire_token',
    function: 'club_session_retire_token',
    fingerprint: 'c687592a423f595968379a181598cfca4e8b118a4e6f533fa6cd7aaf90449499',
  },
  {
    table: 'operator_sessions',
    name: 'operator_sessions_operator_guard',
    function: 'club_session_operator_guard',
    fingerprint: '7fd4c583b1cb5adf9549d68d0f8f12f58431cee4184c2c610d4419b7bef756d8',
  },
  {
    table: 'operator_sessions',
    name: 'operator_sessions_operator_lock_guard',
    function: 'club_session_operator_lock_guard',
    fingerprint: '7fd4c583b1cb5adf9549d68d0f8f12f58431cee4184c2c610d4419b7bef756d8',
  },
  {
    table: 'operator_sessions',
    name: 'operator_sessions_token_guard',
    function: 'club_session_token_guard',
    fingerprint: '9095e073a00e229116c455125cfaafbf760153a5fbd384b7bd25b5a88462178a',
  },
  {
    table: 'operator_assignments',
    name: 'operator_assignments_guard',
    function: 'club_assignment_guard',
    fingerprint: '9095e073a00e229116c455125cfaafbf760153a5fbd384b7bd25b5a88462178a',
  },
  {
    table: 'permission_set_items',
    name: 'permission_set_items_guard',
    function: 'club_set_item_guard',
    fingerprint: '9095e073a00e229116c455125cfaafbf760153a5fbd384b7bd25b5a88462178a',
  },
  {
    table: 'permission_sets',
    name: 'permission_sets_immutable',
    function: 'club_immutable_columns_guard',
    fingerprint: 'e8b331dbb6934135b5a65cd854d1ec6141f91cd8384d7356d02c573be1138015',
  },
  {
    table: 'permission_sets',
    name: 'permission_sets_system_rows',
    function: 'club_system_row_guard',
    fingerprint: '2e25a4021ea6eaa3ce9f8848d6965357d71415fdccd8552a0c38a2bcfc94e045',
  },
  {
    table: 'organization',
    name: 'organization_immutable',
    function: 'club_immutable_columns_guard',
    fingerprint: '1f030ac5fd6b42c04cb781b31ddde176e7f566a85afeb0faf949e07b2c85692a',
  },
  {
    table: 'branches',
    name: 'branches_immutable',
    function: 'club_immutable_columns_guard',
    fingerprint: 'e13ba45b9e19d1fe2e87d6a525bd1f25a5174bdb4fb49d4633f5f6ce1b42473b',
  },
  {
    table: 'outbox_deliveries',
    name: 'outbox_deliveries_immutable',
    function: 'club_immutable_columns_guard',
    fingerprint: '7151a538744eeab3f7855275a305626915767877857940574e75795927cfd8eb',
  },
  {
    table: 'settings',
    name: 'settings_immutable',
    function: 'club_immutable_columns_guard',
    fingerprint: '20ac7519800040394f144192bcae8a13720b8363f97f49c5e9d4895c4c270bbb',
  },
];

export interface SecurityFunction {
  readonly name: string;
  readonly sha256: string;
  readonly definer: boolean;
  readonly language: 'plpgsql' | 'sql';
  /** The application role may execute it (the only functions it calls directly). */
  readonly appExecute: boolean;
}

export const SECURITY_FUNCTIONS: readonly SecurityFunction[] = [
  {
    name: 'club_immutable_columns_guard',
    sha256: 'f3ed9da263e08dddde34b8ac0b8e96e999731f7b329890c44e3402269ed0d44b',
    definer: false,
    language: 'plpgsql',
    appExecute: false,
  },
  {
    name: 'club_system_row_guard',
    sha256: 'd280e7e36806588aefa24810e46320fa6aa2925dac9bea81d16da3afe79f27ff',
    definer: false,
    language: 'plpgsql',
    appExecute: false,
  },
  {
    name: 'club_session_guard',
    sha256: 'baee9b59aacc28d7b85559111062f176cad72159e48146f0c01ff20a84dda5b9',
    definer: false,
    language: 'plpgsql',
    appExecute: false,
  },
  {
    name: 'club_session_retire_token',
    sha256: '372409e05ffda5853ea0dbd85ca770716c4c187eeda1cf07dad0b6c5dc2cd14e',
    definer: true,
    language: 'plpgsql',
    appExecute: false,
  },
  {
    name: 'club_operator_guard',
    sha256: '1d43486fb1f3d4516f0600cbc348577a1872eefc59dce5d14ed955e097ac8105',
    definer: false,
    language: 'plpgsql',
    appExecute: false,
  },
  {
    name: 'club_operator_revoke_sessions',
    sha256: '16251c019869658d4d582d125e911c59e7ac68ffca9ef6e9f0f20aa4dd466409',
    definer: false,
    language: 'plpgsql',
    appExecute: false,
  },
  {
    name: 'club_assignment_guard',
    sha256: '8b7a1cfe699e0a0c3593caff8748251206b1ba18c054858bcf71e218aaa32295',
    definer: false,
    language: 'plpgsql',
    appExecute: false,
  },
  {
    name: 'club_set_item_guard',
    sha256: '8a73601692db62b84e28b0f904f2d9b71fd464319fb9db23a38e00a1adcb7e98',
    definer: false,
    language: 'plpgsql',
    appExecute: false,
  },
  {
    name: 'club_audit_changes_ok',
    sha256: 'ab1b1b297bb6222a87f0ed1ff262252cce299e26cdee35b38fbe67c35c35123a',
    definer: false,
    language: 'sql',
    appExecute: true,
  },
  {
    name: 'club_audit_changes_ok_2',
    sha256: '076065e710d2f2935a13a0198c3a6155caa8780d192f90e18477b1e29157086b',
    definer: false,
    language: 'sql',
    appExecute: true,
  },
  {
    name: 'club_audit_changes_ok_3',
    sha256: '28a44b8bbc7b2ff80d6a760fee95895af9d394cf2168ca4aa634d44065122bfb',
    definer: false,
    language: 'sql',
    appExecute: true,
  },
  {
    name: 'club_session_operator_guard',
    sha256: 'dc214125f9fa9b9004c0c9c1ed321d56e4b59c40ee67e23e4f5b79fdaf2e9f34',
    definer: false,
    language: 'plpgsql',
    appExecute: false,
  },
  {
    name: 'club_session_operator_lock_guard',
    sha256: '3c3b1798e49c13444facaadd421972d113382f621ba67dfc2585f8488a4cd71e',
    definer: false,
    language: 'plpgsql',
    appExecute: false,
  },
  {
    name: 'club_session_token_guard',
    sha256: 'ef8afd5e44c87e488731c8d987fcae0d5957b48f5b199948f4dc9f6884672e2e',
    definer: false,
    language: 'plpgsql',
    appExecute: false,
  },
  {
    name: 'purge_login_attempts',
    sha256: 'b145106b06e9b82a1a6ceb4743a3de842e36ac3af40b976fb5686aeae92f985c',
    definer: true,
    language: 'plpgsql',
    appExecute: true,
  },
  {
    name: 'purge_idempotency_keys',
    sha256: 'e244441e982f03428806485d8164e4d89dbeb2a37817745cca08521f36784cab',
    definer: true,
    language: 'plpgsql',
    appExecute: true,
  },
];

/**
 * CHECK constraints a migration may drop from a registered table because a later one replaces them
 * (the lint allows exactly these DROP CONSTRAINT actions). 0004 replaced the 0003 key rule, 0005 the 0004 one.
 */
export const SUPERSEDED_CONSTRAINTS: readonly string[] = [
  'audit_log_changes_keys_check',
  'audit_log_changes_keys_v2_check',
];

export interface SecurityCheck {
  readonly table: string;
  readonly name: string;
  /** The function the CHECK calls, when it calls one (the definition hash covers it anyway). */
  readonly function: string | null;
  readonly sha256: string;
}

export const SECURITY_CHECKS: readonly SecurityCheck[] = [
  {
    table: 'audit_log',
    name: 'audit_log_changes_keys_v3_check',
    function: 'club_audit_changes_ok_3',
    sha256: 'd3db51e00120564e4c64cdec447d493ded3223d312dfc5fe8edb6ebe0774f3a4',
  },
  {
    table: 'settings',
    name: 'settings_secret_key_v2_check',
    function: null,
    sha256: '49078b68c43941264fe37369dd58a8b2644cdca03b1796ab721f54cd1ff3549f',
  },
  {
    table: 'idempotency_keys',
    name: 'idempotency_keys_body_size_check',
    function: null,
    sha256: 'c072114663513c7de475ddafb9cb610562f57d4acb15280225d22f8e803fe223',
  },
  {
    table: 'organization',
    name: 'organization_name_hygiene_check',
    function: null,
    sha256: 'a8fe515b2547d06e5ea7e5a4f7682ba100741f4c3c3564c7121d476de854f885',
  },
  {
    table: 'organization',
    name: 'organization_name_hygiene2_check',
    function: null,
    sha256: 'a7817692df91c296bb5cc61bb647f306b9f73085f801004bb6510b1cae78bc1c',
  },
  {
    table: 'branches',
    name: 'branches_name_hygiene_check',
    function: null,
    sha256: 'a8fe515b2547d06e5ea7e5a4f7682ba100741f4c3c3564c7121d476de854f885',
  },
  {
    table: 'branches',
    name: 'branches_name_hygiene2_check',
    function: null,
    sha256: 'a7817692df91c296bb5cc61bb647f306b9f73085f801004bb6510b1cae78bc1c',
  },
  {
    table: 'operators',
    name: 'operators_display_name_hygiene_check',
    function: null,
    sha256: '7ea45819175116498483ea8b3b5f35930d9b7523d30d96feab28e66f12a197ab',
  },
  {
    table: 'operators',
    name: 'operators_display_name_hygiene2_check',
    function: null,
    sha256: '0fb4691de4039de92d57a8063039e8590777149320ec5a491ddb26f1629a7fda',
  },
  {
    table: 'permission_sets',
    name: 'permission_sets_name_hygiene_check',
    function: null,
    sha256: 'a8fe515b2547d06e5ea7e5a4f7682ba100741f4c3c3564c7121d476de854f885',
  },
  {
    table: 'permission_sets',
    name: 'permission_sets_name_hygiene2_check',
    function: null,
    sha256: 'a7817692df91c296bb5cc61bb647f306b9f73085f801004bb6510b1cae78bc1c',
  },
  {
    table: 'operator_sessions',
    name: 'operator_sessions_device_label_hygiene_check',
    function: null,
    sha256: '8f07e550a0f514722d643af22af78d75104a61147ff6199ac906f46c6488d602',
  },
  {
    table: 'operator_sessions',
    name: 'operator_sessions_device_label_hygiene2_check',
    function: null,
    sha256: '18b3a8cbbf88d7f6e3c07863c41ec2ee9a459db7f398657e658a70c38b871289',
  },
];

/** Functions that may be SECURITY DEFINER (the start-up check refuses any other, the lint too). */
export const SECURITY_DEFINER_ALLOWED: readonly string[] = SECURITY_FUNCTIONS.filter(
  (f) => f.definer,
).map((f) => f.name);

/** Functions the application role may execute; it may execute no other function of the schema. */
export const APP_EXECUTABLE_FUNCTIONS: readonly string[] = SECURITY_FUNCTIONS.filter(
  (f) => f.appExecute,
).map((f) => f.name);

/**
 * Every function that guards something. The migration lint refuses CREATE OR REPLACE, DROP and
 * ALTER of these names: a change is a new function (see above). The helpers (club_app_privileges,
 * club_app_lock_function, club_app_allow_function) are not in the list.
 */
export const GUARD_FUNCTION_NAMES: readonly string[] = [
  'club_append_only_guard',
  'club_append_only',
  ...SECURITY_FUNCTIONS.map((f) => f.name),
];

/** Tables whose triggers must not be dropped or switched off by a migration (the lint's review aid). */
export const TRIGGER_PROTECTED_TABLES: readonly string[] = [
  ...new Set(SECURITY_TRIGGERS.map((t) => t.table)),
  'audit_log',
];

/** The only trigger names a migration may create on those tables (a new one is added here on purpose). */
export const ALLOWED_TRIGGER_NAMES: readonly string[] = SECURITY_TRIGGERS.map((t) => t.name);

/** Tables on which a migration may not GRANT or REVOKE (the registry tables and the sensitive ones). */
export const GRANT_PROTECTED_TABLES: readonly string[] = [
  ...APPEND_ONLY_REGISTRY.flatMap((r) => r.tables),
  'operator_session_retired_tokens',
  'operator_sessions',
];
