import { isIanaTimeZone } from './time.js';

/*
 * Old names that have a current one (ADR 0020): the links of tzdata's `backward` file (release
 * 2026f) that no country uses in `zone.tab`. A country's own name, such as Europe/Oslo's
 * Arctic/Longyearbyen, is not old. Names without an area (GMT, PRC) need no entry: they are refused
 * anyway.
 */
const OLD_NAMES: ReadonlySet<string> = new Set(
  `
Africa/Asmera Africa/Timbuktu America/Argentina/ComodRivadavia America/Atka America/Buenos_Aires
America/Catamarca America/Coral_Harbour America/Cordoba America/Ensenada America/Fort_Wayne America/Godthab
America/Indianapolis America/Jujuy America/Knox_IN America/Louisville America/Mendoza America/Montreal
America/Nipigon America/Pangnirtung America/Porto_Acre America/Rainy_River America/Rosario
America/Santa_Isabel America/Shiprock America/Thunder_Bay America/Virgin America/Yellowknife
Antarctica/South_Pole Asia/Ashkhabad Asia/Calcutta Asia/Choibalsan Asia/Chongqing Asia/Chungking
Asia/Dacca Asia/Harbin Asia/Istanbul Asia/Kashgar Asia/Katmandu Asia/Macao Asia/Rangoon Asia/Saigon
Asia/Tel_Aviv Asia/Thimbu Asia/Ujung_Pandang Asia/Ulan_Bator Atlantic/Faeroe Atlantic/Jan_Mayen
Australia/ACT Australia/Canberra Australia/Currie Australia/LHI Australia/North Australia/NSW
Australia/Queensland Australia/South Australia/Tasmania Australia/Victoria Australia/West
Australia/Yancowinna Brazil/Acre Brazil/DeNoronha Brazil/East Brazil/West Canada/Atlantic
Canada/Central Canada/Eastern Canada/Mountain Canada/Newfoundland Canada/Pacific Canada/Saskatchewan
Canada/Yukon Chile/Continental Chile/EasterIsland Etc/GMT+0 Etc/GMT-0 Etc/GMT0 Etc/Greenwich Etc/UCT
Etc/Universal Etc/Zulu Europe/Belfast Europe/Kiev Europe/Nicosia Europe/Tiraspol Europe/Uzhgorod
Europe/Zaporozhye Mexico/BajaNorte Mexico/BajaSur Mexico/General Pacific/Enderbury Pacific/Johnston
Pacific/Ponape Pacific/Samoa Pacific/Truk Pacific/Yap US/Alaska US/Aleutian US/Arizona US/Central
US/Eastern US/East-Indiana US/Hawaii US/Indiana-Starke US/Michigan US/Mountain US/Pacific US/Samoa
`
    .trim()
    .split(/\s+/),
);

/** A name that may be offered and saved, if the database also knows it under this spelling. */
export function isListableTimeZone(name: string): boolean {
  return isIanaTimeZone(name) && !OLD_NAMES.has(name);
}

/** The zones to offer, from the names the database knows: sorted by code point, `UTC` included. */
export function listedTimeZones(databaseNames: readonly string[]): string[] {
  return [...new Set([...databaseNames.filter(isListableTimeZone), 'UTC'])].sort();
}
