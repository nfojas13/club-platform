# Filipino text review

For a native speaker of Filipino. The review is required before real use ([PRE-LAUNCH.md](PRE-LAUNCH.md);
deferred from P1-35, human, 2026-12-27). Generated on 2026-12-28 from `packages/ui-shared`: it is a copy, so
corrections are made there by a developer, not in this file.

Please check that the Filipino says the same as the English, sounds natural to club staff, and above all
that nobody could read a permission as giving **less** than it does. Keep words in `{{double braces}}`
unchanged; they are filled in by the app. Sections 1 to 3 matter most.

Rows: 430. Not included: the client shell window and the Companion page.

## 1. Permissions that touch money

| Key | English | Filipino | OK, or correction |
|---|---|---|---|
| `sessions.manage` | Start, move and end play sessions, and close a customer's balance | Magsimula, maglipat at magtapos ng sesyon, at isara ang balanse ng customer | |
| `pricing.view` | See prices, time packages and customer groups | Tingnan ang mga presyo, time package at grupo ng customer | |
| `pricing.manage` | Change prices, time packages and customer groups | Baguhin ang mga presyo, time package at grupo ng customer | |
| `sales.create` | Make sales | Magbenta | |
| `sales.discount` | Give discounts | Magbigay ng diskwento | |
| `sales.on_account` | Sell on account, to be paid later | Magbenta nang pautang, babayaran sa ibang pagkakataon | |
| `invoices.void` | Cancel (void) invoices | Magpawalang-bisa (void) ng invoice | |
| `payments.view` | See payments | Tingnan ang mga bayad | |
| `payments.take` | Take payments | Tumanggap ng bayad | |
| `payments.refund` | Refund payments | Mag-refund ng bayad | |
| `payments.manual_ewallet` | Record an e-wallet payment by hand, marked "unverified" | Manu-manong itala ang bayad sa e-wallet, may markang "hindi beripikado" | |
| `payments.resolve_exceptions` | Resolve problem payments | Ayusin ang mga bayad na may problema | |
| `deposits.topup` | Add money to a customer deposit | Magdagdag ng pera sa deposito ng customer | |
| `deposits.withdraw` | Pay out money from a customer deposit | Magbalik ng pera mula sa deposito ng customer | |
| `payment_providers.manage` | Set up GCash, Maya and other payment providers | I-set up ang GCash, Maya at iba pang payment provider | |
| `reconciliation.view` | Compare payments with provider records and see settlements | Ihambing ang mga bayad sa talaan ng provider at tingnan ang mga settlement | |
| `shifts.operate` | Open and close their own shift, record cash in and out, and see the shift report | Magbukas at magsara ng sariling shift, magtala ng pasok at labas na cash, at tingnan ang ulat ng shift | |
| `shifts.view_expected_cash` | See how much cash a shift should have on its report | Tingnan sa ulat kung magkano dapat ang cash ng shift | |
| `shifts.manage` | Force-close other people's shifts | Puwersahang isara ang shift ng ibang tao | |
| `marketing.manage` | Manage discounts, promotions, promo codes, referrals and loyalty rules | Pamahalaan ang mga diskwento, promo, promo code, referral at tuntunin ng loyalty | |
| `loyalty.adjust` | Change a customer's loyalty points by hand | Manu-manong baguhin ang loyalty points ng customer | |
| `rewards.approve` | Approve rewards | Aprubahan ang mga gantimpala | |
| `reports.financial` | See money reports | Tingnan ang mga ulat tungkol sa pera | |

## 2. Permissions that touch personal data

| Key | English | Filipino | OK, or correction |
|---|---|---|---|
| `audit.view` | See the record of who changed what | Tingnan ang talaan kung sino ang nagbago ng ano | |
| `operators.view` | See operators and permission sets | Tingnan ang mga operator at set ng pahintulot | |
| `operators.manage` | Add, change, disable and enable operators, reset passwords, give access, and see and end their sessions | Magdagdag, magbago, mag-disable at mag-enable ng operator, mag-reset ng password, magbigay ng access, at tingnan at tapusin ang mga sesyon nila | |
| `customers.view` | See customers, their balance, deposits, invoices and time | Tingnan ang mga customer, ang balanse, deposito, invoice at oras nila | |
| `customers.manage` | Add and change customers, ban and unban them, and reset their passwords | Magdagdag at magbago ng customer, mag-ban at mag-unban, at mag-reset ng password nila | |
| `customers.merge` | Merge duplicate customer accounts | Pagsamahin ang mga dobleng account ng customer | |
| `customers.privacy` | Export and erase customers' personal data | I-export at burahin ang personal na datos ng mga customer | |
| `reports.export` | Download reports and schedule them | Mag-download ng mga ulat at iiskedyul ang mga ito | |
| `backups.manage` | Make and restore backups | Gumawa at mag-restore ng backup | |

## 3. Permissions for remote access to and control of PCs

| Key | English | Filipino | OK, or correction |
|---|---|---|---|
| `hosts.control` | Lock, restart, shut down and wake PCs, and send messages to them | Mag-lock, mag-restart, mag-shut down at magbukas ng PC, at magpadala ng mensahe rito | |
| `hosts.screenshot` | Take a picture of a PC's screen | Kumuha ng larawan ng screen ng PC | |
| `hosts.remote_access` | Access PCs remotely: run scripts and manage files and processes | Mag-access ng PC mula sa malayo: magpatakbo ng script at pamahalaan ang mga file at process | |
| `devices.manage` | Approve and revoke devices | Aprubahan at bawiin ang mga device | |
| `apps.manage` | Manage games and apps, tasks, variables, deployment, security (lockdown) profiles and skins | Pamahalaan ang mga laro at app, task, variable, deployment, security (lockdown) profile at skin | |
| `plugins.manage` | Add and remove plugins | Magdagdag at mag-alis ng plugin | |

## 4. Permissions for access and sign-in

