/* eslint-disable @typescript-eslint/no-require-imports -- Expo loads config plugins as CommonJS */
/* global require, module, process */
const { withGradleProperties, withProjectBuildGradle } = require('expo/config-plugins');

// Windows stops native builds at about 250 characters, and pnpm's folders are long. CMake normally
// builds inside each library in node_modules; on Windows build in `.c/` at the repository root.
const MARKER = '// short-native-build-path';
const BLOCK = `${MARKER}
subprojects { sub ->
  ["com.android.application", "com.android.library"].each { id ->
    sub.pluginManager.withPlugin(id) {
      sub.extensions.getByName("androidComponents").finalizeDsl { android ->
        android.externalNativeBuild.cmake.buildStagingDirectory = new File(
          rootDir, "../../../.c/" + Integer.toHexString(sub.name.hashCode())).canonicalFile
      }
    }
  }
}
`;

// Expo raises CMake's limit on object file paths to 1024, which only works with long path support.
// With a limit below 260 CMake shortens the names. Its own default, 250, is just too low for the
// generated code of react-native-gesture-handler. See README.md about the remaining limit.
const PATH_MAX = 'expo.android.cmakeObjectPathMax';

/** @param {import('expo/config').ExpoConfig} config */
module.exports = (config) => {
  if (process.platform !== 'win32') return config;
  const staged = withProjectBuildGradle(config, (gradle) => {
    // Before the root plugins, which may evaluate subprojects as soon as they are applied.
    const { contents } = gradle.modResults;
    // A prebuild without --clean runs this again on its own output.
    if (contents.includes(MARKER)) return gradle;
    const line = /^apply plugin:/m;
    if (!line.test(contents)) {
      throw new Error('short-native-build-path: no "apply plugin:" line in android/build.gradle');
    }
    gradle.modResults.contents = contents.replace(line, `${BLOCK}\napply plugin:`);
    return gradle;
  });
  return withGradleProperties(staged, (properties) => {
    properties.modResults = properties.modResults.filter(
      (item) => !(item.type === 'property' && item.key === PATH_MAX),
    );
    properties.modResults.push({ type: 'property', key: PATH_MAX, value: '255' });
    return properties;
  });
};
