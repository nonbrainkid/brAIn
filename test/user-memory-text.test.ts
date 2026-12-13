import assert from 'node:assert/strict';
import test from 'node:test';
import { addressUser, checkMemoryText, containsSecret, describeMemory, maxMemoryLength, memoryKind, memoryMatchScore,
  parseMemoryRequest, sameMemory } from '../src/user-memory-text.js';

test('recognises explicit memory requests in Russian, English and Kazakh', () => {
  assert.deepEqual(parseMemoryRequest('запомни, что я не работаю по воскресеньям'),
    { kind: 'capture', content: 'я не работаю по воскресеньям', language: 'ru' });
  assert.deepEqual(parseMemoryRequest('remember I prefer meetings after 11'),
    { kind: 'capture', content: 'I prefer meetings after 11', language: 'en' });
  assert.deepEqual(parseMemoryRequest('есіңде сақта, мен жексенбіде жұмыс істемеймін'),
    { kind: 'capture', content: 'мен жексенбіде жұмыс істемеймін', language: 'kk' });
  for (const [text, content] of [
    ['Пожалуйста, запомни: моя дочь Айгерим учится в 3 классе.', 'моя дочь Айгерим учится в 3 классе'],
    ['Запомните обо мне, что я веган', 'я веган'],
    ['Remember that my office is on the 5th floor!', 'my office is on the 5th floor'],
    ['keep in mind: I take calls only after lunch', 'I take calls only after lunch'],
    ['Мен туралы есте сақта: кофе ішпеймін', 'кофе ішпеймін'],
    ['мен таңертең жүгіремін, есіңде сақта', 'мен таңертең жүгіремін'],
  ] as const) {
    assert.equal((parseMemoryRequest(text) as { content?: string })?.content, content, text);
  }
  assert.deepEqual(parseMemoryRequest('запомни это'), { kind: 'capture-empty', language: 'ru' });
  assert.deepEqual(parseMemoryRequest('Remember'), { kind: 'capture-empty', language: 'en' });
});

test('leaves ordinary requests, reminders and other commands to normal routing', () => {
  for (const text of ['remember to buy milk tomorrow', 'Remind me at 9 to call Asan', 'напомни завтра в 9 позвонить',
    'Запомнился вчерашний концерт', 'Добавь задачу купить хлеб', '/note запомни это', '/memoryx', 'what do you remember about Asan?',
    'I don’t work on Sundays', 'забудь', '']) {
    assert.equal(parseMemoryRequest(text), null, text);
  }
});

test('recognises listing, forgetting one item and forgetting everything', () => {
  for (const [text, language] of [['Что ты обо мне помнишь?', 'ru'], ['что ты помнишь обо мне', 'ru'], ['What do you remember about me?', 'en'],
    ['show my memories', 'en'], ['Мен туралы не білесің?', 'kk'], ['мен туралы не есте сақтадың', 'kk']] as const) {
    assert.deepEqual(parseMemoryRequest(text), { kind: 'list', language }, text);
  }
  assert.deepEqual(parseMemoryRequest('/memory'), { kind: 'list' });
  assert.deepEqual(parseMemoryRequest('/memory@brain_bot 8'), { kind: 'list', offset: 8 });
  assert.deepEqual(parseMemoryRequest('забудь, что я не работаю по воскресеньям'),
    { kind: 'forget', query: 'я не работаю по воскресеньям', language: 'ru' });
  assert.deepEqual(parseMemoryRequest('Forget that I prefer meetings after 11.'),
    { kind: 'forget', query: 'I prefer meetings after 11', language: 'en' });
  assert.deepEqual(parseMemoryRequest('мен жексенбіде жұмыс істемеймін дегенді ұмыт'),
    { kind: 'forget', query: 'мен жексенбіде жұмыс істемеймін', language: 'kk' });
  for (const [text, language] of [['Забудь всё обо мне', 'ru'], ['забудь всё, что знаешь обо мне', 'ru'], ['очисти память', 'ru'],
    ['Forget everything about me', 'en'], ['clear my memory', 'en'], ['Мен туралы бәрін ұмыт', 'kk']] as const) {
    assert.deepEqual(parseMemoryRequest(text), { kind: 'forget-all', language }, text);
  }
});

