# 09 - Sharing code between web and mobile

Status: approved by the human on 2026-12-20. Deliverable 9 of PRODUCT_SPEC section 7. ADR: [0009](../adr/0009-mobile-expo-and-shared-packages.md).

## 1. What is shared

| Package | Contents | Web | Mobile |
|---|---|---|---|
| `contracts` | Generated request, response and event types | yes | yes |
| `api-client` (proposed) | HTTP client, token refresh, idempotency key helper, WebSocket client with reconnect, TanStack Query hooks and cache keys | yes | yes |
| `ui-shared` | Strings (English, Filipino), permission map and `can()` helper, zod form schemas, money / date formatting, status-to-colour names, design tokens | yes | yes |
| `domain` | Server-only business logic | **no** | **no** |

**Not shared: UI components.** Web uses the DOM and mobile uses native views. A cross-platform layer
such as React Native Web would compromise both, especially the POS and map. Screens are written twice;
the data, rules and words behind them are written once.

Platform differences are passed in through small interfaces:

| Interface | Web | Mobile |
|---|---|---|
| `TokenStore` | Refresh token in HttpOnly cookie, access token in memory | Keychain / Keystore |
| `Connectivity` | Browser events + socket state | NetInfo + socket state |
| `KeyValueStore` | localStorage, no secrets | AsyncStorage, no secrets |

Rules: neither app calculates money, time or XP; `can()` only hides buttons while the server decides;
and money actions are disabled when offline, never queued.

**Idempotency on a lost connection.** The key is created when the form opens, not when the button is
pressed, and kept until a final answer arrives. If the phone loses signal after "Pay", a retry sends the
same key and returns the original result.

## 2. Screens that need a different design

| Screen | Phone | Tablet |
|---|---|---|
| Navigation | Bottom tabs: Map, POS, Customers, Reports, More | Side rail |
| Live map | Pinch to zoom, plus list view; actions in a bottom sheet | Map with detail panel |
| POS | Grid, with the cart as a pull-up sheet | Grid and cart side by side |
| Cashless checkout | Full-screen QR for the customer | QR in the cart panel or customer display |
| Customer | List, then full-screen detail | List and detail together |
| Shift closing | Step by step | One screen |
| Reports | Headline numbers and one chart at a time | Dashboard grid |
| Reservations | Day agenda | Calendar with stations as rows |
| Tournament bracket | One round at a time, swiping | Zoomable full bracket |
| Seeding | Move up / down buttons | Drag to reorder |
| Scanner | Full-screen camera | Camera panel beside the cart |

## 3. Proposed exceptions on phones

The spec allows simplified settings on phones if listed. Proposed: **view-only on phones, fully editable
on tablets**:

- Security profiles, deployment profiles, task scripts, variables, license pools
- Layout editor (floor plan)
- Challenge condition builder and XP curve table (phones can pause, end and approve)
- Permission set editor (phones can assign existing sets)
- Payment provider credentials
- Remote file browser (phones keep the process list and scripts)

## 4. Delivery

Mobile starts in Phase 5; Phase 1 only builds a scaffold that proves the shared packages work. From
Phase 5 on, each Manager feature has paired web and mobile tasks with the same acceptance criteria.

- Older app versions stay in use, so `/api/v1` changes only by addition. The server announces a minimum
  supported app version, and older apps show an "update required" screen.
- Receipts go through a register's Companion by default. Bluetooth printing needs a native module and
  printer testing on real devices.
