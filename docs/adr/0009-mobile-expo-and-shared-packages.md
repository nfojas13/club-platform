# 0009 - React Native with Expo, sharing logic but not UI components

- Status: Accepted (approved by the human on 2026-12-20)
- Date: 2026-12-20

## Context
Manager Mobile must match the web app's features and share types, validation, permissions and strings.

## Decision
React Native with Expo development builds. Web and mobile share `contracts`, `ui-shared` and a new
`api-client` package. Screens are built separately for each platform. Neither app may import `domain`.

## Alternatives
- **Flutter**: good performance, but nothing could be shared without rewriting it in Dart.
- **PWA only**: cheapest, but push, biometrics and Bluetooth printing are weaker, and the spec wants store apps.
- **React Native Web for both**: one set of screens, but a poor fit for the desktop POS and map.

## Consequences
- Screens are written twice; rules and text once.
- Bluetooth printing and certificate pinning need native modules.