| Key | English | Filipino | OK, or correction |
|---|---|---|---|
| `mobile.use` | Sign in to the Manager mobile app | Mag-sign in sa Manager mobile app | |
| `operators.idle_signout_exempt` | Stay signed in on the Manager web app when nobody uses it (only an Owner can give this) | Manatiling naka-sign in sa Manager web app kahit walang gumagamit (Owner lang ang makapagbibigay nito) | |
| `permission_sets.manage` | Add, change and delete permission sets | Magdagdag, magbago at magbura ng set ng pahintulot | |

## 5. All other permissions

| Key | English | Filipino | OK, or correction |
|---|---|---|---|
| `organization.view` | See the organization details | Tingnan ang detalye ng organisasyon | |
| `organization.manage` | Change the organization details | Baguhin ang detalye ng organisasyon | |
| `branches.view` | See branches | Tingnan ang mga branch | |
| `branches.manage` | Add, change and archive branches | Magdagdag, magbago at mag-archive ng branch | |
| `settings.manage` | Change system settings | Baguhin ang mga setting ng system | |
| `hosts.view` | See the live map, PCs and remaining time | Tingnan ang live map, mga PC at natitirang oras | |
| `hosts.manage` | Add, change and remove PCs, PC groups and floor layouts | Magdagdag, magbago at mag-alis ng PC, grupo ng PC at ayos ng floor plan | |
| `catalog.view` | See products, categories and bundles | Tingnan ang mga produkto, kategorya at bundle | |
| `catalog.manage` | Add and change products, categories and bundles | Magdagdag at magbago ng produkto, kategorya at bundle | |
| `inventory.view` | See stock, warehouses and suppliers | Tingnan ang stock, mga bodega at supplier | |
| `inventory.manage` | Record stock movements and manage warehouses and suppliers | Magtala ng galaw ng stock at pamahalaan ang mga bodega at supplier | |
| `orders.manage` | Handle food and item orders | Asikasuhin ang mga order ng pagkain at gamit | |
| `reservations.manage` | Manage reservations and the waiting queue | Pamahalaan ang mga reserbasyon at pila ng naghihintay | |
| `gamification.view` | See levels, challenges, badges, seasons and leaderboards | Tingnan ang mga level, challenge, badge, season at leaderboard | |
| `gamification.manage` | Set up levels, XP rules, challenges, badges and seasons | I-set up ang mga level, tuntunin ng XP, challenge, badge at season | |
| `xp.adjust` | Change a customer's XP or season points by hand | Manu-manong baguhin ang XP o season points ng customer | |
| `tournaments.view` | See tournaments | Tingnan ang mga torneo | |
| `tournaments.manage` | Create and set up tournaments, entries and teams | Gumawa at mag-set up ng torneo, mga kalahok at team | |
| `tournaments.operate` | Run matches: check-in, start, scores and forfeits | Patakbuhin ang mga laban: check-in, pagsisimula, iskor at forfeit | |
| `tournaments.resolve_disputes` | Settle match disputes | Lutasin ang mga pagtatalo sa laban | |
| `tournaments.override` | Override and undo match results | Palitan at bawiin ang resulta ng laban | |
| `licenses.manage` | Manage game licenses and accounts | Pamahalaan ang mga lisensya at account ng laro | |
| `reports.view` | See reports | Tingnan ang mga ulat | |

## 6. Permission group names

| Key | English | Filipino | OK, or correction |
|---|---|---|---|
| `organization` | Organization | Organisasyon | |
| `branches` | Branches | Mga branch | |
| `settings` | Settings | Mga setting | |
| `audit` | Audit log | Audit log | |
| `mobile` | Mobile app | Mobile app | |
| `operators` | Operators | Mga operator | |
| `permission_sets` | Permission sets | Mga set ng pahintulot | |
| `hosts` | Gaming PCs and consoles | Mga gaming PC at console | |
| `devices` | Devices | Mga device | |
| `sessions` | Play sessions | Mga sesyon ng paglalaro | |
| `customers` | Customers | Mga customer | |
| `pricing` | Pricing | Presyo | |
| `catalog` | Product catalog | Katalogo ng produkto | |
| `inventory` | Inventory | Imbentaryo | |
| `sales` | Sales | Benta | |
| `invoices` | Invoices | Mga invoice | |
| `orders` | Orders | Mga order | |
| `payments` | Payments | Mga bayad | |
| `deposits` | Deposits | Mga deposito | |
| `payment_providers` | Payment providers | Mga payment provider | |
| `reconciliation` | Reconciliation | Pagtutugma ng bayad | |
| `shifts` | Shifts | Mga shift | |
| `marketing` | Marketing | Marketing | |
| `loyalty` | Loyalty points | Mga loyalty point | |
| `reservations` | Reservations | Mga reserbasyon | |
| `gamification` | Gamification | Gamification | |
| `xp` | Experience points (XP) | Experience points (XP) | |
| `rewards` | Rewards | Mga gantimpala | |
| `tournaments` | Tournaments | Mga torneo | |
| `apps` | Games and apps | Mga laro at app | |
| `licenses` | Licenses | Mga lisensya | |
| `reports` | Reports | Mga ulat | |
| `backups` | Backups | Mga backup | |
| `plugins` | Plugins | Mga plugin | |

## 7. Newer messages

Added or changed after the screens were built: sign-in limits, idle sign-out, the exemption, name rules,
the mobile app scaffold and the new-version notice.

