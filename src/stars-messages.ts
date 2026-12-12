export type StarsLanguage = 'en' | 'ru' | 'kk';

const contact = '@code_enjoyer';

export interface StarsCopy {
  locale: string;
  invoiceTitle: string;
  invoiceLabel: string;
  invoiceDescription: (days: number) => string;
  payButton: (price: number) => string;
  renewButton: (price: number) => string;
  /** Sent right before the invoice, so the buyer sees the terms before paying. */
  beforeInvoice: (price: number, days: number, termsUrl: string | null) => string;
  alreadyOpen: string;
  paidUntilNote: (date: string) => string;
  success: (date: string) => string;
  successPermanent: string;
  renewalOffer: (date: string, price: number) => string;
  rejectUnknown: string;
  rejectExpired: string;
  rejectPaid: string;
  rejectOther: string;
  paysupport: (code: string) => string;
  terms: (days: number, price: number, termsUrl: string | null) => string;
}

const en: StarsCopy = {
  locale: 'en-GB',
  invoiceTitle: 'brAIn access',
  invoiceLabel: 'brAIn access',
  invoiceDescription: (days) => `${days} days of brAIn: notes, tasks, reminders and calendar help. Terms: /terms`,
  payButton: (price) => `Pay for access — ${price} ⭐`,
  renewButton: (price) => `Renew — ${price} ⭐`,
  beforeInvoice: (price, days, termsUrl) => `Access is ${price} ⭐ for ${days} days, paid inside Telegram. `
    + `By paying you accept the terms${termsUrl ? `: ${termsUrl}` : ' (send /terms)'}. If something goes wrong, send /paysupport.`,
  alreadyOpen: 'Your access has no end date, so there is nothing to pay. Just write to me.',
  paidUntilNote: (date) => `Your access is open until ${date}. Paying now adds 30 days after that date, nothing is lost.`,
  success: (date) => `Done, your access is open until ${date}. Write or talk to me the way you would to a friend, and I’ll take it from there.`,
  successPermanent: 'Thank you, the payment went through. Your access has no end date, so I’ve kept it as it is. If you paid by mistake, send /paysupport.',
  renewalOffer: (date, price) => `Your brAIn access ends on ${date}. To keep going without a break, you can renew for ${price} ⭐. The days you have left are kept.`,
  rejectUnknown: 'I couldn’t recognise this invoice. No Stars were taken. Send /buy to get a fresh one.',
  rejectExpired: 'This invoice has expired. No Stars were taken. Send /buy to get a fresh one.',
  rejectPaid: 'This invoice was already paid. If your access is not open, send /paysupport.',
  rejectOther: 'I couldn’t confirm this payment. No Stars were taken. Send /buy to try again.',
  paysupport: (code) => 'Payments go through Telegram Stars. If you paid and access did not open, or you want a refund, '
    + `message the founder, Daniyal, on Telegram at ${contact} and send this code: ${code}. Add the payment details from the Telegram receipt if you have them. `
    + 'Please note that Telegram support cannot help with purchases made in bots, only we can.',
  terms: (days, price, termsUrl) => `Terms: a ${days}-day pass costs ${price} ⭐ and opens brAIn access for that time. `
    + 'It does not renew by itself. Refunds are decided by the founder through /paysupport. '
    + (termsUrl ? `Full terms: ${termsUrl}` : `Full terms: ask ${contact}.`),
};

const ru: StarsCopy = {
  locale: 'ru-RU',
  invoiceTitle: 'Доступ к brAIn',
  invoiceLabel: 'Доступ к brAIn',
  invoiceDescription: (days) => `${days} дней brAIn: заметки, задачи, напоминания и помощь с календарём. Условия: /terms`,
  payButton: (price) => `Оплатить доступ — ${price} ⭐`,
  renewButton: (price) => `Продлить — ${price} ⭐`,
  beforeInvoice: (price, days, termsUrl) => `Доступ стоит ${price} ⭐ на ${days} дней, оплата прямо в Telegram. `
    + `Оплачивая, вы принимаете условия${termsUrl ? `: ${termsUrl}` : ' (отправьте /terms)'}. Если что-то пойдёт не так, напишите /paysupport.`,
  alreadyOpen: 'У вас доступ без срока, платить не нужно. Просто пишите мне.',
  paidUntilNote: (date) => `Ваш доступ открыт до ${date}. Если оплатить сейчас, 30 дней добавятся после этой даты, ничего не потеряется.`,
  success: (date) => `Готово, доступ открыт до ${date}. Пишите или наговаривайте мне, как другу, а дальше я всё возьму на себя.`,
  successPermanent: 'Спасибо, платёж прошёл. У вас доступ без срока, поэтому я оставил его как есть. Если оплатили по ошибке, напишите /paysupport.',
  renewalOffer: (date, price) => `Доступ к brAIn заканчивается ${date}. Чтобы не прерываться, можно продлить за ${price} ⭐. Оставшиеся дни сохранятся.`,
  rejectUnknown: 'Не узнаю этот счёт. Звёзды не списаны. Отправьте /buy, чтобы получить новый.',
  rejectExpired: 'Срок этого счёта истёк. Звёзды не списаны. Отправьте /buy, чтобы получить новый.',
  rejectPaid: 'Этот счёт уже оплачен. Если доступ не открылся, напишите /paysupport.',
  rejectOther: 'Не получилось подтвердить платёж. Звёзды не списаны. Отправьте /buy и попробуйте снова.',
  paysupport: (code) => 'Оплата идёт через Telegram Stars. Если вы заплатили, а доступ не открылся, или нужен возврат, '
    + `напишите основателю, Даниялу, в Telegram ${contact} и пришлите код: ${code}. Приложите данные платежа из чека Telegram, если они есть. `
    + 'Обратите внимание: поддержка Telegram не помогает с покупками в ботах, помочь можем только мы.',
  terms: (days, price, termsUrl) => `Условия: пропуск на ${days} дней стоит ${price} ⭐ и открывает доступ к brAIn на этот срок. `
    + 'Он не продлевается сам. Возврат решает основатель через /paysupport. '
    + (termsUrl ? `Полные условия: ${termsUrl}` : `Полные условия: спросите ${contact}.`),
};

