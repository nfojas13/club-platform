import { LANGUAGES, selectableBranches, type Language } from '@club/ui-shared';
import { SelectField } from '../components/ui/select-field';
import { useOperator } from '../operator/context';
import { usePreferences } from '../preferences/context';
import { THEMES } from '../preferences/theme';
import { useT } from '../i18n';

const LANGUAGE_NAMES = { en: 'shell:english', fil: 'shell:filipino' } as const satisfies Record<
  Language,
  string
>;
const THEME_NAMES = {
  system: 'shell:themeSystem',
  light: 'shell:themeLight',
  dark: 'shell:themeDark',
} as const;

export function DisplaySettings({ hideLabels = false }: { hideLabels?: boolean }) {
  const { t } = useT();
  const { language, setLanguage, theme, setTheme } = usePreferences();
  return (
    <>
      <SelectField
        label={t('shell:language')}
        hideLabel={hideLabels}
        value={language}
        onChange={(event) => setLanguage(event.target.value)}
      >
        {LANGUAGES.map((option) => (
          <option key={option} value={option}>
            {t(LANGUAGE_NAMES[option])}
          </option>
        ))}
      </SelectField>
      <SelectField
        label={t('shell:theme')}
        hideLabel={hideLabels}
        value={theme}
        onChange={(event) => setTheme(event.target.value)}
      >
        {THEMES.map((option) => (
          <option key={option} value={option}>
            {t(THEME_NAMES[option])}
          </option>
        ))}
      </SelectField>
    </>
  );
}

export function BranchSwitcher() {
  const { t } = useT();
  const state = useOperator();
  const { branch, setBranch } = usePreferences();
  if (state.status !== 'signed-in') return null;
  if (!branch) return <p className="text-sm text-muted-foreground">{t('shell:noBranch')}</p>;
  return (
    <SelectField
      label={t('shell:branchSwitcher')}
      hideLabel
      className="w-full"
      value={branch.id}
      onChange={(event) => setBranch(event.target.value)}
    >
      {selectableBranches(state.operator.branches).map((option) => (
        <option key={option.id} value={option.id}>
          {option.name}
        </option>
      ))}
    </SelectField>
  );
}
