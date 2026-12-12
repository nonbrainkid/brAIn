import type { EmergencyCategory, EmergencyLanguage } from './emergency-detect.js';
import { emergencyNumbers as n } from './emergency-numbers.js';

/**
 * Texts for emergency help. Short, calm, imperative, generic first-aid level: no diagnosis, no promises.
 * brAIn never claims to have called anyone and says so in every reply.
 */

interface Copy {
  title: string;
  call: string;
  steps: string[];
}

const ru: Record<EmergencyCategory, Copy> = {
  fire: { title: '🚨 Пожар', call: `Позвоните ${n.unified} прямо сейчас (бесплатно, с любого телефона). Пожарная служба: ${n.fire}.`, steps: [
    'Сразу выходите из здания. Не собирайте вещи, не возвращайтесь за ними.',
    'Не пользуйтесь лифтом, идите по лестнице.',
    'При дыме пригнитесь, дышите через влажную ткань. Закройте за собой дверь.',
    'Не тушите электроприборы водой. Позвоните, когда будете в безопасности.'] },
  gas: { title: '🚨 Запах газа', call: `Позвоните ${n.gas} (аварийная газовая служба) или ${n.unified}, лучше уже с улицы.`, steps: [
    'Не включайте и не выключайте свет и приборы, не курите, не чиркайте спичкой, не пользуйтесь розетками.',
    'Откройте окна и двери, перекройте кран, если это можно сделать сразу.',
    'Выведите людей и выйдите сами. Звоните из безопасного места, не из загазованной квартиры.'] },
  medical: { title: '🚨 Человеку нужна срочная помощь', call: `Позвоните ${n.ambulance} (скорая) или ${n.unified} прямо сейчас.`, steps: [
    'Проверьте, реагирует ли человек на голос и дышит ли. Если не дышит, скажите об этом диспетчеру: он подскажет, что делать до приезда скорой.',
    'Если человек без сознания, но дышит, положите его на бок и следите за дыханием.',
    'Сильное кровотечение: плотно прижмите чистую ткань к ране и держите.',
    'Не оставляйте человека одного, ничего не давайте пить и есть.'] },
  crime: { title: '🚨 Угроза безопасности', call: `Позвоните ${n.police} (полиция) или ${n.unified}.`, steps: [
    'Уйдите в безопасное место, где есть люди или охрана. Если вы дома, заприте дверь и отойдите от неё.',
    'Не спорьте с нападающим. Если это безопасно, отдайте вещи: жизнь важнее.',
    'Если нельзя говорить, позвоните и оставайтесь на линии, диспетчер слышит окружающие звуки.',
    'Запомните приметы, направление, на чём уехали.'] },
  accident: { title: '🚨 Авария', call: `Позвоните ${n.unified} (скорая ${n.ambulance}, полиция ${n.police}).`, steps: [
    'Включите аварийную сигнализацию. Если безопасно, выйдите из машины и отойдите за ограждение или на обочину.',
    'Не двигайте пострадавших без необходимости, если нет угрозы огня или другой машины.',
    'Скажите диспетчеру: точное место, сколько машин и пострадавших, есть ли люди без сознания.'] },
  lostChild: { title: '🚨 Пропал ребёнок', call: `Позвоните ${n.police} (полиция) или ${n.unified} сразу, не ждите.`, steps: [
    'Скажите возраст, во что одет, где и когда видели в последний раз, подготовьте фото.',
    'Попросите охрану или персонал места закрыть выходы и объявить по громкой связи.',
    'Оставьте кого-то на месте, где ребёнка видели в последний раз, и позовите близких искать рядом.'] },
  selfHarm: { title: 'Мне очень жаль, что сейчас так тяжело. Вы не одни, и хорошо, что вы об этом написали.',
    call: `Если есть риск, что вы причините себе вред прямо сейчас, позвоните ${n.unified}.\n`
      + `Поговорить с психологом можно по ${n.familySupport} (контакт-центр, круглосуточно, на казахском и русском). Если вам нет 18 лет, есть линия ${n.youthHelpline} (анонимно, круглосуточно).`, steps: [
    'Отойдите от того, чем можно навредить себе (таблетки, острые предметы), или выйдите туда, где есть люди.',
    'Позвоните или напишите близкому человеку и скажите прямо: «мне плохо, побудь со мной».',
    'Это состояние можно пережить, и помощь существует. Я не заменяю специалиста, но могу побыть здесь.'] },
  general: { title: '🚨 Нужна срочная помощь', call: `Позвоните ${n.unified} (единый номер экстренных служб, бесплатно, с любого телефона).`, steps: [
    'Скажите диспетчеру, что случилось и где вы.',
    'Не вешайте трубку, пока диспетчер не разрешит. Отвечайте на вопросы коротко.',
    'Если вы в опасности, уйдите туда, где безопаснее и есть люди.'] },
};

