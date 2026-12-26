# Manager Mobile

Expo SDK 58 (React Native 0.88) app for phones and tablets. It uses **development builds**, not Expo Go
(ADR 0009). The scaffold (P1-29) has the five tabs of spec 4.2 as placeholders and shows whether the
server works (`GET /api/v1/status`). Phones get bottom tabs; windows whose shorter side is at least
600 dp get a side rail.

The `android/` and `ios/` folders are generated from `app.config.ts` by `expo prebuild` and are not
committed. Change native settings in `app.config.ts`, never in those folders.

## Commands

From the repository root, after `pnpm install`:

```bash
pnpm build        # also bundles the JavaScript for both platforms (dist/); needs no Android SDK or Mac
pnpm lint && pnpm typecheck && pnpm test
```

The scripts of this app (`start`, `android`, `ios`, `test`, `lint`, `typecheck`) need the shared packages
built first. The root commands do that; before `start`, `android` or `ios`, and after a change in
`packages/`, run this from the repository root:

```bash
pnpm exec turbo run build --filter=@club/manager-mobile^...
```

## Android development build

You need a JDK 17 and the Android SDK (platform 37.0, build tools 37.0.0, NDK 27.1.12297006, CMake
3.22.1, platform tools), with `JAVA_HOME` and `ANDROID_HOME` set.

```bash
cd apps/manager-mobile
pnpm android                  # generates android/, builds, installs on a connected device or emulator, starts Metro
```

Or only the APK:

```bash
cd apps/manager-mobile
pnpm exec expo prebuild --platform android --clean
cd android
./gradlew assembleDebug -PreactNativeArchitectures=arm64-v8a   # x86_64 for most emulators
# app/build/outputs/apk/debug/app-debug.apk
```

Install it (`adb install -r app-debug.apk`), then run `pnpm start` in `apps/manager-mobile` and open the
app. It needs Metro for the JavaScript. Build again only when native dependencies or `app.config.ts`
change.

Windows:

- If Java fails with `Unable to establish loopback connection`, set
  `JAVA_TOOL_OPTIONS=-Djdk.net.unixdomain.tmpdir=C:/Android/tmp` (a short folder that exists).
- **Keep the repository in a short folder.** Windows stops native builds at 260 characters. The longest
  generated file is the repository folder's path plus 226 characters, so that folder's path can be at most
  33 characters. `E:\club-platform-agents` (23) fits: an `arm64-v8a` debug build succeeded there on
  2026-12-27. These keep paths short: `virtualStoreDirMaxLength` in `pnpm-workspace.yaml` and, through
  `plugins/short-native-build-path.cjs`, CMake's build folder (`.c/` at the repository root) and its object
  path limit.
- In a deeper folder (a git worktree), build once with a flat `node_modules`, then restore. Run the Expo
  CLI with `node` here, because `pnpm exec` puts the normal layout back first:

  ```bash
  rm -rf .c apps/manager-mobile/android
  pnpm install --frozen-lockfile --node-linker=hoisted
  cd apps/manager-mobile
  node ../../node_modules/expo/bin/cli prebuild --platform android --no-install
  (cd android && ./gradlew assembleDebug -PreactNativeArchitectures=arm64-v8a)
  cd ../.. && pnpm install --frozen-lockfile
  ```

- After changing native dependencies or the layout of `node_modules`, delete `.c/` at the repository root:
  it holds CMake's cache with the old paths.
- A build needs several GB free.

With EAS (needs an Expo account): `eas build --profile development --platform android`. **EAS is untried**:
no build has run there. `eas.json` pins Node and pnpm, and the `eas-build-post-install` script builds the
shared packages.

## iOS development build

Not possible on Windows: the native build needs macOS with Xcode. Either:

- **On a Mac:** `APP_VARIANT=development pnpm ios` (simulator), or add `--device` for an iPhone, which also
  needs an Apple developer signing identity.
- **With EAS:** `eas build --profile development --platform ios` builds in Expo's cloud. It needs an Expo
  account and, for a real device, a paid Apple Developer account and the device registered
  (`eas device:create`). `--profile development-simulator` builds for the simulator, which needs a Mac to
  run.

Then run `pnpm start` and open the app. Nothing on iOS has been built or tested yet.

## Pointing the app at the server

`EXPO_PUBLIC_API_URL` is the full API address ending in `/api/v1`. It is written into the JavaScript
bundle, so it is public and never holds a secret. Put it in `.env.local` (see `.env.example`) and restart
Metro with `pnpm exec expo start --dev-client --clear`.

Development builds, without a value, use `http://localhost:3000/api/v1`.

**Phone or emulator on USB (simplest, no change on the server):**

```bash
adb reverse tcp:3000 tcp:3000   # the API
adb reverse tcp:8081 tcp:8081   # Metro
```

**Phone on the local network:** the development server listens on `127.0.0.1` only. Set `HOST=0.0.0.0`
in the repository's `.env`, set `EXPO_PUBLIC_API_URL=http://<computer's address>:3000/api/v1`, and allow
the port through the computer's firewall for the private network. This exposes the development server,
with its demo data and unencrypted sign-in, to everyone on that network: use a network you trust and set
`HOST` back afterwards. The local Caddy proxy (`https://localhost:8443`) does not help here: it listens
on this computer only, and a phone does not trust its certificate.

**Release builds** need an `https://` address with a certificate the device already trusts, set in the
build profile's `env` in `eas.json`. Without one the app only says that the server cannot be reached.

A later live connection (`/ws`) needs the app's `Origin` in the server setting `AUTH_ALLOWED_ORIGINS`
(ADR 0019): Android sends `http(s)://<server host[:port]>` by itself.

## Transport security

|                                        | Development build                   | Release build                                      |
| -------------------------------------- | ----------------------------------- | -------------------------------------------------- |
| Cleartext HTTP, Android                | allowed (debug manifest)            | refused (no `usesCleartextTraffic`, default false) |
| Cleartext to local addresses, iOS      | only with `APP_VARIANT=development` | refused when `APP_VARIANT` is not `development`    |
| `http://` accepted by the API client   | yes (`__DEV__`)                     | only `localhost`, which the platform then refuses  |
| Self-signed or user-added certificates | no switch exists                    | no switch exists                                   |

Redirects are not followed: the app passes `expo/fetch` to the API client, which honours
`redirect: 'error'`. React Native's own fetch ignores it, so do not set `EXPO_PUBLIC_USE_RN_FETCH` or
remove that argument.

To check the Android release manifest:

```bash
cd apps/manager-mobile/android
./gradlew :app:processReleaseMainManifest
# then search app/build/intermediates/merged_manifest/release/ for usesCleartextTraffic
```

## To check on real devices

- Phone and tablet, portrait, landscape and split screen; light and dark theme; English and Filipino.
- The server status: working, stopped database (not ready), stopped server (cannot be reached).
- Dates: the **More** tab of a development build shows one instant in several time zones and in one that
  does not exist, which must show `RangeError`. Expected for `Asia/Manila`: January 1, 2027, 12:05 AM.
- A redirecting server answer is shown as "cannot be reached".
- A release build refuses an `http://` address.