| Key | English | Filipino | OK, or correction |
|---|---|---|---|
| `auth.idleSignedOut` | You were signed out because the app was not used for a while. Sign in again. | Na-sign out ka dahil matagal na walang gumamit ng app. Mag-sign in ulit. | |
| `auth.stillThereTitle` | Still there? | Nandiyan ka pa ba? | |
| `auth.stillThereBody` | The app has not been used for a while. You will be signed out in {{seconds}} s. | Matagal nang walang gumagamit ng app. Masa-sign out ka sa loob ng {{seconds}} s. | |
| `auth.stillThereStay` | Stay signed in | Manatiling naka-sign in | |
| `errors.nameCharacters` | Remove invisible or control characters. Some emoji are not allowed in names. | Alisin ang mga hindi nakikita o control na karakter. May ilang emoji na hindi puwede sa pangalan. | |
| `errors.rateLimitedMinutes` | Too many attempts. Try again in {{minutes}} min {{seconds}} s. | Masyadong maraming subok. Subukan muli pagkalipas ng {{minutes}} min {{seconds}} s. | |
| `errors.rateLimitedSeconds` | Too many attempts. Try again in {{seconds}} s. | Masyadong maraming subok. Subukan muli pagkalipas ng {{seconds}} s. | |
| `errors.problem.conflict` | Something else changed at the same time. Try again. | May ibang nagbago kasabay nito. Subukan muli. | |
| `errors.problem.idempotency_request_in_progress` | Another change is in progress. Try again shortly. | May ibang pagbabagong isinasagawa. Subukan muli maya-maya. | |
| `errors.problem.operation_in_progress` | Another change is in progress. Try again shortly. | May ibang pagbabagong isinasagawa. Subukan muli maya-maya. | |
| `errors.problem.reason_not_allowed` | This reason cannot be saved. Do not put passwords or keys in it. | Hindi mai-save ang dahilang ito. Huwag maglagay ng password o key. | |
| `errors.problem.operator_already_disabled` | This operator is already disabled. | Naka-disable na ang operator na ito. | |
| `errors.problem.operator_not_disabled` | This operator is not disabled. | Hindi naka-disable ang operator na ito. | |
| `errors.problem.branch_already_archived` | This branch is already archived. | Naka-archive na ang branch na ito. | |
| `organization.webIdleSignOut` | Web sign-out when idle (minutes) | Pag-sign out ng web kapag walang gumagamit (minuto) | |
| `organization.webIdleSignOutHint` | The Manager web app signs out after this many minutes without keyboard or pointer input. 5 to 1440. The mobile app is not affected. | Magsa-sign out ang Manager web app pagkalipas ng ganitong dami ng minuto na walang keyboard o pointer input. 5 hanggang 1440. Hindi apektado ang mobile app. | |
| `organization.webIdleSignOutOwnerOnly` | Only an Owner can change this. | Owner lang ang makapagbabago nito. | |
| `permissionSets.ownerAll` | It always has every permission, except those only an Owner can give. | Laging mayroon nito ang lahat ng pahintulot, maliban sa mga Owner lang ang makapagbibigay. | |
| `permissionSets.ownerOnlyKey` | Only an Owner can give or take away this permission. | Owner lang ang makapagbibigay o makapag-aalis ng pahintulot na ito. | |
| `permissionSets.ownerOnlySet` | Only an Owner can change or delete this set. | Owner lang ang makapagbabago o makapagbubura ng set na ito. | |
| `permissionSets.leftOut` | Not copied, because you cannot give them for all branches: | Hindi kinopya dahil hindi mo maibibigay ang mga ito para sa lahat ng branch: | |
| `serverStatus.checking` | Checking the server… | Sinusuri ang server… | |
| `serverStatus.working` | The server is working. | Gumagana ang server. | |
| `serverStatus.notReady` | The server is not ready. Try again shortly. | Hindi handa ang server. Subukan muli maya-maya. | |
| `shell.updateReady` | A new version is ready. Save your work first, then reload. | May bagong bersyon. I-save muna ang ginagawa mo, saka mag-reload. | |
| `shell.updateReloading` | Reloading… | Nagre-reload… | |
| `tabs.map` | Map | Mapa | |
| `tabs.pos` | POS | POS | |
| `tabs.customers` | Customers | Mga customer | |
| `tabs.reports` | Reports | Mga ulat | |
| `tabs.more` | More | Higit pa | |

## 8. All other text

