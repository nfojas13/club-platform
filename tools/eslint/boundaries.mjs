// Enforces "Dependency rules" in docs/architecture/05-monorepo-structure.md.
// The rule for time zones in packages/domain is in explicit-time-zone.mjs.
// Package names must be `@club/<folder name>`; boundaries.test.mjs checks that.
import path from 'node:path';
import { explicitTimeZone } from './explicit-time-zone.mjs';

const ROOT = path.resolve(import.meta.dirname, '../..');
const SOURCE_FILES = '**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}';

/**
 * Workspace folder -> workspace folders it may import. A folder missing here may import none.
 * @type {Record<string, string[]>}
 */
export const ALLOWED_IMPORTS = {
  'packages/contracts': [],
  'packages/domain': [],
  'packages/ui-shared': ['packages/contracts'],
  'packages/api-client': ['packages/contracts'],
  'apps/server': ['packages/contracts', 'packages/domain'],
  'apps/manager-web': ['packages/ui-shared', 'packages/api-client'],
  'apps/manager-mobile': ['packages/ui-shared', 'packages/api-client'],
  'tools/eslint': [],
  'tools/simulator': ['packages/contracts'],
  e2e: ['packages/contracts'],
};

/**
 * Single test files that may import one more workspace folder, by relative path only. This one runs
 * the shared client against the real gateway and needs both sides in one process.
 * @type {Record<string, string>}
 */
const TEST_EXCEPTIONS = {
  'apps/server/test/integration/realtime-client.acceptance.int.test.ts': 'packages/api-client',
};

const UI_PLATFORM_PACKAGE = /^(react-dom|react-native|expo|@react-native|@expo)([-/]|$)/;
/** The database driver and Drizzle belong to the data layer, `apps/server/src/db`. Tests may use them. */
const DATA_LAYER_PACKAGE = /^(pg|pg-[a-z-]+|drizzle-orm|drizzle-kit)(\/|$)/;
const DATA_LAYER_FILE = /^apps\/server\/(src\/db\/|test\/|[^/]+\.config\.[cm]?[jt]s$)/;
const MODULE_INDEX = /^index(\.[cm]?[jt]sx?)?$/;

const DOMAIN_TEST = /(\.(test|spec)\.[cm]?[jt]sx?$)|(^packages\/domain\/(.+\/)?test\/)/;
const DOMAIN_CONFIG = /^packages\/domain\/[^/]+\.config\.[cm]?[jt]s$/;

/**
 * Lower case, because Windows opens `../Domain` and `../domain` as the same folder.
 * @param {string} file absolute path
 */
const segments = (file) => path.relative(ROOT, file).toLowerCase().split(path.sep);

/** @param {string} file absolute path */
function isExemptDomainFile(file) {
  const name = segments(file).join('/');
  return (
    name.startsWith('packages/domain/') && (DOMAIN_TEST.test(name) || DOMAIN_CONFIG.test(name))
  );
}

/** @param {string} file absolute path @returns {string | null} */
function workspaceOf(file) {
  const [top, name] = segments(file);
  if (top === 'e2e') return 'e2e';
  return name && ['apps', 'packages', 'tools'].includes(top ?? '') ? `${top}/${name}` : null;
}

/** @param {string} file absolute path @returns {string[] | null} path below src/modules */
function serverModulePath(file) {
  const [apps, server, src, modules, ...rest] = segments(file);
  return [apps, server, src, modules].join('/') === 'apps/server/src/modules' ? rest : null;
}

