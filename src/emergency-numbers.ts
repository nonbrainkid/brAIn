/**
 * Emergency numbers of Kazakhstan, the single place the application reads them from.
 * Verified 2026-12-08 against official sources (see docs/EMERGENCY.md for what each page confirms):
 *   112  unified duty dispatch service of the Emergency Situations Department (МЧС РК). Works without a SIM card.
 *        https://egov.kz/cms/ru/articles/emergency_number_112
 *        https://egov.kz/cms/en/articles/emergency_number_112
 *   101 fire and rescue, 102 police, 103 ambulance, 104 gas emergency service
 *        https://egov.kz/cms/en/articles/emergency_number_112 (list of service numbers)
 *        https://www.gov.kz/situations/677/1457?lang=ru (confirms 102 police and 112 for an immediate threat to life)
 *   111  state contact center for family matters and protection of the rights of women and children: legal and
 *        psychological consultation, around the clock, Kazakh and Russian.
 *        https://www.gov.kz/situations/677/1457?lang=ru
 *        https://egov.kz/cms/ru/information/state_agencies/telefoni_doveriya
 *   150  national helpline for children and young people (Союз кризисных центров), 24/7, anonymous; also WhatsApp and chat
 *        https://telefon150.kz  (listed at https://childhelplineinternational.org/kazakhstan-telefon-150/)
 * Kazakhstan has no separate official suicide-prevention number for adults that we could confirm from a government
 * source, so adults in crisis are sent to 112 first, then to 111 (psychological support) and a trusted person.
 * Telegram does not make tel: links in messages, so numbers are shown as plain text (Telegram links phone numbers itself).
 */
export const emergencyNumbers = {
  unified: '112',
  fire: '101',
  police: '102',
  ambulance: '103',
  gas: '104',
  /** Contact center for family, women and children; psychological support. */
  familySupport: '111',
  /** Helpline for children and young people. */
  youthHelpline: '150',
} as const;

export type EmergencyNumberKey = keyof typeof emergencyNumbers;

export const emergencySources = {
  unified: ['https://egov.kz/cms/ru/articles/emergency_number_112', 'https://egov.kz/cms/en/articles/emergency_number_112'],
  services: ['https://egov.kz/cms/en/articles/emergency_number_112', 'https://www.gov.kz/situations/677/1457?lang=ru'],
  familySupport: ['https://www.gov.kz/situations/677/1457?lang=ru', 'https://egov.kz/cms/ru/information/state_agencies/telefoni_doveriya'],
  youthHelpline: ['https://telefon150.kz', 'https://childhelplineinternational.org/kazakhstan-telefon-150/'],
} as const;
