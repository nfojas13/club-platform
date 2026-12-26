// P1-29 "uses the shared strings" and CLAUDE.md "every user-facing string goes through i18n".
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { ConfigContext } from 'expo/config';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import appConfig from '../app.config';

const root = path.join(import.meta.dirname, '..');
const sources = (folder: string) =>
  readdirSync(path.join(root, folder), { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
    .map((file) => path.posix.join(folder, file.replaceAll('\\', '/')));

const SHOWN = new Set([
  'title',
  'label',
  'placeholder',
  'message',
  'alt',
  'headerTitle',
  'tabBarLabel',
  'accessibilityLabel',
  'accessibilityHint',
]);

/** Words written straight into a place the user reads. */
function hardCoded(file: string, code: string): string[] {
  const found: string[] = [];
  const literals = (node: ts.Node): string[] => {
    if (ts.isStringLiteralLike(node)) return [node.text];
    if (ts.isTemplateExpression(node)) {
      return [node.head.text, ...node.templateSpans.map((span) => span.literal.text)];
    }
    if (ts.isConditionalExpression(node)) {
      return [...literals(node.whenTrue), ...literals(node.whenFalse)];
    }
    if (ts.isBinaryExpression(node)) return [...literals(node.left), ...literals(node.right)];
    if (ts.isJsxExpression(node) && node.expression) return literals(node.expression);
    return [];
  };
  const report = (texts: string[]) =>
    found.push(...texts.filter((text) => /\p{L}/u.test(text)).map((text) => text.trim()));
  const visit = (node: ts.Node) => {
    if (ts.isJsxText(node)) report([node.text]);
    if (ts.isJsxExpression(node) && !ts.isJsxAttribute(node.parent)) report(literals(node));
    if (ts.isJsxAttribute(node) && SHOWN.has(node.name.getText()) && node.initializer) {
      report(literals(node.initializer));
    }
    if (ts.isPropertyAssignment(node) && SHOWN.has(node.name.getText())) {
      report(literals(node.initializer));
    }
    if (ts.isCallExpression(node) && /^Alert\.(alert|prompt)$/.test(node.expression.getText())) {
      report(node.arguments.flatMap(literals));
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true));
  return found;
}

describe('no hard-coded user-facing text', () => {
  it('the check finds it', () => {
    const code = `const a = <V title="One"><T>Two</T>{'Three'}{x ? 'Four' : null}</V>;
      const o = { title: 'Five' }; Alert.alert('Six');`;
    expect(hardCoded('x.tsx', code)).toEqual(['One', 'Two', 'Three', 'Four', 'Five', 'Six']);
  });

  it.each([...sources('app'), ...sources('src')])('%s', (file) => {
    expect(hardCoded(file, readFileSync(path.join(root, file), 'utf8'))).toEqual([]);
  });

  // Expo Router adds its own screens, with English text, for unknown links and `/_sitemap`.
  // They are reachable through the app's URL scheme, in release builds too.
  it('shows none of the English screens built into the router', () => {
    type Node = { contextKey: string; children: Node[] };
    const require = createRequire(import.meta.url);
    const { getRoutes } = require('expo-router/build/getRoutes') as {
      getRoutes: (context: unknown, options: object) => Node;
    };
    const plugin = appConfig({ config: {} } as ConfigContext).plugins?.find(
      (entry) => Array.isArray(entry) && entry[0] === 'expo-router',
    );
    const options = (Array.isArray(plugin) ? plugin[1] : undefined) as object | undefined;
    const context = Object.assign(() => ({ default: () => null }), {
      keys: () => sources('app').map((file) => file.replace(/^app/, '.')),
    });
    const keys = (node: Node): string[] => [node.contextKey, ...node.children.flatMap(keys)];
    const routes = keys(
      getRoutes(context, {
        ...options,
        internal_stripLoadRoute: true,
        importMode: 'sync',
        platform: 'android',
      }),
    );
    expect(routes.filter((key) => key.startsWith('expo-router/'))).toEqual([]);
  });
});