/** @param {string} filename @param {string} rawSpecifier @returns {string | null} problem */
function findProblem(filename, rawSpecifier) {
  const from = workspaceOf(filename);
  if (!from) return null;
  const specifier = rawSpecifier.toLowerCase();

  if (specifier.startsWith('@club/')) {
    const [, name, ...rest] = specifier.split('/');
    const to = Object.keys(ALLOWED_IMPORTS).find((key) => path.posix.basename(key) === name);
    if (!to || to !== from) return checkWorkspace(from, to ?? `@club/${name}`);
    const inner = rest[0] === 'src' || rest[0] === 'dist' ? rest.slice(1) : rest;
    return checkServerModule(filename, path.join(ROOT, to, 'src', ...inner));
  }
  if (/^(\.{1,2}(\/|$)|\/)/.test(specifier)) {
    const target = resolvePath(filename, from, specifier);
    const to = workspaceOf(target);
    if (isExemptDomainFile(target) && !isExemptDomainFile(filename)) {
      return 'packages/domain source may not import its test or config files, which are exempt from its rules.';
    }
    const excepted = TEST_EXCEPTIONS[segments(filename).join('/')] === to;
    return (to && !excepted && checkWorkspace(from, to)) || checkServerModule(filename, target);
  }
  if (
    from === 'apps/server' &&
    DATA_LAYER_PACKAGE.test(specifier) &&
    !DATA_LAYER_FILE.test(segments(filename).join('/'))
  ) {
    return `Import '${specifier}' only in apps/server/src/db. Other code uses the repositories of the data layer.`;
  }
  if (from === 'packages/domain') {
    const file = segments(filename).join('/');
    const allowed = DOMAIN_TEST.test(file)
      ? ['vitest', 'fast-check']
      : DOMAIN_CONFIG.test(file)
        ? ['vitest/config']
        : [];
    return allowed.includes(specifier)
      ? null
      : `packages/domain must stay pure, so it may not import '${specifier}'.`;
  }
  if (from === 'packages/ui-shared' && UI_PLATFORM_PACKAGE.test(specifier)) {
    return `packages/ui-shared runs on web and mobile, so it may not import '${specifier}'.`;
  }
  return null;
}

/**
 * A leading slash means the workspace folder, as in Vite.
 * @param {string} filename @param {string} from @param {string} specifier
 */
const resolvePath = (filename, from, specifier) =>
  specifier.startsWith('/')
    ? path.join(ROOT, from, specifier)
    : path.resolve(path.dirname(filename), specifier);

/** @param {string} filename @param {string} glob @returns {string | null} problem */
function findGlobProblem(filename, glob) {
  const from = workspaceOf(filename);
  if (!from || glob.startsWith('!')) return null;
  // A pattern such as `../../../{packages,apps}/*` names no single workspace, so it is refused.
  return workspaceOf(resolvePath(filename, from, glob))
    ? findProblem(filename, glob)
    : `The glob '${glob}' reaches outside ${from}.`;
}

/** @param {string} from @param {string} to */
function checkWorkspace(from, to) {
  if (from === to || ALLOWED_IMPORTS[from]?.includes(to)) return null;
  return `${from} may not import ${to}. See docs/architecture/05-monorepo-structure.md.`;
}

/** @param {string} filename @param {string} target */
function checkServerModule(filename, target) {
  const to = serverModulePath(target);
  if (!to?.[0] || !segments(filename).join('/').startsWith('apps/server/src/')) return null;
  const sameModule = serverModulePath(filename)?.[0] === to[0];
  const isIndex = to.length === 1 || (to.length === 2 && MODULE_INDEX.test(to[1] ?? ''));
  return sameModule || isIndex ? null : `Import server module '${to[0]}' through its index.`;
}

/** @type {import('eslint').Rule.RuleModule} */
const importBoundaries = {
  meta: { type: 'problem', schema: [], messages: { forbidden: '{{problem}}' } },
  create(context) {
    /**
     * @param {any} source ESTree or TypeScript node, or null when the statement has no source
     * @param {(filename: string, value: string) => string | null} find
     */
    const check = (source, find = findProblem) => {
      const value =
        source?.type === 'TemplateLiteral' ? source.quasis[0].value.cooked : source?.value;
      if (typeof value !== 'string') return;
      const problem = find(context.filename, value);
      if (problem) context.report({ node: source, messageId: 'forbidden', data: { problem } });
    };
    /** @param {any} node */
    const checkSource = (node) => check(node.source);
    return {
      ImportDeclaration: checkSource,
      ExportNamedDeclaration: checkSource,
      ExportAllDeclaration: checkSource,
      ImportExpression: checkSource,
      TSImportType: checkSource,
      /** @param {any} node */
      TSExternalModuleReference: (node) => check(node.expression),
      "CallExpression[callee.name='require']": (/** @type {any} */ node) =>
        check(node.arguments[0]),
      "CallExpression[callee.object.type='MetaProperty'][callee.property.name='glob']": (
        /** @type {any} */ node,
      ) => {
        const [patterns] = node.arguments;
        const list = patterns?.type === 'ArrayExpression' ? patterns.elements : [patterns];
        for (const pattern of list) check(pattern, findGlobProblem);
      },
      "NewExpression[callee.name='URL'][arguments.1.object.type='MetaProperty']": (
        /** @type {any} */ node,
      ) =>
        check(node.arguments[0], (filename, url) =>
          // 'logo.svg' is relative here, unlike in an import. 'https:' and similar are not files.
          /^[a-z][a-z\d+.-]*:/i.test(url)
            ? null
            : findProblem(filename, /^[./]/.test(url) ? url : `./${url}`),
        ),
    };
  },
};

