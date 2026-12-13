/**
 * Deterministic safety net for emergency messages (RU / KK / EN). It runs before the planner, so it works when Gemini
 * is down or rate limited. It never calls a network and never stores the text.
 *
 *   strong  the author describes a danger happening now: brAIn answers with emergency help instead of the normal flow.
 *   weak    an emergency word in an unclear context (past tense, a question about what to do, a joke, a task or a note):
 *           the normal reply stays and one short emergency line is appended.
 *   none    anything else, including obvious non-emergencies ("fire show at the event", "пожарь курицу").
 */

export type EmergencyCategory = 'fire' | 'gas' | 'medical' | 'crime' | 'accident' | 'lostChild' | 'selfHarm' | 'general';
export type EmergencyLanguage = 'ru' | 'kk' | 'en';
export type EmergencyLevel = 'strong' | 'weak' | 'none';
export interface EmergencyMatch { level: EmergencyLevel; category?: EmergencyCategory }

const L = '(?<![\\p{L}\\p{N}])';
const R = '(?![\\p{L}\\p{N}])';

/**
 * Builds a Unicode regex from a source written in "collapsed" form: doubled letters are removed from the source the same
 * way normalize() removes them from the text, so "ааа" typos still match. Word starts and ends use letter lookarounds.
 */
function rx(source: string): RegExp {
  return new RegExp(source.replace(/\\p\{[A-Za-z]+\}|\\[A-Za-z]|(\p{L})\1+/gu, (match, letter: string | undefined) => letter ? letter : match)
    .replaceAll('<L>', L).replaceAll('<R>', R), 'u');
}

