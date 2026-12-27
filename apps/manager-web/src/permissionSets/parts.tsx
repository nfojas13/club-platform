import type { ReactNode } from 'react';
import { Checkbox } from '../components/ui/form';
import { usePermissionText, type PermissionDefinition } from './data';

function byArea(definitions: readonly PermissionDefinition[]) {
  const areas = new Map<string, string[]>();
  for (const { area, key } of definitions) areas.set(area, [...(areas.get(area) ?? []), key]);
  return [...areas];
}

export const LOCK_TEXT = {
  not_held: 'permissionSets:notHeld',
  owner_only: 'permissionSets:ownerOnlyKey',
  single_branch_use: 'permissionSets:singleBranch',
} as const;

const GRID = 'grid gap-3 sm:grid-cols-2';

/** The permissions of a set that cannot be changed here. */
export function PermissionSummary({
  definitions,
  keys,
}: {
  definitions: readonly PermissionDefinition[];
  keys: readonly string[];
}) {
  const text = usePermissionText();
  const held = definitions.filter((definition) => keys.includes(definition.key));
  return (
    <div className={GRID}>
      {byArea(held).map(([area, areaKeys]) => (
        <section key={area} className="rounded-md border border-border p-3">
          <h3 className="font-semibold">{text.area(area)}</h3>
          <ul className="list-disc pl-5 text-sm">
            {areaKeys.map((key) => (
              <li key={key}>{text.permission(key)}</li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

export function PermissionChecklist({
  definitions,
  keys,
  onToggle,
  lock,
  busy,
}: {
  definitions: readonly PermissionDefinition[];
  keys: readonly string[];
  onToggle: (key: string, wanted: boolean) => void;
  /** Why this one cannot be ticked. */
  lock: (key: string) => string | undefined;
  busy: boolean;
}) {
  const text = usePermissionText();
  return (
    <div className={GRID}>
      {byArea(definitions).map(([area, areaKeys]) => (
        <fieldset key={area} className="min-w-0 rounded-md border border-border p-3">
          <legend className="px-1 font-semibold">{text.area(area)}</legend>
          {areaKeys.map((key) => {
            const checked = keys.includes(key);
            const reason = checked ? undefined : lock(key);
            return (
              <Checkbox
                key={key}
                label={text.permission(key)}
                checked={checked}
                locked={busy || reason !== undefined}
                hint={reason}
                onChange={(wanted) => onToggle(key, wanted)}
              />
            );
          })}
        </fieldset>
      ))}
    </div>
  );
}

export function KeyList({ title, keys }: { title: string; keys: readonly string[] }): ReactNode {
  const text = usePermissionText();
  if (keys.length === 0) return null;
  return (
    <div className="text-sm">
      <p className="font-semibold">{title}</p>
      <ul className="list-disc pl-5">
        {keys.map((key) => {
          const [area = ''] = key.split('.');
          return (
            <li key={key}>
              {text.area(area)}: {text.permission(key)}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