const CLOCK = 'packages/domain may not read the clock; take the time as a parameter.';
const LOCAL =
  'packages/domain may not use the local time zone or locale; use UTC or Intl.DateTimeFormat with a timeZone.';
const LOCAL_METHODS =
  '/^([gs]et(Hours|Minutes|Seconds|Milliseconds|Day|Date|Month|Year|FullYear)|getTimezoneOffset|to(Locale)?(Date|Time)String|toLocaleString)$/';
const FORMAT_CLOCK =
  'Intl.DateTimeFormat formats the current time when no date is given. Pass one, or rename the method if this is your own type.';
const NO_OFFSET =
  'Write YYYY-MM-DD, or a date and time with Z or an offset. Anything else is read in the local time zone.';
const DATE_PARSER =
  ":matches(NewExpression[callee.name='Date'], CallExpression[callee.object.name='Date'][callee.property.name='parse'])";
const FORMAT = 'CallExpression[callee.property.name=/^(format|formatToParts)$/]';
const RANDOM = 'packages/domain may not use randomness; take the value as a parameter.';
const IMPURE_GLOBALS =
  'globalThis global window self process console fetch XMLHttpRequest WebSocket performance crypto setTimeout setInterval setImmediate';
const DOM_GLOBALS =
  'window document navigator location localStorage sessionStorage HTMLElement alert';

/** @param {string} names @param {string} message */
const restrictGlobals = (names, message) => [
  'error',
  ...names.split(' ').map((name) => ({ name, message })),
];

/** @type {any[]} */
export const boundaryConfigs = [
  {
    files: [SOURCE_FILES],
    plugins: {
      club: {
        rules: { 'import-boundaries': importBoundaries, 'explicit-time-zone': explicitTimeZone },
      },
    },
    rules: { 'club/import-boundaries': 'error' },
  },
  {
    files: [`packages/domain/${SOURCE_FILES}`],
    ignores: ['**/*.{test,spec}.*', 'packages/domain/**/test/**', 'packages/domain/*.config.*'],
    rules: {
      'club/explicit-time-zone': 'error',
      'no-restricted-globals': restrictGlobals(
        IMPURE_GLOBALS,
        'packages/domain may not do I/O or use the clock, timers or randomness.',
      ),
      'no-restricted-properties': [
        'error',
        { object: 'Date', property: 'now', message: CLOCK },
        { object: 'Temporal', property: 'Now', message: CLOCK },
        { object: 'Math', property: 'random', message: RANDOM },
      ],
      'no-restricted-syntax': [
        'error',
        { selector: "NewExpression[callee.name='Date'][arguments.length=0]", message: CLOCK },
        { selector: "CallExpression[callee.name='Date']", message: CLOCK },
        { selector: `${FORMAT}[arguments.length=0]`, message: FORMAT_CLOCK },
        {
          selector: `${FORMAT}[arguments.0.type='Identifier'][arguments.0.name='undefined']`,
          message: FORMAT_CLOCK,
        },
        { selector: "NewExpression[callee.name='Date'][arguments.length>1]", message: LOCAL },
        // Only literals can be checked here; strings in variables are left to code review.
        {
          selector: `${DATE_PARSER} > Literal[value=/^(?![0-9]{4}-[0-9]{2}-[0-9]{2}($|T.*(Z|[+-][0-9]{2}:[0-9]{2})$))/]`,
          message: NO_OFFSET,
        },
        { selector: "NewExpression[callee.name='Date'] > SpreadElement", message: LOCAL },
        { selector: `MemberExpression[property.name=${LOCAL_METHODS}]`, message: LOCAL },
        { selector: `MemberExpression[property.value=${LOCAL_METHODS}]`, message: LOCAL },
      ],
    },
  },
  {
    files: [`packages/ui-shared/${SOURCE_FILES}`],
    rules: {
      'no-restricted-globals': restrictGlobals(
        DOM_GLOBALS,
        'packages/ui-shared also runs on mobile, where there is no DOM.',
      ),
    },
  },
];
