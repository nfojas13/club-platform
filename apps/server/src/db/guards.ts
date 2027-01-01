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
  { migration: { version: 13, name: 'members_and_sessions' }, tables: ['session_events'] },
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

/** The migrations that added security objects later; an entry that names one is checked with it. */
export const PLACES_MIGRATION = { version: 12, name: 'places_and_pcs' } as const;
export const PLAY_MIGRATION = { version: 13, name: 'members_and_sessions' } as const;
export const LIVE_MAP_MIGRATION = { version: 15, name: 'live_map_signals' } as const;

export interface SecurityTrigger {
  /** Checked once this migration is among the files; without it, with SECURITY_MIGRATION. */
  readonly migration?: { readonly version: number; readonly name: string };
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
    name: 'outbox_deliveries_guard',
    function: 'club_outbox_delivery_guard',
    fingerprint: '4761bf1a2ea0b474eeaad0a29273771e8322b017313544d4e1cd520ebac23cb1',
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
  {
    migration: PLACES_MIGRATION,
    table: 'host_groups',
    name: 'host_groups_immutable',
    function: 'club_immutable_columns_guard',
    fingerprint: '8e9f13dd05d3545d91133e9b45d03c469baf0beb0b7e61df7ccc3de0342f4341',
  },
  {
    migration: PLACES_MIGRATION,
    table: 'stations',
    name: 'stations_immutable',
    function: 'club_immutable_columns_guard',
    fingerprint: 'ffa8fe4e8f13aca9723196fa07cea527497bbc31d65277edad152561c2b051fb',
  },
  {
    migration: PLACES_MIGRATION,
    table: 'devices',
    name: 'devices_immutable',
    function: 'club_immutable_columns_guard',
    fingerprint: '7b426dddd6e5ed1f291bd70140fb65bd9904919eb6d67c077a064c01e7045365',
  },
  {
    migration: PLACES_MIGRATION,
    table: 'hosts',
    name: 'hosts_immutable',
    function: 'club_immutable_columns_guard',
    fingerprint: 'a5ba5245eef78bcbcb3ac4f231e9e4064eb02154b388889e35334316d85d3dd4',
  },
  {
    migration: PLACES_MIGRATION,
    table: 'setup_keys',
    name: 'setup_keys_immutable',
    function: 'club_immutable_columns_guard',
    fingerprint: '90192a5a6681f65f873272bbc45c955edd10156495d9267b9efcefab38bcc815',
  },
  {
    migration: PLACES_MIGRATION,
    table: 'setup_keys',
    name: 'setup_keys_revoked_final',
    function: 'club_system_row_guard',
    fingerprint: '6e74b534aa7fe35c6c004827c34ce4c9b6f5efdf90f9372c69b231181834cdb6',
  },
  {
    migration: PLACES_MIGRATION,
    table: 'layouts',
    name: 'layouts_immutable',
    function: 'club_immutable_columns_guard',
    fingerprint: '8e9f13dd05d3545d91133e9b45d03c469baf0beb0b7e61df7ccc3de0342f4341',
  },
  {
    migration: PLACES_MIGRATION,
    table: 'branch_pc_settings',
    name: 'branch_pc_settings_immutable',
    function: 'club_immutable_columns_guard',
    fingerprint: 'ba254ef559c3f7c42604122fd9fb45ed26d75493e6a2f751b7018a6834e3321a',
  },
  {
    migration: PLAY_MIGRATION,
    table: 'customers',
    name: 'customers_immutable',
    function: 'club_immutable_columns_guard',
    fingerprint: '7a40f944e62f3dc45a3fa46f3d43c1cd0bbaa23e3d9516c5db1a132f7ca8e306',
  },
  {
    migration: PLAY_MIGRATION,
    table: 'sessions',
    name: 'sessions_ended_final',
    function: 'club_system_row_guard',
    fingerprint: '33760f6c8bc269a16c014cbde03b04990e21592b4775d4358d5d9e95718e48f9',
  },
  {
    migration: PLAY_MIGRATION,
    table: 'sessions',
    name: 'sessions_immutable',
    function: 'club_immutable_columns_guard',
    fingerprint: '32fa8ea577b446b2a885af3dfa8ff898be00ffa88d7c1f953627f55687e3f514',
  },
  {
    migration: PLAY_MIGRATION,
    table: 'host_commands',
    name: 'host_commands_immutable',
    function: 'club_immutable_columns_guard',
    fingerprint: '4babc816f198e56506d7c94bcf541a0cceaae6778eab36470e0594ed373a63c8',
  },
  // The live map's signals (0015): a lost trigger would leave seats silently wrong.
  {
    migration: LIVE_MAP_MIGRATION,
    table: 'stations',
    name: 'stations_map_insert',
    function: 'club_map_station_signal',
    fingerprint: '9a4a4b8003c45d018fffd8a51b93b4eae3f59c28882b0d6e201bb3a930c3a61a',
  },
  {
    migration: LIVE_MAP_MIGRATION,
    table: 'stations',
    name: 'stations_map_update',
    function: 'club_map_station_signal',
    fingerprint: '7db5740ff07bb963dee02305e9f7c39b842d9e7aa26f1bc24261dbbdc9f71a05',
  },
  {
    migration: LIVE_MAP_MIGRATION,
    table: 'sessions',
    name: 'sessions_map_insert',
    function: 'club_map_session_signal',
    fingerprint: '9a4a4b8003c45d018fffd8a51b93b4eae3f59c28882b0d6e201bb3a930c3a61a',
  },
  {
    migration: LIVE_MAP_MIGRATION,
    table: 'sessions',
    name: 'sessions_map_update',
    function: 'club_map_session_signal',
    fingerprint: '207bc0544afcdcef9ddf11f0fb06071d093cf62f0498076ecb63b95ade65e354',
  },
  {
    migration: LIVE_MAP_MIGRATION,
    table: 'hosts',
    name: 'hosts_map_insert',
    function: 'club_map_host_signal',
    fingerprint: '9a4a4b8003c45d018fffd8a51b93b4eae3f59c28882b0d6e201bb3a930c3a61a',
  },
  {
    migration: LIVE_MAP_MIGRATION,
    table: 'hosts',
    name: 'hosts_map_delete',
    function: 'club_map_host_signal',
    fingerprint: '7b755305c207e7502a7837e50659e459e413580c454fcf55824eaed1043a978b',
  },
  {
    migration: LIVE_MAP_MIGRATION,
    table: 'hosts',
    name: 'hosts_map_update',
    function: 'club_map_host_signal',
    fingerprint: '2f282b29d8d6b95b9e6306626a06b1d4dae25da510574a1c60eee847d07adc09',
  },
  {
    migration: LIVE_MAP_MIGRATION,
    table: 'devices',
    name: 'devices_map_update',
    function: 'club_map_device_signal',
    fingerprint: '0f75f24a0df541bd316bf3995febff1ef08fef767f5d65063d5e1571241c4b64',
  },
  {
    migration: LIVE_MAP_MIGRATION,
    table: 'customers',
    name: 'customers_map_update',
    function: 'club_map_customer_signal',
    fingerprint: 'c8eb9a8be37e7efb8d86c2a7a05792af1355754498a0f582ce8e844f484d1a25',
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
  {
    name: 'club_outbox_delivery_guard',
    sha256: '48e7b8d806c9fff2f5d5a7e02b9c449f8728ef36ed77949b4c15169cc0dd1957',
    definer: false,
    language: 'plpgsql',
    appExecute: false,
  },
  {
    name: 'purge_outbox',
    sha256: 'dbc86b1e50dc00621880efaa6b8c401eb1fd25c2b476af7af137ba034432a759',
    definer: true,
    language: 'plpgsql',
    // Closed to the application role by 0009: it deletes events without deliveries after 7 days.
    appExecute: false,
  },
  {
    name: 'purge_outbox_2',
    sha256: '7283b42d9fb55e4f2bf0f8ec454cb77d92774f3be28b1e72c12f965687631622',
    definer: true,
    language: 'plpgsql',
    appExecute: true,
  },
  {
    name: 'purge_session_history',
    sha256: '73e4601faf9b103fbe32d478ecc239952686314cff9fe446ce5bcf4f5f10282d',
    definer: true,
    language: 'plpgsql',
    appExecute: true,
  },
  {
    name: 'club_map_station_signal',
    sha256: '7c53365cb2310d91be98b4572a25283412c48288323811240d809176d7908ed5',
    definer: false,
    language: 'plpgsql',
    appExecute: false,
  },
  {
    name: 'club_map_session_signal',
    sha256: 'd4e9be4fd6ab46d79ba350b991e1ca546c599ad482822d195ea17e92a0d73530',
    definer: false,
    language: 'plpgsql',
    appExecute: false,
  },
  {
    name: 'club_map_host_signal',
    sha256: '770ddb4be0d6a49c15461f5cb13575e4b489a3e3edf8acbbcc35eaa36cbee948',
    definer: false,
    language: 'plpgsql',
    appExecute: false,
  },
  {
    name: 'club_map_device_signal',
    sha256: 'c52536099edb25bf2610453f41ac7acd4e01fce172be16c9bfdff4410f026a9f',
    definer: false,
    language: 'plpgsql',
    appExecute: false,
  },
  {
    name: 'club_map_customer_signal',
    sha256: '41cd375cbd356dd122279e6f8956a09478732d1fddad66185fedf7e4de84b7cd',
    definer: false,
    language: 'plpgsql',
    appExecute: false,
  },
];

/**
 * CHECK constraints a migration may drop from a registered table because a later one replaces them
 * (the lint allows exactly these DROP CONSTRAINT actions). 0004 replaced the 0003 key rule, 0005 the 0004 one,
 * 0012 the actor types (a device was added), 0014 the end reasons of a session (password_reset was added).
 */
export const SUPERSEDED_CONSTRAINTS: readonly string[] = [
  'audit_log_changes_keys_check',
  'audit_log_changes_keys_v2_check',
  'audit_log_actor_type_check',
  'session_events_end_reason_check',
];

export interface SecurityCheck {
  /** As for a trigger. */
  readonly migration?: { readonly version: number; readonly name: string };
  readonly table: string;
  readonly name: string;
  /** The function the CHECK calls, when it calls one (the definition hash covers it anyway). */
  readonly function: string | null;
  readonly sha256: string;
}

export const SECURITY_CHECKS: readonly SecurityCheck[] = [
  {
    table: 'outbox_deliveries',
    name: 'outbox_deliveries_delivered_check',
    function: null,
    sha256: 'bd16f6dcc4f9394d3094ee8adbf9e8106c798be301dc84e5eccc43b1af800337',
  },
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
  {
    migration: PLACES_MIGRATION,
    table: 'audit_log',
    name: 'audit_log_actor_type_v2_check',
    function: null,
    sha256: '88473bfae74451fcda668829a7893418678dd2278865fb25b619b5002046ec75',
  },
  {
    migration: PLACES_MIGRATION,
    table: 'audit_log',
    name: 'audit_log_device_actor_check',
    function: null,
    sha256: 'acc3cbedc521cbd8b62608cd10cd972c9283301dfab9374bbf8909a706dbc8dd',
  },
  {
    migration: PLACES_MIGRATION,
    table: 'setup_keys',
    name: 'setup_keys_key_hash_check',
    function: null,
    sha256: '550ac4099cc3779ab4626b4734d5c42e6400f9ba10eddec2f4c3eabfb5365a96',
  },
  {
    migration: PLACES_MIGRATION,
    table: 'setup_keys',
    name: 'setup_keys_key_id_check',
    function: null,
    sha256: 'f855d731f8402c383d722850f510a00cc7bd19500818b789c18cefec19e88221',
  },
  {
    migration: PLACES_MIGRATION,
    table: 'branch_pc_settings',
    name: 'branch_pc_settings_staff_code_check',
    function: null,
    sha256: '6bc039e4851503917a8783ecf67025f6231c8203eecc0526b0d063517776c591',
  },
  {
    migration: PLAY_MIGRATION,
    table: 'customers',
    name: 'customers_password_hash_check',
    function: null,
    sha256: '6946eafebb00ca2a7c6b586e616e00dbd248b4de228b3cba5eb03ac2d8efa0bd',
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
  // Phase 2 (0012, 0013): rows that are remembered and never deleted.
  'devices',
  'setup_keys',
  'sessions',
  'customers',
  'host_commands',
  // The outbox (0002, 0006, 0008, 0009) and pg-boss (0007): only the migration that owns a table sets
  // its rights, through the club_app_* helpers (a plain GRANT or REVOKE is refused).
  'outbox_events',
  'outbox_deliveries',
  ...[
    'version',
    'queue',
    'schedule',
    'subscription',
    'job',
    'job_common',
    'job_dependency',
    'warning',
    'queue_stats',
    'instance',
    'bam',
  ].map((t) => `pgboss.${t}`),
];

/** The session purge (migration 0010), checked once it is among the files. */
export const SESSION_PURGE_MIGRATION = { version: 10, name: 'session_history_purge' } as const;

/**
 * Sessions and retired tokens are deleted only by purge_session_history (ended 90 days ago): the
 * application role must hold none of these rights, or it could delete a live session or forget a
 * retired token and so switch reuse detection off.
 */
export const SESSION_FORBIDDEN_RIGHTS: readonly string[] = [
  ...['DELETE', 'TRUNCATE', 'TRIGGER'].map((p) => `public.operator_sessions|${p}`),
  ...['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'TRIGGER'].map(
    (p) => `public.operator_session_retired_tokens|${p}`,
  ),
];

/** Rows the server keeps for good: it must not be able to delete them or touch the triggers. */
const keptForGood = (tables: readonly string[]): readonly string[] =>
  tables.flatMap((table) => ['DELETE', 'TRUNCATE', 'TRIGGER'].map((p) => `public.${table}|${p}`));
export const PLACES_FORBIDDEN_RIGHTS = keptForGood(['devices', 'setup_keys']);
export const PLAY_FORBIDDEN_RIGHTS = keptForGood(['sessions', 'customers', 'host_commands']);

/**
 * The pg-boss schema (migration 0007, ADR 0018 follow-up). Checked once that migration is among the files.
 * The application role runs pg-boss's functions, so their text is pinned like our own; the schema is
 * the one place where the application role writes rows that the migration role later runs as SQL
 * (job_table_run), so the CHECK on pgboss.queue and the missing column rights are checked too.
 */
export const PGBOSS_MIGRATION = { version: 7, name: 'pgboss_schema' } as const;

/** Functions of pgboss that the application role may execute: signature, source hash (SHA-256 of prosrc). */
export const PGBOSS_FUNCTIONS: readonly { signature: string; sha256: string }[] = [
  {
    signature: 'pgboss.job_now()',
    sha256: '0e1a7e861eb99c2818e90557be91c838a3f830e0e744eaa124404b83227ee8b1',
  },
  {
    signature: 'pgboss.create_queue(text, jsonb)',
    sha256: '4bde0a85fc0a0911b90ad78dd2504b1c1eb78069a09862c8cf2ad4bc7b0e05f3',
  },
];

/** Columns of pgboss that the application role must not be able to update (see migration 0007). */
export const PGBOSS_LOCKED_COLUMNS: readonly string[] = [
  'queue.name',
  'queue.partition',
  'queue.table_name',
  'version.version',
];

/** Hash of the definition of pgboss.queue's queue_shared_table_check. */
export const PGBOSS_QUEUE_CHECK_SHA256 =
  'cc69260425e4d79a0e4db35e53f92cbf83c663024587117b3365101ecb146e34';

/** Every function (schema.name) outside public and the system schemas the application role may execute. */
export const OTHER_SCHEMA_EXECUTABLE: readonly string[] = ['pgboss.job_now', 'pgboss.create_queue'];

/** The outbox tables (migration 0006), checked once it is among the files. */
export const OUTBOX_MIGRATION = { version: 6, name: 'outbox_delivery_state' } as const;

/**
 * Rights the application role must NOT hold, as 'schema.table|PRIVILEGE'. The start-up check refuses
 * any of them (the role may do the rest of what the migrations grant: that is the boundary).
 */
export const OUTBOX_FORBIDDEN_RIGHTS: readonly string[] = [
  ...['UPDATE', 'DELETE', 'TRUNCATE', 'TRIGGER', 'REFERENCES'].map(
    (p) => `public.outbox_events|${p}`,
  ),
  ...['DELETE', 'TRUNCATE', 'TRIGGER'].map((p) => `public.outbox_deliveries|${p}`),
];
export const PGBOSS_FORBIDDEN_RIGHTS: readonly string[] = [
  'pgboss.version|INSERT',
  'pgboss.version|DELETE',
  'pgboss.queue|TRIGGER',
  'pgboss.queue|TRUNCATE',
];