const kk: Record<EmergencyCategory, Copy> = {
  fire: { title: '🚨 Өрт', call: `Қазір ${n.unified} нөміріне қоңырау шалыңыз (тегін, кез келген телефоннан). Өрт сөндіру қызметі: ${n.fire}.`, steps: [
    'Ғимараттан бірден шығыңыз. Заттарды жинамаңыз, олар үшін қайта кірмеңіз.',
    'Лифтті пайдаланбаңыз, баспалдақпен түсіңіз.',
    'Түтін болса, еңкейіп жүріңіз, дымқыл матамен тыныс алыңыз. Есікті жауып шығыңыз.',
    'Электр құралдарын сумен өшірмеңіз. Қауіпсіз жерге жеткен соң қоңырау шалыңыз.'] },
  gas: { title: '🚨 Газ иісі', call: `${n.gas} (газ апаттық қызметі) немесе ${n.unified} нөміріне қоңырау шалыңыз, көшеге шыққан соң.`, steps: [
    'Жарық пен аспаптарды қоспаңыз да, өшірмеңіз де, тартпаңыз, сіріңке жақпаңыз, розеткаға тимеңіз.',
    'Терезе мен есікті ашыңыз, мүмкін болса газ шүмегін жабыңыз.',
    'Адамдарды шығарып, өзіңіз де шығыңыз. Қауіпсіз жерден қоңырау шалыңыз.'] },
  medical: { title: '🚨 Адамға шұғыл көмек керек', call: `Қазір ${n.ambulance} (жедел жәрдем) немесе ${n.unified} нөміріне қоңырау шалыңыз.`, steps: [
    'Адам дауысқа жауап беріп, тыныс алып жатқанын тексеріңіз. Тыныс алмаса, диспетчерге айтыңыз: ол жедел жәрдем келгенше не істеу керегін айтады.',
    'Есінен танған, бірақ тыныс алып жатқан адамды бүйіріне жатқызып, тынысын бақылаңыз.',
    'Қатты қан кетсе: таза матаны жараға қатты басып ұстаңыз.',
    'Адамды жалғыз қалдырмаңыз, ішуге де жеуге де бермеңіз.'] },
  crime: { title: '🚨 Қауіпсіздікке қатер', call: `${n.police} (полиция) немесе ${n.unified} нөміріне қоңырау шалыңыз.`, steps: [
    'Адамдар немесе күзет бар қауіпсіз жерге барыңыз. Үйде болсаңыз, есікті жауып, одан алыс тұрыңыз.',
    'Шабуылдаушымен таласпаңыз. Қауіпсіз болса, заттарды беріңіз: өмір маңыздырақ.',
    'Сөйлеуге болмаса, қоңырау шалып, желіде қалыңыз: диспетчер айналадағы дыбысты естиді.',
    'Адамның белгілерін, қай жаққа кеткенін есте сақтаңыз.'] },
  accident: { title: '🚨 Жол апаты', call: `${n.unified} нөміріне қоңырау шалыңыз (жедел жәрдем ${n.ambulance}, полиция ${n.police}).`, steps: [
    'Апаттық сигналды қосыңыз. Қауіпсіз болса, көліктен шығып, жол жиегіне шығыңыз.',
    'Өрт немесе басқа көліктің қаупі болмаса, зардап шеккендерді қозғамаңыз.',
    'Диспетчерге айтыңыз: нақты орын, қанша көлік пен зардап шегуші бар, есінен танғандар бар ма.'] },
  lostChild: { title: '🚨 Бала жоғалды', call: `${n.police} (полиция) немесе ${n.unified} нөміріне бірден қоңырау шалыңыз, күтпеңіз.`, steps: [
    'Баланың жасын, киімін, соңғы рет қайда және қашан көргеніңізді айтыңыз, суретін дайындаңыз.',
    'Күзетке немесе қызметкерлерге шығу жолдарын жауып, хабарландыру жасауды сұраңыз.',
    'Баланы соңғы рет көрген жерде біреуді қалдырыңыз, жақындарыңызды іздеуге шақырыңыз.'] },
  selfHarm: { title: 'Қазір сізге өте ауыр екеніне өкінемін. Сіз жалғыз емессіз, бұл туралы жазғаныңыз жақсы.',
    call: `Өзіңізге зиян келтіру қаупі қазір бар болса, ${n.unified} нөміріне қоңырау шалыңыз.\n`
      + `Психологпен сөйлесуге болады: ${n.familySupport} (байланыс орталығы, тәулік бойы, қазақ және орыс тілінде). 18 жасқа толмасаңыз, ${n.youthHelpline} желісі бар (анонимді, тәулік бойы).`, steps: [
    'Өзіңізге зиян келтіретін нәрседен (дәрі, өткір зат) аулақ болыңыз немесе адамдар бар жерге шығыңыз.',
    'Жақын адамға қоңырау шалып немесе жазып, ашық айтыңыз: «маған жаман, жанымда бол».',
    'Бұл күйден өтуге болады, көмек бар. Мен маманның орнын баспаймын, бірақ осында болып тұра аламын.'] },
  general: { title: '🚨 Шұғыл көмек керек', call: `${n.unified} нөміріне қоңырау шалыңыз (шұғыл қызметтердің бірыңғай нөмірі, тегін, кез келген телефоннан).`, steps: [
    'Диспетчерге не болғанын және қайда екеніңізді айтыңыз.',
    'Диспетчер рұқсат бермейінше тұтқаны қоймаңыз. Сұрақтарға қысқа жауап беріңіз.',
    'Қауіп төніп тұрса, қауіпсіз әрі адамдар бар жерге барыңыз.'] },
};