test('refuses passwords, payment identifiers, keys, tokens and one-time codes', () => {
  for (const text of ['мой пароль от почты qwerty123', 'my password is hunter2', 'номер моей карты 4111 1111 1111 1111',
    'card 4111-1111-1111-1111', 'IBAN KZ86125KZT5004100100', 'мой API key sk-proj-AbCdEf0123456789XyZ', 'код из смс 482913',
    'the verification code is 5531', 'GitHub token ghp_abcdefghijklmnopqrstuvwxyz0123456789', 'мой ИИН 900101300123',
    'менің құпия сөзім: Almaty2026', 'AKIAABCDEFGHIJKLMNOP', 'bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc',
    'seed phrase: apple banana cherry', 'Zx8Kq2Lm9Np4Rt7Vw1Yb3Hc6Jd5']) {
    assert.equal(containsSecret(text), true, text);
    assert.deepEqual(checkMemoryText(text), { ok: false, reason: 'secret' }, text);
  }
  for (const text of ['я не работаю по воскресеньям', 'I prefer meetings after 11', 'мой офис в кабинете 305',
    'my phone ends with 1234', 'я люблю токийскую кухню', 'https://example.com/a-very-long-path-without-secrets/abcdefgh',
    'День рождения 12.03.1990']) {
    assert.equal(containsSecret(text), false, text);
  }
});

test('checks length, empty text and invisible characters before storage', () => {
  assert.deepEqual(checkMemoryText('я'.repeat(maxMemoryLength)), { ok: true, text: 'я'.repeat(maxMemoryLength) });
  assert.deepEqual(checkMemoryText('я'.repeat(maxMemoryLength + 1)), { ok: false, reason: 'too-long' });
  assert.deepEqual(checkMemoryText(' ... '), { ok: false, reason: 'empty' });
  assert.deepEqual(checkMemoryText('я люблю​ кофе'), { ok: false, reason: 'invalid' });
  assert.deepEqual(checkMemoryText('я люблю\u0007 кофе'), { ok: false, reason: 'invalid' });
  assert.deepEqual(checkMemoryText('  я люблю кофе.  '), { ok: true, text: 'я люблю кофе' });
});

test('says a remembered first-person fact back to the user, or quotes it when unsure', () => {
  assert.equal(describeMemory('я не работаю по воскресеньям'), 'вы не работаете по воскресеньям');
  assert.equal(describeMemory('не работаю по воскресеньям'), 'вы не работаете по воскресеньям');
  assert.equal(describeMemory('I prefer meetings after 11'), 'you prefer meetings after 11');
  assert.equal(describeMemory('I prefer meetings after 11', { capitalize: true }), 'You prefer meetings after 11');
  assert.equal(describeMemory('мен жексенбіде жұмыс істемеймін'), 'сіз жексенбіде жұмыс істемейсіз');
  assert.equal(describeMemory('Асан — мой брат'), 'Асан — ваш брат');
  assert.equal(describeMemory('my sister lives in Astana'), 'your sister lives in Astana');
  assert.equal(describeMemory('я люблю кофе и читаю по вечерам'), '«я люблю кофе и читаю по вечерам»');
  assert.equal(addressUser('я обычно встаю в 6'), 'вы обычно встаёте в 6');
  assert.equal(describeMemory('менің әйелім дәрігер'), '«менің әйелім дәрігер»');
});

test('classifies and matches memories for forgetting', () => {
  assert.equal(memoryKind('я предпочитаю встречи после обеда'), 'preference');
  assert.equal(memoryKind('I usually run every morning'), 'routine');
  assert.equal(memoryKind('я не работаю по воскресеньям'), 'routine');
  assert.equal(memoryKind('моя сестра живёт в Астане'), 'fact');
  assert.equal(memoryMatchScore('по воскресеньям', 'я не работаю по воскресеньям'), 1);
  assert.equal(memoryMatchScore('кофе', 'я не работаю по воскресеньям'), 0);
  assert.ok(sameMemory('Я не работаю по воскресеньям.', 'я не работаю по воскресеньям'));
  assert.ok(!sameMemory('я не работаю по субботам', 'я не работаю по воскресеньям'));
});