| Key | English | Filipino | OK, or correction |
|---|---|---|---|
| `auth.signIn` | Sign in | Mag-sign in | |
| `auth.signingIn` | Signing in… | Nagsa-sign in… | |
| `auth.signOut` | Sign out | Mag-sign out | |
| `auth.username` | Username | Username | |
| `auth.password` | Password | Password | |
| `auth.showPassword` | Show password | Ipakita ang password | |
| `auth.sessionEnded` | Your session has ended. Sign in again. | Natapos na ang iyong session. Mag-sign in muli. | |
| `auth.lockedOut` | Too many failed attempts. Wait a while, then try again. | Masyadong maraming maling subok. Maghintay muna bago sumubok muli. | |
| `auth.changePassword` | Change password | Palitan ang password | |
| `auth.mustChangePassword` | You must change your password before you continue. | Kailangan mong palitan ang iyong password bago magpatuloy. | |
| `auth.currentPassword` | Current password | Kasalukuyang password | |
| `auth.newPassword` | New password | Bagong password | |
| `auth.confirmNewPassword` | Confirm new password | Ulitin ang bagong password | |
| `auth.passwordMismatch` | The new passwords do not match. | Hindi magkatugma ang mga bagong password. | |
| `auth.passwordHint` | Use 10 to 128 characters. Do not use a common password, your username or your name. | Gumamit ng 10 hanggang 128 character. Huwag gumamit ng karaniwang password, ng iyong username, o ng iyong pangalan. | |
| `auth.passwordChanged` | Password changed | Napalitan na ang password | |
| `auth.sessions` | Signed-in devices | Mga naka-sign in na device | |
| `auth.thisDevice` | This device | Device na ito | |
| `auth.unknownDevice` | Unknown device | Hindi kilalang device | |
| `auth.lastUsed` | Last used {{time}} | Huling ginamit: {{time}} | |
| `auth.endSession` | Sign out this device | I-sign out ang device na ito | |
| `auth.dismiss` | Dismiss | Isara ang mensahe | |
| `auth.lockedOutMinutes` | Too many failed attempts. Try again in {{minutes}} min {{seconds}} s. | Masyadong maraming maling subok. Subukan muli pagkalipas ng {{minutes}} min {{seconds}} s. | |
| `auth.lockedOutSeconds` | Too many failed attempts. Try again in {{seconds}} s. | Masyadong maraming maling subok. Subukan muli pagkalipas ng {{seconds}} s. | |
| `auth.signedOut` | You have signed out. | Naka-sign out ka na. | |
| `auth.endedInAnotherTab` | The session ended in another tab, so this one is signed out too. | Natapos ang session sa ibang tab, kaya naka-sign out na rin ang tab na ito. | |
| `auth.operatorChanged` | Someone else signed in from another tab. Nothing was signed out from here. | May ibang nag-sign in sa ibang tab. Walang na-sign out mula rito. | |
| `auth.signOutFailed` | Sign-out did not happen: you are still signed in. Check the connection and try again. | Hindi natuloy ang pag-sign out: naka-sign in ka pa rin. Suriin ang koneksyon at subukan muli. | |
| `auth.signOutUnconfirmed` | Sign-out could not be confirmed. This app has closed your session, but it may still be active on the server. Sign in again and end it under My account, or ask an administrator. | Hindi makumpirma ang pag-sign out. Isinara na ng app ang iyong session, pero maaaring aktibo pa ito sa server. Mag-sign in muli at tapusin ito sa Aking account, o humingi ng tulong sa administrator. | |
| `auth.temporaryExpired` | The temporary password has expired. Ask an administrator for a new one. | Nag-expire na ang pansamantalang password. Humingi ng bago sa administrator. | |
| `auth.signingOut` | Signing out… | Nagsa-sign out… | |
| `auth.currentPasswordWrong` | The current password is wrong. If you changed it a moment ago, use the new one. | Mali ang kasalukuyang password. Kung kapapalit mo lang nito, gamitin ang bago. | |
| `auth.passwordOutcomeUnknown` | No answer came back, so your password may or may not have changed. Do not assume either. Sign out, then sign in with the new password; if that fails, use the old one. | Walang dumating na sagot, kaya maaaring napalitan o hindi ang iyong password. Huwag ipagpalagay ang alinman. Mag-sign out, saka mag-sign in gamit ang bagong password; kung hindi gumana, gamitin ang luma. | |
| `auth.passwordRefusedAfterUnknown` | The server refused the current password, possibly because your earlier change did go through. Try the new password as the current one, or sign out and sign in with the new password. | Tinanggihan ng server ang kasalukuyang password, posibleng dahil natuloy ang naunang pagpapalit. Subukan ang bagong password bilang kasalukuyan, o mag-sign out at mag-sign in gamit ang bagong password. | |
| `auth.changingPassword` | Changing password… | Pinapalitan ang password… | |
| `auth.otherDevicesSignedOut` | Password changed. Your other devices were signed out. | Napalitan na ang password. Na-sign out ang iba mong mga device. | |
| `auth.appWeb` | Web browser | Web browser | |
| `auth.appMobile` | Mobile app | Mobile app | |
| `auth.created` | Signed in {{time}} | Nag-sign in: {{time}} | |
| `auth.expires` | Ends {{time}} at the latest | Matatapos nang hindi lalampas sa {{time}} | |
| `auth.noSessions` | No signed-in devices were returned. | Walang naka-sign in na device na ibinalik. | |
| `auth.sessionEndedOk` | The device was signed out. | Na-sign out na ang device. | |
| `auth.sessionAlreadyEnded` | That device was already signed out. | Naka-sign out na ang device na iyon. | |
| `auth.sessionEndFailed` | Could not confirm that the device was signed out. Check the list and try again. | Hindi makumpirmang na-sign out ang device. Tingnan ang listahan at subukan muli. | |
| `auth.endNamedSession` | Sign out this device: {{device}}, {{time}} | I-sign out ang device na ito: {{device}}, {{time}} | |
| `auth.account` | My account | Aking account | |
| `auth.previousSignOutUnconfirmed` | The earlier sign-out could not be confirmed, so that session may still be active on the server. Its owner can end it under My account, or ask an administrator. | Hindi makumpirma ang naunang pag-sign out, kaya maaaring aktibo pa ang session na iyon sa server. Maaari itong tapusin ng may-ari sa Aking account, o humingi ng tulong sa administrator. | |
| `common.save` | Save | I-save | |
| `common.cancel` | Cancel | Kanselahin | |
| `common.confirm` | Confirm | Kumpirmahin | |
| `common.close` | Close | Isara | |
| `common.back` | Back | Bumalik | |
| `common.create` | Create | Gumawa | |
| `common.edit` | Edit | I-edit | |
| `common.delete` | Delete | Burahin | |
| `common.search` | Search | Maghanap | |
| `common.retry` | Try again | Subukan muli | |
| `common.reload` | Reload | I-reload | |
| `common.loadMore` | Load more | Magpakita pa | |
| `common.name` | Name | Pangalan | |
| `common.status` | Status | Katayuan | |
| `common.actions` | Actions | Mga aksyon | |
| `common.reason` | Reason | Dahilan | |
| `common.required` | Required | Kailangan | |
| `common.optional` | Optional | Opsyonal | |
| `common.loading` | Loading… | Naglo-load… | |
| `common.saving` | Saving… | Sine-save… | |
| `common.saved` | Saved | Na-save na | |
| `common.empty` | Nothing here yet | Wala pang laman | |
| `common.noResults` | No results | Walang nahanap | |
| `common.offline` | You are offline. Changes cannot be saved until the connection returns. | Offline ka. Hindi mase-save ang mga pagbabago hangga’t walang koneksyon. | |
| `common.reconnecting` | Reconnecting… | Kumokonekta muli… | |
| `common.noPermission` | You do not have permission to see this. | Wala kang pahintulot na makita ito. | |
| `common.notFound` | Not found | Hindi nahanap | |
| `common.staleTitle` | Someone else changed this | May ibang nagbago nito | |
| `common.staleBody` | Reload to get the latest version. What you typed is kept. | I-reload para makuha ang pinakabagong bersyon. Mananatili ang iyong itinype. | |
| `errors.unknown` | Something went wrong. Try again. | Nagkaproblema. Subukan muli. | |
| `errors.unknownField` | Check this field. | Pakitingnan ang field na ito. | |
| `errors.network` | Cannot reach the server. Check the connection and try again. | Hindi maabot ang server. Suriin ang koneksyon at subukan muli. | |
| `errors.problem.validation_failed` | Check the highlighted fields. | Pakitingnan ang mga naka-highlight na field. | |
| `errors.problem.unauthenticated` | Sign in to continue. | Mag-sign in para magpatuloy. | |
| `errors.problem.forbidden` | You do not have permission to do this. | Wala kang pahintulot na gawin ito. | |
| `errors.problem.not_found` | Not found. | Hindi nahanap. | |
| `errors.problem.stale_version` | Someone else changed this. Reload and try again. | May ibang nagbago nito. I-reload at subukan muli. | |
| `errors.problem.idempotency_key_missing` | The request could not be sent safely. Reload and try again. | Hindi naipadala nang ligtas ang request. I-reload at subukan muli. | |
| `errors.problem.idempotency_key_reused` | This form was already sent with different details. Reload and check. | Naipadala na ang form na ito na may ibang detalye. I-reload at tingnan. | |
| `errors.problem.rate_limited` | Too many attempts. Wait a while, then try again. | Masyadong maraming subok. Maghintay muna bago sumubok muli. | |
| `errors.problem.internal_error` | The server had a problem. Try again. | Nagkaproblema ang server. Subukan muli. | |
| `errors.problem.bad_request` | The server could not read the request. | Hindi mabasa ng server ang request. | |
| `errors.problem.method_not_allowed` | This action is not available. | Hindi available ang aksyong ito. | |
| `errors.problem.payload_too_large` | The data is too large. | Masyadong malaki ang data. | |
| `errors.problem.unsupported_media_type` | The server does not accept this kind of data. | Hindi tinatanggap ng server ang ganitong uri ng data. | |
| `errors.problem.not_ready` | The server is starting. Try again shortly. | Nagsisimula pa ang server. Subukan muli maya-maya. | |
| `errors.problem.invalid_credentials` | Wrong username or password. | Mali ang username o password. | |
| `errors.problem.refresh_token_invalid` | Your session has ended. Sign in again. | Natapos na ang iyong session. Mag-sign in muli. | |
| `errors.problem.csrf_check_failed` | The sign-in could not be verified. Reload the page. | Hindi ma-verify ang pag-sign in. I-reload ang page. | |
| `errors.problem.password_change_required` | Change your password to continue. | Palitan ang iyong password para magpatuloy. | |
| `errors.problem.current_password_incorrect` | The current password is wrong. | Mali ang kasalukuyang password. | |
| `errors.problem.username_taken` | This username is already in use. | Ginagamit na ang username na ito. | |
| `errors.problem.owner_required` | Only an owner can do this. | May-ari lang ang makakagawa nito. | |
| `errors.problem.last_owner_required` | At least one active owner is needed. | Kailangan ng kahit isang aktibong may-ari. | |
| `errors.problem.cannot_modify_self` | You cannot do this to your own account. | Hindi mo ito magagawa sa sarili mong account. | |
| `errors.problem.cannot_grant_permission` | You cannot give or remove a permission that you do not have. | Hindi ka makapagbibigay o makapag-aalis ng pahintulot na wala ka. | |
| `errors.problem.target_outranks_caller` | An affected operator has permissions that you do not have. | May apektadong operator na may mga pahintulot na wala ka. | |
| `errors.problem.permission_set_name_taken` | A permission set with this name already exists. | May set ng pahintulot na may ganitong pangalan. | |
| `errors.problem.permission_set_in_use` | This permission set is in use and cannot be deleted. | Ginagamit ang set ng pahintulot na ito kaya hindi mabubura. | |
| `errors.problem.system_permission_set_locked` | This built-in permission set cannot be changed. | Hindi mababago ang built-in na set ng pahintulot na ito. | |
| `errors.problem.branch_code_taken` | This branch code is already in use. | Ginagamit na ang code ng branch na ito. | |
| `errors.problem.last_branch_required` | At least one active branch is needed. | Kailangan ng kahit isang aktibong branch. | |
| `errors.problem.branch_in_use` | This branch has open sessions or shifts. | May bukas pang session o shift sa branch na ito. | |
| `errors.problem.temporary_password_expired` | The temporary password has expired. Ask for a new one. | Nag-expire na ang pansamantalang password. Humingi ng bago. | |
| `errors.field.unknown_field` | This field is not accepted. | Hindi tinatanggap ang field na ito. | |
| `errors.field.required` | This field is required. | Kailangan ang field na ito. | |
| `errors.field.invalid_type` | This is the wrong kind of value. | Maling uri ng value ito. | |
| `errors.field.invalid_format` | The format is not correct. | Hindi tama ang format. | |
| `errors.field.invalid_value` | This value is not allowed. | Hindi pinapayagan ang value na ito. | |
| `errors.field.too_small` | This is too short or too low. | Masyado itong maikli o mababa. | |
| `errors.field.too_big` | This is too long or too high. | Masyado itong mahaba o mataas. | |
| `errors.field.password_too_weak` | This password is not strong enough. | Hindi sapat ang lakas ng password na ito. | |
| `errors.field.password_unchanged` | Choose a password different from the current one. | Pumili ng password na iba sa kasalukuyan. | |
| `format.date` | {{month}} {{day}}, {{year}} | {{month}} {{day}}, {{year}} | |
| `format.time` | {{hour}}:{{minute}} {{period}} | {{hour}}:{{minute}} {{period}} | |
| `format.dateTime` | {{date}}, {{time}} | {{date}}, {{time}} | |
| `format.am` | AM | AM | |
| `format.pm` | PM | PM | |
| `format.month.jan` | Jan | Ene | |
| `format.month.feb` | Feb | Peb | |
| `format.month.mar` | Mar | Mar | |
| `format.month.apr` | Apr | Abr | |
| `format.month.may` | May | May | |
| `format.month.jun` | Jun | Hun | |
| `format.month.jul` | Jul | Hul | |
| `format.month.aug` | Aug | Ago | |
| `format.month.sep` | Sep | Set | |
| `format.month.oct` | Oct | Okt | |
| `format.month.nov` | Nov | Nob | |
| `format.month.dec` | Dec | Dis | |
| `operators.title` | Operators | Mga operator | |
| `operators.add` | Add operator | Magdagdag ng operator | |
| `operators.displayName` | Display name | Ipinapakitang pangalan | |
| `operators.username` | Username | Username | |
| `operators.temporaryPassword` | Temporary password | Pansamantalang password | |
| `operators.temporaryPasswordHint` | The operator must change it at the first sign-in. | Kailangan itong palitan ng operator sa unang pag-sign in. | |
| `operators.active` | Active | Aktibo | |
| `operators.disabled` | Disabled | Naka-disable | |
| `operators.disable` | Disable | I-disable | |
| `operators.enable` | Enable | I-enable | |
| `operators.disableConfirm` | Disable {{name}}? They are signed out and cannot sign in. | I-disable si {{name}}? Masa-sign out siya at hindi makakapag-sign in. | |
| `operators.enableConfirm` | Enable {{name}}? They cannot sign in until their password is reset. | I-enable si {{name}}? Hindi siya makakapag-sign in hangga’t hindi nare-reset ang kanyang password. | |
| `operators.resetPassword` | Reset password | I-reset ang password | |
| `operators.assignments` | Access | Access | |
| `operators.addAssignment` | Add access | Magdagdag ng access | |
| `operators.removeAssignment` | Remove access | Alisin ang access | |
| `operators.permissionSet` | Permission set | Set ng pahintulot | |
| `operators.branch` | Branch | Branch | |
| `operators.allBranches` | All branches | Lahat ng branch | |
| `operators.noAccess` | No access yet | Wala pang access | |
| `operators.signOutDevices` | Sign out all devices | I-sign out ang lahat ng device | |
| `operators.signOutDevicesConfirm` | Sign out all devices of {{name}}? | I-sign out ang lahat ng device ni {{name}}? | |
| `operators.saveName` | Save name | I-save ang pangalan | |
| `operators.saveAccess` | Save access | I-save ang access | |
| `operators.all` | All statuses | Lahat ng katayuan | |
| `operators.searchHint` | Start of a username or display name | Simula ng username o ipinapakitang pangalan | |
| `operators.details` | Details | Mga detalye | |
| `operators.password` | Password | Password | |
| `operators.devices` | Devices | Mga device | |
| `operators.showPassword` | Show password | Ipakita ang password | |
| `operators.created` | Operator added. Give them the temporary password in person. | Naidagdag ang operator. Ibigay sa kanya nang personal ang pansamantalang password. | |
| `operators.renamed` | Name saved. | Na-save ang pangalan. | |
| `operators.disabledDone` | Operator disabled. | Na-disable ang operator. | |
| `operators.enabledDone` | Operator enabled. Reset their password so they can sign in. | Na-enable ang operator. I-reset ang kanyang password para makapag-sign in siya. | |
| `operators.passwordReset` | Password reset. Give them the temporary password in person. | Na-reset ang password. Ibigay sa kanya nang personal ang pansamantalang password. | |
| `operators.signedOutDone` | All devices signed out. | Na-sign out ang lahat ng device. | |
| `operators.accessSaved` | Access saved. | Na-save ang access. | |
| `operators.temporaryUntil` | The temporary password must be changed by {{time}}. | Kailangang palitan ang pansamantalang password bago ang {{time}}. | |
| `operators.resetPasswordConfirm` | Set a temporary password for {{name}}? They are signed out everywhere. | Magtakda ng pansamantalang password para kay {{name}}? Masa-sign out siya sa lahat ng device. | |
| `operators.signOutSelfConfirm` | This signs you out everywhere, including this device. | Masa-sign out ka sa lahat ng device, kasama ang device na ito. | |
| `operators.selfNotice` | This is your account. Someone else must change your access or status, or reset your password. You can change your password under My account. | Account mo ito. Ibang tao ang dapat magbago ng iyong access o katayuan, o mag-reset ng iyong password. Mapapalitan mo ang password sa Aking account. | |
| `operators.removeConfirm` | Remove this access from {{name}}? | Alisin ang access na ito kay {{name}}? | |
| `operators.removeNamed` | Remove access: {{set}}, {{branch}} | Alisin ang access: {{set}}, {{branch}} | |
| `operators.alreadyAssigned` | This access is already in the list. | Nasa listahan na ang access na ito. | |
| `operators.allBranchesOnly` | This set can only be given for all branches. | Para sa lahat ng branch lang maibibigay ang set na ito. | |
| `operators.archivedBranch` | {{name}} (archived) | {{name}} (naka-archive) | |
| `operators.unknownBranch` | Unknown branch | Hindi kilalang branch | |
| `operators.unknownSet` | Unknown permission set | Hindi kilalang set ng pahintulot | |
| `operators.yourChanges` | Your list | Iyong listahan | |
| `operators.currentAccess` | Access saved on the server now: | Access na naka-save ngayon sa server: | |
| `operators.currentName` | Display name saved on the server now: {{name}} | Pangalang naka-save ngayon sa server: {{name}} | |
| `operators.currentStatus` | Status now: {{status}} | Katayuan ngayon: {{status}} | |
| `operators.discard` | Discard my changes | Itapon ang aking mga pagbabago | |
| `operators.unsaved` | You have unsaved changes. | May mga pagbabago kang hindi pa nase-save. | |
| `operators.choiceGone` | A permission set or branch in the list is no longer available. Check the list. | May set ng pahintulot o branch sa listahan na hindi na available. Suriin ang listahan. | |
| `operators.outcomeUnknown` | No answer from the server, so the change may or may not have been made. Check the record before you try again. | Walang sagot mula sa server, kaya maaaring nagawa o hindi ang pagbabago. Tingnan muna ang record bago sumubok muli. | |
| `operators.retrySafe` | No answer from the server. Press the button again: it will not be done twice. | Walang sagot mula sa server. Pindutin muli ang button: hindi ito magagawa nang dalawang beses. | |
| `operators.chooseBranch` | Choose a branch | Pumili ng branch | |
| `operators.addConfirm` | Give this access to {{name}}? | Ibigay ang access na ito kay {{name}}? | |
| `operators.adding` | To be added: | Idaragdag: | |
| `operators.removing` | To be removed: | Aalisin: | |
| `operators.accessLimit` | One operator can have at most {{max}} access entries. | Hanggang {{max}} access lang ang puwede sa isang operator. | |
| `operators.resetNeeded` | The password must be reset before this operator can sign in. | Kailangang i-reset ang password bago makapag-sign in ang operator na ito. | |
| `operators.changeConfirm` | Save these access changes for {{name}}? | I-save ang mga pagbabagong ito sa access ni {{name}}? | |
| `organization.title` | Organization | Organisasyon | |
| `organization.currency` | Currency | Currency | |
| `organization.currencyFixed` | The currency is fixed when the club is set up and cannot be changed. | Itinatakda ang currency sa pag-setup ng club at hindi na mapapalitan. | |
| `organization.timeZone` | Time zone | Time zone | |
| `organization.defaultLanguage` | Default language | Default na wika | |
| `organization.branches` | Branches | Mga branch | |
| `organization.addBranch` | Add branch | Magdagdag ng branch | |
| `organization.branchCode` | Branch code | Code ng branch | |
| `organization.branchCodeHint` | 2 to 16 capital letters, numbers, hyphens or underscores, starting with a letter or number. | 2 hanggang 16 na malalaking titik, numero, gitling o underscore, na nagsisimula sa titik o numero. | |
| `organization.active` | Active | Aktibo | |
| `organization.archived` | Archived | Naka-archive | |
| `organization.archive` | Archive | I-archive | |
| `organization.archiveConfirm` | Archive {{name}}? Access given for this branch is kept but no longer allows anything. Operators may be signed out of the mobile app. This cannot be undone from the app. | I-archive ang {{name}}? Mananatili ang access na ibinigay para sa branch na ito pero wala na itong pahihintulutan. Maaaring ma-sign out sa mobile app ang mga operator. Hindi na ito mababawi mula sa app. | |
| `organization.reasonHint` | Saved in the audit log. | Itinatala sa audit log. | |
| `organization.branchGone` | This branch is not available. | Hindi available ang branch na ito. | |
| `organization.saveName` | Save name | I-save ang pangalan | |
| `organization.saveChanges` | Save changes | I-save ang mga pagbabago | |
| `organization.saved` | Organization saved. | Na-save ang organisasyon. | |
| `organization.branchCreated` | Branch added. | Naidagdag ang branch. | |
| `organization.branchRenamed` | Branch name saved. | Na-save ang pangalan ng branch. | |
| `organization.branchArchived` | Branch archived. | Na-archive ang branch. | |
| `organization.languageHint` | Used for operators who have not chosen a language. | Ginagamit para sa mga operator na hindi pa pumipili ng wika. | |
| `organization.timeZoneRefused` | The server does not accept this time zone. Choose another. | Hindi tinatanggap ng server ang time zone na ito. Pumili ng iba. | |
| `organization.timeZoneConfirm` | Change the time zone from {{from}} to {{to}}? | Palitan ang time zone mula {{from}} patungong {{to}}? | |
| `organization.timeZoneEffect` | Dates and times are shown, and schedules are applied, in the new time zone. | Ipapakita ang mga petsa at oras, at susundin ang mga iskedyul, sa bagong time zone. | |
| `organization.savedNow` | Saved on the server now: {{value}} | Ang naka-save sa server ngayon: {{value}} | |
| `permissionSets.title` | Permission sets | Mga set ng pahintulot | |
| `permissionSets.add` | Add permission set | Magdagdag ng set ng pahintulot | |
| `permissionSets.name` | Name | Pangalan | |
| `permissionSets.permissions` | Permissions | Mga pahintulot | |
| `permissionSets.duplicate` | Duplicate | Gumawa ng kopya | |
| `permissionSets.copyName` | Copy of {{name}} | Kopya ng {{name}} | |
| `permissionSets.builtIn` | Built in | Built-in | |
| `permissionSets.readOnly` | This set is built in and cannot be changed. | Built-in ang set na ito at hindi mababago. | |
| `permissionSets.viewOnly` | You can see this set but not change it. | Makikita mo ang set na ito pero hindi mababago. | |
| `permissionSets.usedBy` | Used by | Mga gumagamit | |
| `permissionSets.usedByCount` | Operators using it: {{count}} | Mga operator na gumagamit: {{count}} | |
| `permissionSets.unused` | Not used by anyone | Walang gumagamit | |
| `permissionSets.permissionCount` | Permissions: {{count}} | Mga pahintulot: {{count}} | |
| `permissionSets.noPermissions` | No permissions | Walang pahintulot | |
| `permissionSets.disabledOperator` | Disabled | Naka-disable | |
| `permissionSets.allBranches` | All branches | Lahat ng branch | |
| `permissionSets.unknownBranch` | Unknown branch | Hindi kilalang branch | |
| `permissionSets.unknownPermission` | A newer permission with no description yet | Bagong pahintulot na wala pang paglalarawan | |
| `permissionSets.gone` | This permission set no longer exists. | Wala na ang set ng pahintulot na ito. | |
| `permissionSets.notHeld` | You do not have this permission for all branches, so you cannot add it. | Wala ka ng pahintulot na ito para sa lahat ng branch, kaya hindi mo ito maidadagdag. | |
| `permissionSets.singleBranch` | This set is given for a single branch, so it cannot include this. | Ibinigay ang set na ito para sa iisang branch, kaya hindi ito maisasama. | |
| `permissionSets.holdsUnheld` | This set has permissions that you do not have for all branches. It cannot be saved while they stay in it. | May pahintulot ang set na ito na wala ka para sa lahat ng branch. Hindi ito mase-save habang nandito ang mga iyon. | |
| `permissionSets.copyGone` | The set to copy no longer exists. | Wala na ang set na kokopyahin. | |
| `permissionSets.save` | Save changes | I-save ang mga pagbabago | |
| `permissionSets.saveConfirm` | Save the changes to {{name}}? They apply at once. | I-save ang mga pagbabago sa {{name}}? Agad itong magkakabisa. | |
| `permissionSets.affected` | Operators affected: {{count}} | Mga apektadong operator: {{count}} | |
| `permissionSets.includesYou` | This includes you. | Kasama ka rito. | |
| `permissionSets.renameTo` | New name: {{name}} | Bagong pangalan: {{name}} | |
| `permissionSets.adding` | To be added: | Idadagdag: | |
| `permissionSets.removing` | To be removed: | Aalisin: | |
| `permissionSets.yourChanges` | Your unsaved changes | Mga hindi pa na-save na pagbabago | |
| `permissionSets.currentName` | Name saved on the server now: {{name}} | Pangalang naka-save sa server ngayon: {{name}} | |
| `permissionSets.discard` | Discard my changes | Itapon ang mga pagbabago ko | |
| `permissionSets.saved` | Permission set saved. | Na-save ang set ng pahintulot. | |
| `permissionSets.created` | Permission set added. | Naidagdag ang set ng pahintulot. | |
| `permissionSets.deleted` | Permission set deleted. | Nabura ang set ng pahintulot. | |
| `permissionSets.deleteConfirm` | Delete this permission set? This cannot be undone. | Burahin ang set ng pahintulot na ito? Hindi na ito mababawi. | |
| `permissionSets.inUse` | It cannot be deleted while operators use it. Remove it from them first. | Hindi ito mabubura habang may gumagamit. Alisin muna ito sa kanila. | |
| `permissionSets.usageUnknown` | Who uses this set could not be loaded. | Hindi ma-load kung sino ang gumagamit ng set na ito. | |
| `permissionSets.allBranchesNeeded` | A permission in the list cannot be added while this set is given for a single branch. | May pahintulot sa listahan na hindi maidadagdag habang ibinibigay ang set na ito para sa iisang branch. | |
| `permissionSets.manageNeedsView` | Permission to add or change does not include seeing. For operators, permission sets, the organization and branches, also give the matching "See" permission. | Hindi kasama ang pagtingin sa pahintulot na magdagdag o magbago. Para sa mga operator, set ng pahintulot, organisasyon at branch, ibigay rin ang katumbas na pahintulot na "Tingnan". | |
| `permissionSets.permissionRefused` | The server did not accept one of the permissions. Check the list and try again. | Hindi tinanggap ng server ang isa sa mga pahintulot. Suriin ang listahan at subukan ulit. | |
| `permissionSets.confirmNeedsUsage` | Confirm is off until the number of affected operators can be loaded. | Hindi pa makakapag-confirm hangga't hindi nalo-load ang bilang ng mga apektadong operator. | |
| `permissionSets.catalogueUnknown` | The list of permissions could not be loaded, so saving now could remove some. Load it again first. | Hindi ma-load ang listahan ng mga pahintulot, kaya maaaring may maalis kung magse-save ngayon. I-load muna ulit. | |
| `permissionSets.endsMobile` | Operators who no longer have mobile app access from any set are signed out of the mobile app. | Masa-sign out sa mobile app ang mga operator na wala nang access dito mula sa anumang set. | |
| `shell.appName` | Club Manager | Club Manager | |
| `shell.navigation` | Main navigation | Pangunahing nabigasyon | |
| `shell.openMenu` | Open menu | Buksan ang menu | |
| `shell.operators` | Operators | Mga operator | |
| `shell.permissionSets` | Permission sets | Mga set ng pahintulot | |
| `shell.organization` | Organization | Organisasyon | |
| `shell.branches` | Branches | Mga branch | |
| `shell.myAccount` | My account | Aking account | |
| `shell.branchSwitcher` | Branch | Branch | |
| `shell.language` | Language | Wika | |
| `shell.english` | English | English | |
| `shell.filipino` | Filipino | Filipino | |
| `shell.theme` | Theme | Tema | |
| `shell.themeLight` | Light | Maliwanag | |
| `shell.themeDark` | Dark | Madilim | |
| `shell.themeSystem` | Use device setting | Sundin ang setting ng device | |
| `shell.home` | Home | Home | |
| `shell.closeMenu` | Close menu | Isara ang menu | |
| `shell.skipToContent` | Skip to content | Lumaktaw sa nilalaman | |
| `shell.settings` | Display settings | Mga setting ng display | |
| `shell.noBranch` | No branch | Walang branch | |
| `shell.signedOutTitle` | You are signed out | Naka-sign out ka | |
| `shell.signedOutBody` | Sign in to continue. | Mag-sign in para magpatuloy. | |
| `shell.sampleProfile` | Sample profile for development. No server data is shown. | Sample na profile para sa development. Walang data mula sa server ang ipinapakita. | |
| `shell.homeBody` | Choose a section from the menu. | Pumili ng seksyon mula sa menu. | |
| `shell.comingSoon` | This screen is not built yet. | Hindi pa nagagawa ang screen na ito. | |
| `shell.noPermissionTitle` | No access | Walang access | |
| `shell.errorTitle` | Something went wrong | Nagkaproblema | |
| `shell.offlineTitle` | No connection | Walang koneksyon | |