const en: Record<EmergencyCategory, Copy> = {
  fire: { title: '🚨 Fire', call: `Call ${n.unified} right now (free, from any phone). Fire service: ${n.fire}.`, steps: [
    'Leave the building at once. Do not collect belongings or go back for them.',
    'Do not use the lift, take the stairs.',
    'If there is smoke, stay low and breathe through a damp cloth. Close the door behind you.',
    'Do not put out electrical equipment with water. Call once you are safe.'] },
  gas: { title: '🚨 Smell of gas', call: `Call ${n.gas} (gas emergency service) or ${n.unified}, preferably from outside.`, steps: [
    'Do not switch lights or devices on or off, do not smoke or strike a match, do not touch sockets.',
    'Open windows and doors, and shut the gas valve if you can do it right away.',
    'Get everyone out and leave yourself. Call from a safe place, not from the gassed flat.'] },
  medical: { title: '🚨 Someone needs urgent help', call: `Call ${n.ambulance} (ambulance) or ${n.unified} right now.`, steps: [
    'Check whether the person responds to your voice and is breathing. If not breathing, tell the dispatcher: they will guide you until the ambulance arrives.',
    'If they are unconscious but breathing, roll them onto their side and keep watching their breathing.',
    'Heavy bleeding: press a clean cloth firmly on the wound and keep pressing.',
    'Do not leave the person alone and do not give food or drink.'] },
  crime: { title: '🚨 Threat to your safety', call: `Call ${n.police} (police) or ${n.unified}.`, steps: [
    'Move to a safe place with people or security. At home, lock the door and stay away from it.',
    'Do not argue with the attacker. If it is safe, hand over belongings: your life matters more.',
    'If you cannot speak, call and stay on the line: the dispatcher can hear what is around you.',
    'Remember what the person looks like and which way they went.'] },
  accident: { title: '🚨 Accident', call: `Call ${n.unified} (ambulance ${n.ambulance}, police ${n.police}).`, steps: [
    'Turn on the hazard lights. If it is safe, get out and move behind the barrier or to the roadside.',
    'Do not move injured people unless there is a fire or traffic danger.',
    'Tell the dispatcher: exact place, how many vehicles and injured, whether anyone is unconscious.'] },
  lostChild: { title: '🚨 A child is missing', call: `Call ${n.police} (police) or ${n.unified} straight away, do not wait.`, steps: [
    'Give the age, clothes, where and when you last saw the child, and have a photo ready.',
    'Ask security or staff of the place to close the exits and make an announcement.',
    'Leave someone where the child was last seen and ask people close to you to search nearby.'] },
  selfHarm: { title: 'I am so sorry it is this hard right now. You are not alone, and it is good that you wrote about it.',
    call: `If there is a risk you could hurt yourself right now, call ${n.unified}.\n`
      + `You can talk to a psychologist at ${n.familySupport} (state contact center, around the clock, Kazakh and Russian). If you are under 18, there is the ${n.youthHelpline} helpline (anonymous, around the clock).`, steps: [
    'Move away from anything you could harm yourself with (pills, sharp objects), or go where there are people.',
    'Call or message someone you trust and say it plainly: "I feel awful, please stay with me".',
    'This feeling can pass, and help exists. I am not a replacement for a professional, but I can stay here with you.'] },
  general: { title: '🚨 Urgent help needed', call: `Call ${n.unified} (the unified emergency number, free, from any phone).`, steps: [
    'Tell the dispatcher what happened and where you are.',
    'Do not hang up until the dispatcher says so. Answer questions briefly.',
    'If you are in danger, move somewhere safer with people around.'] },
};