const kk: StarsCopy = {
  locale: 'kk-KZ',
  invoiceTitle: 'brAIn қолжетімділігі',
  invoiceLabel: 'brAIn қолжетімділігі',
  invoiceDescription: (days) => `brAIn ${days} күн: жазбалар, тапсырмалар, еске салғыштар және күнтізбе көмегі. Шарттар: /terms`,
  payButton: (price) => `Қолжетімділікке төлеу — ${price} ⭐`,
  renewButton: (price) => `Ұзарту — ${price} ⭐`,
  beforeInvoice: (price, days, termsUrl) => `Қолжетімділік ${days} күнге ${price} ⭐ тұрады, төлем Telegram ішінде өтеді. `
    + `Төлеу арқылы шарттармен келісесіз${termsUrl ? `: ${termsUrl}` : ' (/terms жіберіңіз)'}. Бір нәрсе дұрыс болмаса, /paysupport жазыңыз.`,
  alreadyOpen: 'Сіздің қолжетімділігіңіздің мерзімі жоқ, төлеудің қажеті жоқ. Жай жазыңыз.',
  paidUntilNote: (date) => `Қолжетімділігіңіз ${date} дейін ашық. Қазір төлесеңіз, 30 күн сол күннен кейін қосылады, ештеңе жоғалмайды.`,
  success: (date) => `Дайын, қолжетімділік ${date} дейін ашық. Маған досыңызға жазғандай жазыңыз немесе дауыспен айтыңыз, қалғанын өзім алам.`,
  successPermanent: 'Рахмет, төлем өтті. Қолжетімділігіңіздің мерзімі жоқ, сондықтан оны өзгертпедім. Қателесіп төлесеңіз, /paysupport жазыңыз.',
  renewalOffer: (date, price) => `brAIn қолжетімділігі ${date} аяқталады. Үзіліссіз жалғастыру үшін ${price} ⭐ төлеп ұзартуға болады. Қалған күндер сақталады.`,
  rejectUnknown: 'Бұл шотты танымадым. Жұлдыздар алынбады. Жаңасын алу үшін /buy жіберіңіз.',
  rejectExpired: 'Бұл шоттың мерзімі өтті. Жұлдыздар алынбады. Жаңасын алу үшін /buy жіберіңіз.',
  rejectPaid: 'Бұл шот бұрын төленген. Қолжетімділік ашылмаса, /paysupport жазыңыз.',
  rejectOther: 'Төлемді растай алмадым. Жұлдыздар алынбады. /buy жіберіп, қайталап көріңіз.',
  paysupport: (code) => 'Төлем Telegram Stars арқылы өтеді. Төлеп, бірақ қолжетімділік ашылмаса немесе ақшаны қайтару керек болса, '
    + `негізін қалаушы Даниялға Telegram-да ${contact} жазып, мына кодты жіберіңіз: ${code}. Telegram чегіндегі төлем деректерін қоса жіберіңіз. `
    + 'Ескеріңіз: Telegram қолдауы боттағы сатып алуларға көмектеспейді, тек біз көмектесе аламыз.',
  terms: (days, price, termsUrl) => `Шарттар: ${days} күндік рұқсат ${price} ⭐ тұрады және сол мерзімге brAIn қолжетімділігін ашады. `
    + 'Ол өздігінен ұзармайды. Ақшаны қайтаруды негізін қалаушы /paysupport арқылы шешеді. '
    + (termsUrl ? `Толық шарттар: ${termsUrl}` : `Толық шарттар: ${contact} сұраңыз.`),
};

const copies: Record<StarsLanguage, StarsCopy> = { en, ru, kk };

/** Russian unless Telegram or the profile reports another supported language, as for the guest welcome. */
export function starsCopy(language?: StarsLanguage): StarsCopy {
  return copies[language ?? 'ru'];
}

export function languageFromTelegram(code: unknown): StarsLanguage | undefined {
  if (typeof code !== 'string') return undefined;
  const primary = code.toLowerCase().split('-')[0];
  return primary === 'en' || primary === 'ru' || primary === 'kk' ? primary : undefined;
}

export function formatPassEnd(date: Date, language?: StarsLanguage, timeZone = 'Asia/Almaty'): string {
  return new Intl.DateTimeFormat(starsCopy(language).locale, { day: 'numeric', month: 'long', year: 'numeric', timeZone }).format(date);
}