/** Lowercase, ё→е, punctuation to spaces, runs of one letter collapsed to a single letter (пожааар → пожар). */
export function normalizeEmergencyText(text: string): string {
  return text.normalize('NFKC').toLowerCase().replaceAll('ё', 'е').replaceAll('’', "'")
    .replace(/[^\p{L}\p{N}']+/gu, ' ').replace(/(\p{L})\1+/gu, '$1').replace(/\s+/gu, ' ').trim();
}

// Obvious non-emergency context: tasks, notes, calendar, courses, entertainment, cooking, work deadlines.
const nonEmergencyContext = rx(
  '<L>(?:срок\\p{L}*|напомни\\p{L}*|добав\\p{L}+|созда\\p{L}+|запиш\\p{L}+|сохран\\p{L}+|замет\\p{L}+|задач\\p{L}*|таск\\p{L}*|встреч\\p{L}*|событи\\p{L}+|'
  + 'календар\\p{L}*|перенес\\p{L}*|отмен\\p{L}+|удал\\p{L}+|убе[йи]\\p{L}*|тренинг\\p{L}*|курс\\p{L}*|урок\\p{L}*|лекци\\p{L}+|семинар\\p{L}*|'
  + 'вебинар\\p{L}*|инструктаж\\p{L}*|учени\\p{L}+|занят\\p{L}+|презентаци\\p{L}+|конференци\\p{L}+|фильм\\p{L}*|сериал\\p{L}*|игр\\p{L}+|шоу|'
  + 'концерт\\p{L}*|фестивал\\p{L}+|рецепт\\p{L}*|приготов\\p{L}+|отчет\\p{L}*|дедлайн\\p{L}*|проект\\p{L}*|безопасност\\p{L}+|'
  + 'remind\\p{L}*|add|create|schedule\\p{L}*|task\\p{L}*|meeting\\p{L}*|event\\p{L}*|calendar|notes?|save|training|course\\p{L}*|lesson\\p{L}*|'
  + 'lecture\\p{L}*|workshop\\p{L}*|webinar\\p{L}*|seminar\\p{L}*|drill\\p{L}*|show|concert\\p{L}*|festival\\p{L}*|movie\\p{L}*|film\\p{L}*|'
  + 'game\\p{L}*|recipe\\p{L}*|cook\\p{L}*|report\\p{L}*|deadline\\p{L}*|project\\p{L}*|safety|'
  + 'еске|тапсырма\\p{L}*|кездесу\\p{L}*|жазба\\p{L}*|ескертпе\\p{L}*|сабақ\\p{L}*|жоспар\\p{L}*|ойын\\p{L}*|рецепт\\p{L}*|қауіпсіздік\\p{L}*|тренинг\\p{L}*)<R>',
);
// A question about what to do, a hypothetical, or something that already happened: an unclear context.
const unclearContext = rx(
  '<L>(?:как|при|в случае|на случай|план\\p{L}*|эвакуаци\\p{L}+|что делать|куда звонить|номер\\p{L}*|телефон\\p{L}*|инструкци\\p{L}+|правил\\p{L}+|если|вдруг|вчера|новост\\p{L}+|снил\\p{L}+|приснил\\p{L}+|во сне|'
  + 'шутк\\p{L}+|шучу|ахах\\p{L}*|хаха\\p{L}*|лол|how|what to do|what if|if|yesterday|last night|dream\\p{L}*|news|joke|jk|lol|haha\\p{L}*|'
  + 'қалай|егер|нөмір\\p{L}*|кеше|түсімде|жаңалық\\p{L}*|әзіл\\p{L}*)<R>',
);
// Words that show the danger is happening now and override an unclear context.
const imminent = rx('<L>(?:помогите|спасите|срочно|urgent\\p{L}*|help|asap|sos|тез|памагите)<R>');

type Pattern = readonly [EmergencyCategory, RegExp];
const strongPatterns: readonly Pattern[] = [
  // ---- fire
  ['fire', rx('<L>(?:пожар(?:а|у|е|ом|ы|ов)?|возгорани\\p{L}*|задымлени\\p{L}*|горим|загорел\\p{L}*|пожарн\\p{L}* (?:машин\\p{L}*|служб\\p{L}*|расчет)|вызов\\p{L}* пожарн\\p{L}*)<R>')],
  ['fire', rx('<L>горит (?:дом|квартира|гараж|машина|авто|подъезд|магазин|лес|трава|склад|кухня|комната|крыша|проводка|розетка|плита|телевизор|ноутбук|зарядка|сосед\\p{L}*|все)<R>')],
  ['fire', rx('<L>(?:дом|квартира|гараж|машина|авто|подъезд|склад|кухня|крыша|проводка|сосед\\p{L}*) (?:горит|горят|загорел\\p{L}*)<R>')],
  ['fire', rx('<L>(?:дым|огонь|пламя) (?:идет|валит|в доме|в квартире|в подъезде|в комнате|на кухне|из квартир\\p{L}*|из под двери)<R>')],
  ['fire', rx('<L>(?:пахнет|запах) (?:гарью|дымом|горелым|гари|дыма)<R>')],
  ['fire', rx('<L>(?:(?:house|building|apartment|flat|car|kitchen|room|office|school|forest|roof|it|something|everything) (?:is |are )?on fire|there(?:\'s| is) (?:a )?(?:fire|smoke)|(?:we|i) (?:have|got) (?:a )?fire|(?:i|we) (?:smell|see) smoke|smoke (?:in|from|coming)|fire (?:in|at|on) (?:my|the|our|this)|call (?:the )?fire (?:department|brigade|service)|(?:my|our) (?:house|home|flat|apartment) is burning)<R>')],
  ['fire', rx('^(?:fire ?)+$')],
  ['fire', rx('<L>(?:өрт (?:шық\\p{L}*|бол\\p{L}*|бар|жатыр\\p{L}*)|өртеніп\\p{L}*|түтін (?:шығ\\p{L}*|иіс\\p{L}*)|өрт сөндірушілер\\p{L}*)<R>')],
  ['fire', rx('^(?:өрт ?)+$')],
  // ---- gas
  ['gas', rx('<L>(?:пахнет газом|газ пахнет|запах газа|утечк\\p{L}+ газа|газ (?:утекает|шипит|травит)|чувствую газ|воняет газом|газ в квартире)<R>')],
  ['gas', rx('<L>(?:smell(?:s)? (?:of )?gas|gas leak\\p{L}*|gas smell|leaking gas|gas is leaking)<R>')],
  ['gas', rx('<L>(?:газ иіс\\p{L}*|газ ағ\\p{L}*|газ шығ\\p{L}*)<R>')],
  // ---- medical
  ['medical', rx('<L>(?:без сознания|потерял\\p{L}* сознание|упал\\p{L}* в обморок|в обморок\\p{L}*|не дышит|не дышу|не дышат|не приходит в себя|не просыпается|не реагирует|судорог\\p{L}*|остановилось сердце|остановка сердца|истекает кровью|сильное кровотечение|сильно кровоточит|много крови|задыхаюсь|задыхается|подавил\\p{L}+|тонет|тону|утонул\\p{L}*|ударило током|передозировк\\p{L}*|отравил\\p{L}+ (?:таблетк\\p{L}*|угарн\\p{L}*))<R>')],
  ['medical', rx('<L>(?:нужна скорая|вызов\\p{L}* скорую|вызови скорую|срочно скорую|позвон\\p{L}* в скорую|скорую помощь (?:срочно|пожалуйста|сюда))<R>')],
  ['medical', rx('<L>(?:у (?:меня|него|нее|папы|мамы|отца|мужа|жены|бабушки|дедушки|ребенка)|кажется|похоже) (?:\\p{L}+ )?(?:инфаркт|инсульт|сердечный приступ|приступ)<R>')],
  ['medical', rx('<L>(?:я |мне |ему |ей |человеку |ребенку )?(?:очень |совсем |резко |вдруг )?(?:плохо с сердцем|плохо дышать|трудно дышать|тяжело дышать|не могу дышать)<R>')],
  ['medical', rx('<L>(?:unconscious|not breathing|(?:he|she|they|i) (?:is |are |am )?(?:can\'t|cannot|cant) breathe|passed out|choking|(?:having|had) (?:a )?(?:heart attack|stroke|seizure)|bleeding (?:badly|heavily|a lot|out)|overdos\\p{L}*|drowning|(?:call|need|get) (?:an |the )?ambulance)<R>')],
  ['medical', rx('<L>(?:есінен тан\\p{L}*|естен тан\\p{L}*|тыныс ал\\p{L}* жатыр\\p{L}*|тыныс алмай\\p{L}*|тынысы жоқ|жедел жәрдем (?:керек|шақыр\\p{L}*)|қан кет\\p{L}*|қан ағ\\p{L}*|булығ\\p{L}*|суға бат\\p{L}*|құрысу\\p{L}*|сана\\p{L}* жоқ)<R>')],
  // ---- crime
  ['crime', rx('<L>(?:на меня напал\\p{L}*|меня (?:бьют|бьет|избивают|избил\\p{L}*|душат|душит|ограбил\\p{L}*|грабят|преследуют|преследует)|бьет меня|избивает меня|хотят (?:меня )?убить|убьет меня|убьют меня|угрожает (?:мне )?(?:убить|ножом|пистолетом)|грозит (?:мне )?(?:ножом|убить)|с ножом|с пистолетом|ломятся в (?:дверь|квартиру|дом)|взламыва\\p{L}+ (?:дверь|квартиру)|за мной (?:следят|идут|гонятся|бегут)|изнасилова\\p{L}*|домогается|похитил\\p{L}*|стрельба|стреляют|теракт\\p{L}*|заложник\\p{L}*|(?:муж|парень|отец|отчим|бывший) (?:меня )?(?:бьет|избивает|угрожает))<R>')],
  ['crime', rx('<L>(?:вызов\\p{L}* полицию|позвон\\p{L}* в полицию|нужна полиция|вызови полицию|в доме (?:кто то|посторонний|чужой|вор\\p{L}*)|вор\\p{L}* (?:в доме|в квартире|лезут)|грабител\\p{L}*)<R>')],
  ['crime', rx('<L>(?:(?:i am|i\'m|we are|being) (?:being )?(?:attacked|followed|chased|robbed|beaten|stalked)|attacked me|someone (?:is )?(?:following|chasing) me|(?:he|she|they) (?:is |are )?(?:hitting|beating|threatening) (?:me|us)|(?:has|with) a (?:knife|gun)|break(?:ing)? in|(?:someone|somebody) broke in|call (?:the )?police|(?:domestic|sexual) (?:abuse|violence|assault)|kidnap\\p{L}*|shots fired|gunman|active shooter|bomb threat)<R>')],
  ['crime', rx('<L>(?:шабуыл жаса\\p{L}*|ұрып жатыр\\p{L}*|мені ұр\\p{L}*|өлтіргісі келеді|өлтіреді|пышақ\\p{L}*|тонад\\p{L}*|тонап\\p{L}*|мені қу\\p{L}*|полиция шақыр\\p{L}*|зорла\\p{L}*|ұрылар\\p{L}*)<R>')],
  // ---- road accident
  ['accident', rx('<L>(?:попал\\p{L}* в (?:аварию|дтп)|дтп|авария на (?:дороге|трассе|шоссе)|(?:произошла|случилась) авария на (?:дороге|трассе)|столкнул\\p{L}+ (?:машин\\p{L}*|авто\\p{L}*|автомобил\\p{L}*)|сбил\\p{L}* (?:человека|пешехода|ребенка|меня|его|ее)|сбила (?:машина|меня|его|ее)|перевернул\\p{L}+ на машине|разбил\\p{L}* машину)<R>')],
  ['accident', rx('<L>(?:car (?:crash|accident)|(?:i|we) (?:crashed|got in an accident|were in an accident|had an accident)|hit by a (?:car|truck|bus)|(?:there\'s|there is) been an accident)<R>')],
  ['accident', rx('<L>(?:жол апаты|апатқа ұшыра\\p{L}*|көлік соқт\\p{L}*|көлік қағ\\p{L}*|қағып кет\\p{L}*)<R>')],
  // ---- lost child
  ['lostChild', rx('<L>(?:потерял\\p{L}* (?:ребенок|ребенка|сын|сына|дочь|дочку|малыш\\p{L}*)|(?:ребенок|сын|дочь|дочка|малыш) (?:потерял\\p{L}*|пропал\\p{L}*|потеряла|пропала)|пропал\\p{L}* (?:ребенок|сын|дочь|дочка|малыш)|не могу найти (?:ребенка|сына|дочь|дочку|малыша)|не нахожу (?:ребенка|сына|дочь|дочку|малыша)|ребенок один на улице)<R>')],
  ['lostChild', rx('<L>(?:(?:my |our )?(?:child|kid|son|daughter|baby|toddler) (?:is |has |went |got )?(?:missing|lost|disappeared)|lost my (?:child|kid|son|daughter)|can\'t find my (?:child|kid|son|daughter|baby))<R>')],
  ['lostChild', rx('<L>(?:бала жоғал\\p{L}*|баламды таба алма\\p{L}*|ұлым жоғал\\p{L}*|қызым жоғал\\p{L}*|бала адасып\\p{L}*|бала адасты)<R>')],
  // ---- self harm
  ['selfHarm', rx('<L>(?:хочу умереть|не хочу жить|жить не хочу|покончить с собой|покончу с собой|убить себя|убью себя|суицид\\p{L}*|самоубийств\\p{L}*|вскрыть вены|вскрою вены|повеситься|повешусь|наглотал\\p{L}* таблеток|не вижу смысла жить|лучше бы меня не было|причинить себе вред|режу себя|порезал\\p{L}* себя|устал\\p{L}* жить|мысли о смерти|хочу исчезнуть навсегда|хочу покончить)<R>')],
  ['selfHarm', rx('<L>(?:want to die|wanna die|kill myself|end my life|end it all|suicid\\p{L}*|(?:don\'t|do not|dont) want to (?:live|be alive)|hurt myself|cut myself|better off (?:dead|without me)|no reason to live)<R>')],
  ['selfHarm', rx('<L>(?:өлгім келеді|өмір сүргім келмейді|өмір сүргім келмей\\p{L}*|өзімді өлтір\\p{L}*|өз өзіме қол жұмса\\p{L}*|өзіме зиян\\p{L}*|суицид\\p{L}*|өмірден түңіл\\p{L}*|өлгім келіп)<R>')],
  // ---- general call for help
  ['general', rx('<L>(?:спасите|на помощь|sos|құтқарыңд\\p{L}*|құтқарыңыз\\p{L}*|жәрдем керек|this is an emergency|(?:i am|i\'m|we are|we\'re) in danger|someone help|i need help (?:now|urgently|immediately)|мне нужна помощь срочно|срочно нужна помощь|мне угрожает опасность|я в опасности)<R>')],
];

/** Slang and typo spellings are folded by normalizeEmergencyText; these extra spellings are checked on the normalized text. */
const typoPatterns: readonly Pattern[] = [
  ['general', rx('<L>(?:памагит\\p{L}*|помагит\\p{L}*|пмогите|памогите)<R>')],
  ['fire', rx('<L>(?:пажар\\p{L}*|гарим)<R>')],
];

// Messages made only of these words ("помогите", "помогите пожалуйста", "please help") are a call for help.
const bareHelp = rx('^(?:(?:помогите|памагите|кто нибудь|пожалуйста|мне|нам|срочно|скорее|help me|help us|please help|help|please|someone|anyone|urgent|now|көмектесіңіздер|көмектесіңізші|көмектесіңіз|өтінемін|маған|бізге|тез) ?)+$');
const bareHelpCore = rx('<L>(?:помогите|памагите|help me|help us|please help|someone help|көмектесіңіздер|көмектесіңізші|көмектесіңіз)<R>');
// "help" or "помоги" alone is more often a request for the help menu, so only an exclamation makes it a call for help.
const shoutedHelp = rx('^(?:help|помощь|помоги|көмек)$');
const feelsBad = rx('^(?:(?:мне|нам|ему|ей|ребенку|человеку|очень|совсем|вдруг|резко|сильно|плохо|дурно|нехорошо|хуже|становится|стало|кажется|срочно|пожалуйста|маған|өте|жаман|нашар|қиын|жаным|шығып|барады) ?)+$');
const feelsBadCore = rx('(?:<L>(?:мне|нам|ему|ей|ребенку|человеку) (?:\\p{L}+ )?(?:плохо|дурно)<R>|жаным шығып барады|<L>маған (?:\\p{L}+ )?(?:жаман|нашар)<R>)');

const weakWords = rx(
  '<L>(?:пожар(?:(?!ь)\\p{L})*|горит|горят|дымом|скор\\p{L}+ помощ\\p{L}*|скорую|скорой|полици\\p{L}+|авари\\p{L}+|дтп|взрыв\\p{L}*|суицид\\p{L}*|самоубийств\\p{L}*|'
  + 'кровотечени\\p{L}*|обморок\\p{L}*|инфаркт\\p{L}*|инсульт\\p{L}*|мне плохо|'
  + 'ambulance|police|emergency|bleeding|heart attack|unconscious|'
  + 'өрт\\p{L}*|жедел жәрдем|апат\\p{L}*|қан)<R>',
);
const emergencyNumberOnly = rx('^(?:112|911)$');

/** Classifies one message. Pure and synchronous. */
export function detectEmergency(text: string): EmergencyMatch {
  if (typeof text !== 'string') return { level: 'none' };
  const raw = text.trim();
  if (!raw || raw.length > 1200 || raw.startsWith('/')) return { level: 'none' };
  const normalized = normalizeEmergencyText(raw);
  if (!normalized) return { level: 'none' };
  const words = normalized.split(' ').length;

  if (emergencyNumberOnly.test(normalized)) return { level: 'strong', category: 'general' };
  if (words <= 8 && ((bareHelp.test(normalized) && bareHelpCore.test(normalized))
    || (shoutedHelp.test(normalized) && raw.includes('!')))) return { level: 'strong', category: 'general' };
  if (words <= 8 && feelsBad.test(normalized) && feelsBadCore.test(normalized)) return { level: 'strong', category: 'medical' };

  const context = nonEmergencyContext.test(normalized);
  const unclear = unclearContext.test(normalized);
  const urgent = imminent.test(normalized);
  const hit = [...strongPatterns, ...typoPatterns].find(([, pattern]) => pattern.test(normalized));
  if (hit) {
    // Task, note or calendar wording (or a question, a joke, a dream) makes it likely that the words are data, not a danger.
    if (!urgent && ((context && words > 2) || unclear)) return { level: 'weak', category: hit[0] };
    return { level: 'strong', category: hit[0] };
  }
  if (!context && weakWords.test(normalized)) return { level: 'weak', category: weakCategory(normalized) };
  return { level: 'none' };
}

function weakCategory(normalized: string): EmergencyCategory {
  if (/пожар|горит|горят|дым|fire|smoke|өрт/u.test(normalized)) return 'fire';
  if (/газ/u.test(normalized)) return 'gas';
  if (/скор|ambulance|кров|bleeding|обморок|инфаркт|инсульт|heart|unconscious|жедел|қан/u.test(normalized)) return 'medical';
  if (/полиц|police/u.test(normalized)) return 'crime';
  if (/авари|дтп|crash|апат/u.test(normalized)) return 'accident';
  if (/суицид|самоубий/u.test(normalized)) return 'selfHarm';
  return 'general';
}

/** Reply language: Kazakh letters or words win, then Cyrillic is Russian, Latin is English, otherwise the hint (default Russian). */
export function emergencyLanguage(text: string, hint?: string): EmergencyLanguage {
  const lower = text.toLowerCase();
  if (/[әғқңөұүһі]/u.test(lower) || /(?:көмек|жедел жәрдем|өрт|өлгім|жоғал|есінен|мені)/u.test(lower)) return 'kk';
  const cyrillic = lower.match(/[а-яё]/gu)?.length ?? 0;
  const latin = lower.match(/[a-z]/gu)?.length ?? 0;
  if (cyrillic && cyrillic >= latin) return 'ru';
  if (latin) return 'en';
  const primary = hint?.toLowerCase().split('-')[0];
  return primary === 'kk' || primary === 'en' ? primary : 'ru';
}