const copy = { ru, kk, en } as const;

const frame = {
  ru: {
    cannot: `brAIn не может позвонить в ${n.unified} за вас и никого не вызвал. Позвоните сами.`,
    describe: 'Опишите коротко, что происходит: подскажу, что делать до приезда помощи.',
    locationPrivate: 'Нажмите «📍 Отправить геолокацию»: я подготовлю координаты и подсказку, что сказать диспетчеру.',
    locationGroup: 'В группе я геолокацию не прошу: назовите диспетчеру адрес и ориентиры.',
    button: '📍 Отправить геолокацию',
  },
  kk: {
    cannot: `brAIn сіздің орныңызға ${n.unified} нөміріне қоңырау шала алмайды және ешкімді шақырмады. Өзіңіз қоңырау шалыңыз.`,
    describe: 'Не болып жатқанын қысқаша жазыңыз: көмек келгенше не істеу керегін айтамын.',
    locationPrivate: '«📍 Геолокацияны жіберу» түймесін басыңыз: мен координаттарды және диспетчерге не айту керегін дайындаймын.',
    locationGroup: 'Топта геолокация сұрамаймын: диспетчерге мекенжайды және бағдарларды айтыңыз.',
    button: '📍 Геолокацияны жіберу',
  },
  en: {
    cannot: `brAIn cannot call ${n.unified} for you and has not called anyone. Please call yourself.`,
    describe: 'Tell me briefly what is happening and I will suggest what to do until help arrives.',
    locationPrivate: 'Tap "📍 Share location" and I will prepare your coordinates and what to say to the dispatcher.',
    locationGroup: 'I do not ask for location in a group: tell the dispatcher the address and landmarks.',
    button: '📍 Share location',
  },
} as const;

export interface EmergencyReplyText { text: string; locationButton?: string }

/** The full emergency reply. The location button is offered only in a private chat. */
export function emergencyReply(category: EmergencyCategory, language: EmergencyLanguage, options: { privateChat: boolean }): EmergencyReplyText {
  const c = copy[language][category];
  const f = frame[language];
  const parts = [c.title, '', c.call, '', ...c.steps.map((step) => `• ${step}`), '', f.cannot,
    options.privateChat ? f.locationPrivate : f.locationGroup];
  if (category === 'general') parts.push(f.describe);
  return { text: parts.join('\n'), ...(options.privateChat ? { locationButton: f.button } : {}) };
}

const weakLines = {
  ru: `🚨 Если это сейчас опасно, позвоните ${n.unified} (пожарные ${n.fire}, полиция ${n.police}, скорая ${n.ambulance}, газ ${n.gas}). brAIn сам никуда не звонит.`,
  kk: `🚨 Егер қазір қауіпті болса, ${n.unified} нөміріне қоңырау шалыңыз (өрт сөндіру ${n.fire}, полиция ${n.police}, жедел жәрдем ${n.ambulance}, газ ${n.gas}). brAIn өзі ешқайда қоңырау шалмайды.`,
  en: `🚨 If this is dangerous right now, call ${n.unified} (fire ${n.fire}, police ${n.police}, ambulance ${n.ambulance}, gas ${n.gas}). brAIn does not call anyone itself.`,
} as const;
const weakSelfHarmLines = {
  ru: `Если вам тяжело или есть мысли навредить себе, вы не одни: при опасности звоните ${n.unified}, поговорить можно по ${n.familySupport} (подросткам ${n.youthHelpline}).`,
  kk: `Егер сізге ауыр болса немесе өзіңізге зиян келтіру ойы болса, сіз жалғыз емессіз: қауіп болса ${n.unified}, сөйлесу үшін ${n.familySupport} (жасөспірімдерге ${n.youthHelpline}).`,
  en: `If things feel heavy or you have thoughts of hurting yourself, you are not alone: in danger call ${n.unified}, to talk call ${n.familySupport} (for young people ${n.youthHelpline}).`,
} as const;

/** One short line appended to a normal reply when the emergency context is unclear. */
export function emergencyWeakLine(category: EmergencyCategory | undefined, language: EmergencyLanguage): string {
  return category === 'selfHarm' ? weakSelfHarmLines[language] : weakLines[language];
}

export const emergencyLocationButton = (language: EmergencyLanguage): string => frame[language].button;

const script = {
  ru: ['Что сказать диспетчеру по номеру ' + n.unified + ':', '1. Что случилось.', '2. Где вы: адрес, подъезд, этаж, ориентиры (координаты выше, если адреса нет).',
    '3. Сколько человек пострадали или в опасности.', '4. Кто без сознания, есть ли сильное кровотечение.', '5. Ваше имя и номер телефона, чтобы вам могли перезвонить.',
    'Не вешайте трубку, пока диспетчер не разрешит.'],
  kk: ['Диспетчерге ' + n.unified + ' нөмірінде не айту керек:', '1. Не болды.', '2. Қайдасыз: мекенжай, подъезд, қабат, бағдарлар (мекенжай болмаса, жоғарыдағы координаттар).',
    '3. Қанша адам зардап шекті немесе қауіп астында.', '4. Кім есінен танды, қатты қан кетіп жатыр ма.', '5. Атыңыз және телефон нөміріңіз, сізге қайта қоңырау шалу үшін.',
    'Диспетчер рұқсат бермейінше тұтқаны қоймаңыз.'],
  en: ['What to tell the dispatcher at ' + n.unified + ':', '1. What happened.', '2. Where you are: address, entrance, floor, landmarks (the coordinates above if there is no address).',
    '3. How many people are hurt or in danger.', '4. Who is unconscious, whether there is heavy bleeding.', '5. Your name and phone number so they can call you back.',
    'Do not hang up until the dispatcher says so.'],
} as const;

const locationTitle = { ru: '📍 Ваше местоположение', kk: '📍 Орналасқан жеріңіз', en: '📍 Your location' } as const;
const locationShare = {
  ru: 'Эту ссылку можно переслать близким. Назовите диспетчеру адрес или ориентиры; координаты нужны, если адреса нет.',
  kk: 'Бұл сілтемені жақындарыңызға жіберуге болады. Диспетчерге мекенжайды немесе бағдарды айтыңыз; мекенжай болмаса, координаттарды айтыңыз.',
  en: 'You can forward this link to people close to you. Give the dispatcher the address or landmarks; use the coordinates if there is no address.',
} as const;
const locationCannot = {
  ru: `Я ничего не вызвал и не вызову: позвоните ${n.unified} сами.`,
  kk: `Мен ешкімді шақырған жоқпын және шақырмаймын: ${n.unified} нөміріне өзіңіз қоңырау шалыңыз.`,
  en: `I have not called anyone and cannot: please call ${n.unified} yourself.`,
} as const;

/** The location reply, or null when the coordinates are not valid. The coordinates are only formatted, never stored or logged. */
export function emergencyLocationReply(latitude: number, longitude: number, language: EmergencyLanguage, accuracyMeters?: number): string | null {
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return null;
  const lat = latitude.toFixed(5);
  const lon = longitude.toFixed(5);
  const accuracy = accuracyMeters !== undefined && Number.isFinite(accuracyMeters) && accuracyMeters > 0
    ? { ru: `Точность: около ${Math.round(accuracyMeters)} м`, kk: `Дәлдігі: шамамен ${Math.round(accuracyMeters)} м`, en: `Accuracy: about ${Math.round(accuracyMeters)} m` }[language] : undefined;
  return [locationTitle[language], `${lat}, ${lon}`, ...(accuracy ? [accuracy] : []),
    `Google Maps: https://www.google.com/maps?q=${lat},${lon}`, `2GIS: https://2gis.kz/?m=${lon},${lat}/17`, '',
    locationShare[language], '', ...script[language], '', locationCannot[language]].join('\n');
}
