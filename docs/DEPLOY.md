# Сервер вместо ноутбука: развёртывание brAIn на VM

Файлы: [compose.prod.yaml](../compose.prod.yaml), [deploy/Caddyfile.prod](../deploy/Caddyfile.prod), [.env.production.example](../.env.production.example), [deploy/backup.sh](../deploy/backup.sh), [deploy/restore.sh](../deploy/restore.sh).

> Статус: конфигурация проверена (`docker compose config`, `caddy validate`, бэкап и восстановление в одноразовой БД; загрузка в S3 проверена только против заглушки). На реальной VM стек ещё не запускался: первый запуск делайте с тестовым ботом, не с боевым.

Документ состоит из двух частей:
- **Часть А: Oracle Cloud Free Tier (сейчас).** Основной путь, пока нет денег на платную VM.
- **Часть Б: любая обычная VM** (Hetzner, DigitalOcean и т.д.). Нумерация разделов 0-10 ниже. Часть А ссылается на неё, чтобы не дублировать общие шаги (код, `.env`, переключение Telegram, OAuth, откат).

---

# Часть А. Oracle Cloud Free Tier (сейчас)

## А.0 Факты из официальной документации Oracle (проверено 2026-12-07)

Цифры у Oracle меняются. Перед созданием VM сверьтесь со страницей [Always Free Resources](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm).

| Что | Что сказано | Источник |
|---|---|---|
| ARM-вычисления | `VM.Standard.A1.Flex`: бесплатны первые 1 500 OCPU-часов и 9 000 ГБ-часов в месяц. Для Always Free-тенанта это **2 OCPU и 12 ГБ RAM суммарно** (можно в одной VM). Старые источники пишут «4 OCPU / 24 ГБ»: сейчас в документации иначе | [Always Free Resources](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm) |
| AMD-вычисления | `VM.Standard.E2.1.Micro`: до двух VM, по 1/8 OCPU и **1 ГБ RAM**. Для brAIn мало | там же |
| Диск | 200 ГБ суммарно (boot + block volume) и 5 бэкапов томов. Boot volume по умолчанию 50 ГБ, можно задать от 50 ГБ | там же; [Creating an Instance](https://docs.oracle.com/en-us/iaas/Content/Compute/Tasks/launchinginstance.htm) |
| Регион | Always Free VM создаются **только в домашнем регионе**, выбранном при регистрации (потом не сменить) | [Free Tier](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier.htm) |
| Исходящий трафик | 10 ТБ в месяц | Always Free Resources |
| Object Storage | 20 ГБ суммарно и 50 000 запросов в месяц | Always Free Resources |
| Если Free Trial закончился | Always Free ресурсы остаются, аккаунт активен. Но при превышении лимита A1 VM отключаются и через 30 дней удаляются (поэтому не создавайте больше 2 OCPU / 12 ГБ) | [Free Tier](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier.htm) |
| Карта | «Большинству пользователей нужны телефон и банковская карта; карта не списывается, пока вы не перейдёте на платный аккаунт» | Free Tier |

### Что рекомендую

**Форма: `VM.Standard.A1.Flex`, 2 OCPU, 6 ГБ RAM** (потолок Always Free: 2 OCPU / 12 ГБ). **Образ: Canonical Ubuntu 24.04 (aarch64), не Minimal.** Boot volume 100 ГБ (укладывается в 200 ГБ).
Почему: стек (Postgres + 4 node-процесса + Caddy) ест около 0,7-1 ГБ (см. раздел 0 части Б); 6 ГБ хватает с запасом для сборки образа (`npm ci` + `tsc`) без swap. AMD Micro с 1 ГБ упадёт на сборке и будет жить на грани OOM. Если Oracle не даст 6 ГБ (см. А.3), берите 1 OCPU / 6 ГБ или 2 OCPU / 4 ГБ: меньше 3 ГБ не берите.

### Риск «простаивающей» VM (reclamation)
Дословно из документации: «Idle Always Free compute instances may be reclaimed by Oracle», VM считается простаивающей, если **за 7 дней одновременно** (a) 95-й перцентиль CPU **< 20%**, (b) сетевая загрузка **< 20%**, (c) загрузка памяти **< 20%** (условие памяти только для A1). Источник: [Always Free Resources](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm).

Что это значит для brAIn: тихий бот почти наверняка подпадает под (a) и (b). Спасает только то, что хотя бы **одно** из условий не выполнено. Память: при 6 ГБ порог 20% = 1,2 ГБ, а стек с Docker и кэшем может подойти к этой границе, но гарантии нет. Поэтому:
- **Честно: гарантированного способа в рамках чистого Always Free нет.** Документация говорит «may be reclaimed» и не уточняет, остановят VM или удалят её.
- **Про апгрейд на Pay As You Go:** документация Oracle говорит только, что после апгрейда Oracle не берёт плату за Always Free ресурсы и списывает деньги лишь за использование сверх лимитов («Oracle doesn't charge for Always Free resources after you upgrade, and will only charge you for resource usage above the Always Free limits»). **В страницах, которые я прочитал, нет утверждения, что апгрейд отключает reclamation.** На форумах пользователи пишут, что поддержка так отвечала, но это не официальный документ. Уточните у поддержки Oracle (в письменном виде), если решитесь.
- **Добавлять ли карту и переходить на Pay As You Go, решаете только вы.** Это финансовое решение (на карте возможна блокировка пробной суммы, всё сверх лимитов тарифицируется). Я не рекомендую и не отговариваю.
- Не имитируйте нагрузку скриптами-«прогревателями» ради обхода проверки: это нарушает дух правил Oracle и бессмысленно жжёт ресурсы.
- Всегда выполняйте защиту: **внешние бэкапы (А.11)** и быстрый откат на ноутбук (раздел 10 части Б). Тогда потеря VM = неприятность, а не катастрофа.
- Раз в неделю смотрите метрики (А.12).

## А.1 Подготовка на вашем Windows-ноутбуке: SSH-ключ

В PowerShell:
```powershell
ssh-keygen -t ed25519 -C "brain-oracle"
```
Согласитесь на путь по умолчанию (`%USERPROFILE%\.ssh\id_ed25519`) и **задайте passphrase**. Публичный ключ (его вставляем в Oracle):
```powershell
Get-Content $env:USERPROFILE\.ssh\id_ed25519.pub
```
Строка начинается с `ssh-ed25519`. **Приватный ключ (`id_ed25519` без `.pub`) никому не отправляйте и никуда не загружайте.** Oracle просит только публичную часть; если вставить приватную, консоль выдаст ошибку ([Creating an Instance](https://docs.oracle.com/en-us/iaas/Content/Compute/Tasks/launchinginstance.htm)).
**Почему:** пароль можно подобрать, ключ из 256 бит нельзя. **Атака:** бот перебирает пароли `ubuntu`/`root` на каждом публичном IP; с входом только по ключу перебор бесполезен. Passphrase защищает от кражи файла ключа с ноутбука. **Не создавайте пару в консоли Oracle с загрузкой приватного ключа и не отправляйте его в чат/почту.**

## А.2 Создание VM (Console)

Console → меню → **Compute → Instances → Create instance**:
1. **Name:** `brain`.
2. **Image and shape → Edit → Change image:** Canonical Ubuntu **24.04** (архитектура aarch64/ARM). **Change shape:** Virtual machine → **Ampere** → `VM.Standard.A1.Flex`, OCPU **2**, memory **6 GB**. Метка «Always Free-eligible» должна быть видна.
3. **Networking:** оставьте создание новой VCN и публичной подсети, **Automatically assign public IPv4 address** включено.
4. **Add SSH keys → Paste public keys:** вставьте строку из `id_ed25519.pub` (одну строку).
5. **Boot volume → Specify a custom boot volume size:** 100 ГБ.
6. **Create.** Подождите состояния Running, запишите публичный IP.

Вход (имя пользователя на Ubuntu-образах Oracle: `ubuntu`):
```powershell
ssh -i $env:USERPROFILE\.ssh\id_ed25519 ubuntu@IP_СЕРВЕРА
```
На Oracle отдельного пользователя `deploy` создавать не нужно: `ubuntu` с ключом и `sudo` уже есть. В части Б везде, где `deploy`, читайте `ubuntu`.

## А.3 «Out of host capacity» (нет мест для A1)

Бесплатные A1 часто «закончились» в популярных регионах. Oracle: ошибка означает временную нехватку мощности в регионе/домене/shape, пул динамический. Официально советуют ([Out of host capacity](https://docs.oracle.com/en-us/iaas/Content/Compute/Tasks/troubleshooting-out-of-host-capacity.htm)):
- сменить **Availability domain** (если в регионе их несколько);
- сменить **Fault domain** или вовсе не указывать его (тогда Oracle подберёт сам);
- сменить shape (например, 1 OCPU / 6 ГБ вместо 2 / 6);
- повторить позже (часто помогает утро/ночь по времени региона).
Регион нельзя сменить после регистрации; создавать Always Free VM в другом регионе нельзя. Не ставьте сторонние «скрипты автоповтора» с вашими API-ключами Oracle: это выдача доступа к аккаунту. Если не получается неделями, запасной вариант: платная VM в части Б.

## А.4 Сеть, слой 1: правила в облаке (Security List)

Console → **Networking → Virtual cloud networks → ваша VCN → Subnets → public subnet → Security → Default Security List → Add Ingress Rules**:

| Source CIDR | Protocol | Destination port | Зачем |
|---|---|---|---|
| `0.0.0.0/0` | TCP | `80` | Let's Encrypt проверка и редирект на HTTPS |
| `0.0.0.0/0` | TCP | `443` | HTTPS для OAuth-колбэков и страниц privacy/terms |

Порт 22 уже открыт по умолчанию. Если у вас статический домашний IP, можно сузить источник 22 до `ваш_IP/32`. Дома IP обычно меняется: тогда не сужайте, вход по ключу безопасен.
**Почему:** это виртуальный фаервол Oracle снаружи VM, и без правила пакеты даже не дойдут до сервера. Альтернатива Security List: Network Security Group ([Network Security Groups](https://docs.oracle.com/en-us/iaas/Content/Network/Concepts/networksecuritygroups.htm)). Для начала достаточно списка.
**Пример атаки, от которой это защищает:** открыв только 22/80/443, вы не выставите наружу Postgres (5432): даже если ошибка в compose опубликует порт, облако его не пропустит.

## А.5 Сеть, слой 2: фаервол внутри Ubuntu (iptables)

Oracle предупреждает ([Known Issues](https://docs.oracle.com/en-us/iaas/Content/Compute/known-issues.htm)): на образах Ubuntu **не используйте UFW** (после включения VM может не загрузиться, UFW стирает предустановленные правила доступа к загрузочному тому). Правила лежат в `/etc/iptables/rules.v4`; их меняют там.
Поэтому **пропустите раздел 1.2 части Б (`ufw`)**.

```bash
sudo cp /etc/iptables/rules.v4 ~/rules.v4.bak            # резервная копия
sudo grep -n -- '--dport 22' /etc/iptables/rules.v4      # увидеть строку про SSH
```
Вставьте правила 80 и 443 сразу после строки SSH (если вывод выше пуст или строка выглядит иначе, остановитесь и откройте файл в `sudo nano /etc/iptables/rules.v4`: правила ACCEPT должны стоять **выше** строки `REJECT`):
```bash
sudo sed -i '/--dport 22 -j ACCEPT/a -A INPUT -p tcp -m state --state NEW -m tcp --dport 80 -j ACCEPT\n-A INPUT -p tcp -m state --state NEW -m tcp --dport 443 -j ACCEPT' /etc/iptables/rules.v4
sudo iptables-restore --test < /etc/iptables/rules.v4 && sudo sh -c 'iptables-restore < /etc/iptables/rules.v4'
sudo iptables -S INPUT | grep -E 'dport (22|80|443)'      # три ACCEPT
```
`iptables-restore --test` проверяет синтаксис, не применяя; если ошибка, ничего не изменится. Файл `rules.v4` читается при загрузке, поэтому правила **переживают перезагрузку**. Проверка после `sudo reboot`: та же команда `iptables -S`.
Как увидеть оба слоя в работе: после запуска (А.8) выполните с ноутбука `curl -I http://IP_СЕРВЕРА`. Таймаут = закрыт слой 1 (облако) или слой 2 (iptables); отказ в соединении = порт открыт, но сервис не слушает.
**Почему два слоя:** пакет должен пройти оба: сначала сетевые правила Oracle, потом iptables в самой VM (Oracle: при диагностике проверяйте NSG, Security List **и** фаервол ОС: [Security Rules](https://docs.oracle.com/en-us/iaas/Content/Network/Concepts/securityrules.htm)). Открытие только облака даёт таймаут; открытие только iptables тоже.
**Пример атаки:** если когда-нибудь вы поставите на VM отладочный сервис (веб-панель на 8080) и забудете про него, закрытый второй слой не даст сканеру до него добраться, даже если в облаке правило случайно оказалось шире.
Замечание: порты, которые публикует Docker (`80:80`, `443:443` у Caddy), Docker пропускает собственными правилами, поэтому они могут открыться и без правил выше. Мы всё равно открываем их явно, чтобы схема не зависела от этой особенности.

## А.6 Постоянный публичный IP (Reserved)

По умолчанию у VM «эфемерный» IP: пока VM существует и просто останавливается/запускается, IP остаётся; при удалении (terminate) пропадает. **Reserved** IP живёт отдельно и его можно привязать к новой VM ([Public IP Addresses](https://docs.oracle.com/en-us/iaas/Content/Network/Tasks/managingpublicIPs.htm)). Это страховка: если VM придётся пересоздать, DNS-запись менять не надо (иначе OAuth-колбэки и сертификат ломаются на время распространения DNS).
**Бесплатно ли:** на странице Always Free Resources про цену reserved IP **ничего не сказано**, а страницу цен я не смог открыть. Не утверждаю, что бесплатно: посмотрите в Console раздел цен/Cost Estimator перед созданием. Если стоит денег или сомневаетесь, оставьте эфемерный IP, он работает.
Как (если решите): **Networking → IP management → Reserved public IPs → Reserve public IP address**, затем у VM **Attached VNICs → Primary VNIC → IPv4 addresses → Edit → No public IP → Reserved public IP**. Сначала освободите эфемерный.

## А.7 Домен и OAuth: что реально нужно

Что требует Google ([Using OAuth 2.0 for Web Server Applications](https://developers.google.com/identity/protocols/oauth2/web-server)): redirect URI только по **HTTPS** (исключение: localhost), **хост не может быть голым IP-адресом**, TLD хоста должен быть в Public Suffix List. В этих правилах нет исключения для режима «Testing». То есть `http://IP:3000/...` и `https://IP/...` для Google **не подойдут**, нужно доменное имя.
Про верификацию (я прочитал страницу [Manage OAuth App Branding](https://support.google.com/cloud/answer/15549049) и справку по статусам):
- **Testing:** не более 100 тестовых пользователей, **доступ тестового пользователя истекает через 7 дней** ([справка](https://support.google.com/cloud/answer/15549945)): раз в неделю придётся заново подключать Google (refresh-токен умирает). Это относится к вашему боту.
- **Production:** для чувствительных scope нужна верификация приложения (см. [GOOGLE_VERIFICATION.md](GOOGLE_VERIFICATION.md)); домены страниц privacy/terms и redirect должны быть в Authorized domains и принадлежать вам.

Варианты домена:
1. **Дешёвый собственный домен** (самый чистый, нужен для Production). Ищите студенческие предложения (например, через GitHub Student Pack: условия меняются, проверьте сами). Затем A-запись `brain.ваш-домен` → IP VM (раздел 3 части Б).
2. **Бесплатный поддомен DuckDNS** (`имя.duckdns.org`). По актуальному Public Suffix List `duckdns.org` в списке, то есть поддомен считается отдельным «сайтом»: формально проходит правило Google про PSL. Подтверждение владения доменом в Google Search Console для такого поддомена я **не проверял** (нужна TXT-запись; поддерживает ли это DuckDNS, уточните). Для Testing-режима попробовать можно, на Production не рассчитывайте.
3. **`<IP>.sslip.io` / `nip.io`:** в Public Suffix List их **нет** (проверено), то есть владельцем `sslip.io` вы не являетесь и подтвердить домен нельзя. Подходит максимум для проверки, что HTTPS на сервере выпускается; для Google OAuth нет гарантии, я не проверял.
Если домена нет вообще: бот в Telegram работает без OAuth. Не работать будут только подключение Google и Notion; до покупки домена отложите А.8-шаг «OAuth» (раздел 7 части Б) и включайте Google позже. `SITE_HOST` в `.env` всё равно должен быть именем, на которое указывает DNS, иначе Caddy не получит сертификат.

## А.8 Подготовка VM и Docker

Войдите по SSH (А.2) и выполните:

### Обновления и защита (как в части Б, но без ufw)
```bash
sudo apt update && sudo apt full-upgrade -y
sudo apt install -y unattended-upgrades fail2ban && sudo dpkg-reconfigure -plow unattended-upgrades
sudo grep -ri '^PasswordAuthentication' /etc/ssh/sshd_config /etc/ssh/sshd_config.d/ || true
```
Если пароли не запрещены, добавьте `/etc/ssh/sshd_config.d/99-hardening.conf` из раздела 1.1 части Б (`PasswordAuthentication no`, `PermitRootLogin no`), **проверив вход по ключу в соседнем окне**, затем `sudo systemctl restart ssh`. Обоснования и примеры атак: разделы 1.1, 1.3, 1.4 части Б. Swap на 6 ГБ не обязателен; при падении сборки добавьте 2 ГБ по 1.4.

### Docker из официального репозитория для Ubuntu arm64
Источник: [docs.docker.com/engine/install/ubuntu](https://docs.docker.com/engine/install/ubuntu/) (arm64 и Ubuntu 24.04 поддерживаются).
```bash
sudo apt install -y ca-certificates curl
sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
sudo chmod a+r /etc/apt/keyrings/docker.asc
sudo tee /etc/apt/sources.list.d/docker.sources <<EOF
Types: deb
URIs: https://download.docker.com/linux/ubuntu
Suites: $(. /etc/os-release && echo "${UBUNTU_CODENAME:-$VERSION_CODENAME}")
Components: stable
Architectures: $(dpkg --print-architecture)
Signed-By: /etc/apt/keyrings/docker.asc
EOF
sudo apt update
sudo apt install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
sudo usermod -aG docker ubuntu && newgrp docker
docker compose version && uname -m      # aarch64
```
**Почему официальный репозиторий:** скрипт с чужого сайта запускается от root и получает полный контроль над сервером (атака: подмена скрипта, майнер и кража ключей Telegram/Gemini). Пакеты из репозитория Docker подписаны ключом (`Signed-By`).

### ARM64: образы и сборка (проверено)
- В `compose.prod.yaml` три образа, у всех есть манифесты `linux/arm64` (проверено командой `docker manifest inspect`, 2026-12-07): `postgres:17.9-alpine`, `caddy:2.11.9-alpine`, база Dockerfile `node:24-bookworm-slim`. Проект собирается на самой VM, эмуляция не нужна.
- Зависимости приложения (`fastify`, `pg`, `zod`, `fflate`, `@modelcontextprotocol/sdk`) чистый JavaScript; `typescript` 7 ставит нативный компилятор, и в `package-lock.json` есть пакет `@typescript/typescript-linux-arm64`. Скриптов установки (`hasInstallScript`) нет. Менять `Dockerfile` не потребовалось.
- Честно: сборку на настоящей ARM-машине я не запускал; первая сборка на VM (`docker compose -f compose.prod.yaml build`) и есть тест. Если упадёт, пришлите последние 30 строк лога.

## А.9 Код, `.env`, запуск

1. **Код на сервер.** Если новые файлы (`compose.prod.yaml`, `deploy/`, `public/`, миграция 047) ещё не закоммичены, `git clone` их не получит. С ноутбука (PowerShell, из папки проекта):
```powershell
tar --exclude=node_modules --exclude=dist --exclude=.git --exclude=.env --exclude=.runtime --exclude=outputs -czf $env:TEMP\brain.tgz .
scp -i $env:USERPROFILE\.ssh\id_ed25519 $env:TEMP\brain.tgz ubuntu@IP_СЕРВЕРА:/tmp/
```
(`--exclude=.env` не затрагивает `.env.production.example`; **не** копируйте `.env` ноутбука целиком.) На сервере:
```bash
sudo mkdir -p /opt/brain && sudo chown ubuntu:ubuntu /opt/brain
tar -xzf /tmp/brain.tgz -C /opt/brain && rm /tmp/brain.tgz && cd /opt/brain
```
2. **`.env`**: раздел 4 части Б (`cp .env.production.example .env && chmod 600 .env`, заполнить). Секреты вводите на сервере, не вставляйте их в чат.
3. **Запуск и миграции**: раздел 5 части Б (`build`, `up -d db migrate`, затем остальные сервисы **кроме `poller`**). Миграции применяет сервис `migrate`.
4. Проверка снаружи (с ноутбука): `curl -I https://ВАШ_ДОМЕН/privacy`.

## А.10 Переключение Telegram (только ОДИН poller)

Следуйте разделу 6 части Б. Кратко и главное: **сначала остановите poller, worker и reminders на ноутбуке**, снимите дамп, восстановите на сервере, потом запускайте `poller` на сервере. Два poller с одним токеном = ошибка 409 и сообщения, уходящие «не в ту» базу. Проверка: `docker compose -f compose.prod.yaml logs --tail 30 poller` без 409.
Если доступ к Google ещё не нужен (нет домена), эти шаги всё равно делаются, а раздел 7 части Б позже.

## А.11 Бэкапы в Oracle Object Storage (внешняя копия, бесплатно в пределах 20 ГБ)

Локальный бэкап умрёт вместе с VM (в том числе при reclamation). Скрипт [deploy/backup.sh](../deploy/backup.sh) умеет (по умолчанию **выключено**) загружать дамп в Object Storage через S3-совместимый API ([S3 Compatibility API](https://docs.oracle.com/en-us/iaas/Content/Object/Tasks/s3compatibleapi.htm)). Используется только `curl` с подписью SigV4, ничего ставить не нужно.
**Лимит:** 20 ГБ суммарно и 50 000 запросов в месяц на Always Free ([Always Free Resources](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm)). Если в конце Free Trial у вас больше 20 ГБ и вы не перешли на платный аккаунт, **объекты удаляются**: держите заметно меньше. Дамп brAIn это единицы МБ; 14 дней хранения укладываются с огромным запасом.

1. **Бакет (приватный).** Console → **Storage → Buckets → Create bucket**, имя `brain-backups`, Standard, **не** делайте публичным. На странице бакета запишите **Namespace** и убедитесь в регионе (идентификатор вроде `eu-frankfurt-1`).
2. **Правило жизненного цикла** (чтобы старые дампы стирались): страница бакета → **Lifecycle policy rules → Create** → удалять объекты старше 30 дней (скрипт сам удаляет только локальные).
3. **Ключ доступа S3** (Customer Secret Key): Console → аватар → **My profile → Customer secret keys → Generate secret key**. **Секрет показывается один раз** ([S3 Compatibility API](https://docs.oracle.com/en-us/iaas/Content/Object/Tasks/s3compatibleapi.htm)): сохраните в менеджер паролей, не в чат.
   Правильнее (но не обязательно для старта): отдельный IAM-пользователь/группа только с правом на этот бакет, чтобы утечка ключа не давала доступ ко всему аккаунту. Синтаксис политик смотрите в документации IAM Policies; ключ от администраторского пользователя сильнее, чем нужно (атака: украденный с VM ключ даст стереть всё в аккаунте).
4. **Файл настроек на сервере** (значения только здесь, никогда в git и не в `.env` проекта):
```bash
sudo mkdir -p /etc/brain && sudo chown root:ubuntu /etc/brain && sudo chmod 750 /etc/brain
sudo install -m 640 -o root -g ubuntu /dev/null /etc/brain/backup.env
sudo nano /etc/brain/backup.env
```
Содержимое (только имена здесь; значения впишите сами):
```
BACKUP_OFFSITE=oci-s3
OCI_S3_ENDPOINT=https://<namespace>.compat.objectstorage.<region>.oci.customer-oci.com
OCI_S3_REGION=<region>
OCI_S3_BUCKET=brain-backups
OCI_S3_ACCESS_KEY=...
OCI_S3_SECRET_KEY=...
BACKUP_ENCRYPT_PASSFILE=/etc/brain/backup.pass
```
5. **Шифрование и защита от подмены дампа перед загрузкой** (в дампе пользовательские данные; даже при утечке бакета они не читаются, а изменённую копию восстановление не примет). Схема encrypt-then-MAC, только `openssl` ([deploy/backup-crypto.sh](../deploy/backup-crypto.sh)): AES-256-CBC (PBKDF2, 600000 итераций) плюс HMAC-SHA256 от шифртекста с отдельным ключом, выведенным из той же парольной фразы. В бакет уходят два объекта: `*.sql.gz.enc` и `*.sql.gz.enc.mac`. Атака, от которой это защищает: кто-то с записью в бакет меняет биты шифртекста (CBC позволяет целенаправленно портить блоки), и восстановление молча грузит искажённую базу.
```bash
sudo sh -c 'umask 077; openssl rand -base64 32 > /etc/brain/backup.pass; chown ubuntu /etc/brain/backup.pass'
```
**Сохраните содержимое `backup.pass` отдельно** (менеджер паролей), иначе внешняя копия не расшифруется. Так же отдельно храните `INBOX_ENCRYPTION_KEY`.
6. **Таймер:** раздел 9 части Б, но с заменой пользователя и `EnvironmentFile`:
```bash
sudo mkdir -p /var/backups/brain && sudo chown ubuntu:ubuntu /var/backups/brain
sudo cp deploy/brain-backup.service deploy/brain-backup.timer /etc/systemd/system/
sudo sed -i 's/^User=deploy/User=ubuntu/' /etc/systemd/system/brain-backup.service
sudo systemctl daemon-reload && sudo systemctl enable --now brain-backup.timer
set -a; . /etc/brain/backup.env; set +a; ./deploy/backup.sh       # разовый тест: должно быть "offsite ok"
```
7. **Тест восстановления из внешней копии:** скачайте **оба** файла, `*.sql.gz.enc` и `*.sql.gz.enc.mac`, из Console (страница бакета → Objects → Download) в одну папку, на сервере:
```bash
BACKUP_ENCRYPT_PASSFILE=/etc/brain/backup.pass ./deploy/restore.sh brain-ГГГГММДДTЧЧММССZ.sql.gz.enc   # лучше сначала в одноразовую БД, см. раздел 9 части Б
```
`restore.sh` сначала проверяет MAC и только потом расшифровывает: при несовпадении (файл изменён, `.mac` от другого файла, неверная парольная фраза) или без `.mac` он отказывается и ничего не трогает в базе. Копии, сделанные **до** появления MAC (без `.enc.mac`, 10000 итераций PBKDF2), восстанавливаются только явным `--allow-unauthenticated`: у них нет доказательства, что их никто не менял. Флаг не обходит неверный MAC. Откат на более старую, но подлинную копию MAC не ловит: храните дату последнего успешного бэкапа.
Пример атаки/сбоя, от которых это защищает: VM удалили/«забрали» из-за простоя, или диск пропал, или кто-то выполнил `DROP TABLE`: без внешней копии пользователи теряют заметки навсегда.
Дополнительно: Oracle даёт 5 бесплатных бэкапов томов (Console → Boot volumes → Backups): сделайте один после первой настройки.
Что проверено у меня: загрузка по SigV4 и ветка ошибок против локальной заглушки, шифрование/расшифровка, обычный бэкап+восстановление в одноразовой БД; MAC: верная копия, изменённый шифртекст, изменённый `.mac`, чужая парольная фраза, отсутствующий `.mac` и старый формат с флагом (на заглушке `docker`, без реальной БД). С **настоящим** Oracle endpoint не проверялось: первая загрузка (шаг 6) и есть проверка.

## А.12 Мониторинг риска reclamation

- Раз в неделю: Console → **Compute → Instances → brain → Metrics**: CPU utilization, Memory utilization, Network bytes. Если все три стабильно < 20% на неделе, вы в зоне риска по определению Oracle.
- Убедитесь, что бэкапы дошли: `systemctl list-timers brain-backup.timer`, `journalctl -u brain-backup.service -n 20`, и свежий объект в бакете.
- Внешний сторож: сделайте бесплатный монитор (например, UptimeRobot) на `https://ВАШ_ДОМЕН/` (отдаёт страницу), чтобы узнать о падении раньше пользователей.
- План при потере VM: создать новую по А.2, восстановить из бакета (А.11, п. 7), вернуть DNS/IP, запустить `poller` только на ней (раздел 6 части Б). Либо откат на ноутбук (раздел 10 части Б).
- Решение «перейти на Pay As You Go» остаётся за вами (см. А.0).

---

# Часть Б. Любая обычная VM

## 0. Что запускается и почему хватит 2 ГБ

В `compose.prod.yaml` шесть контейнеров:

| Сервис | Что делает | Память (оценка) |
|---|---|---|
| `db` | PostgreSQL 17 | 150-300 МБ |
| `migrate` | применяет миграции и завершается | 0 после старта |
| `http` | OAuth-колбэки, `/healthz` | ~100 МБ |
| `poller` | Telegram long polling | ~100 МБ |
| `worker` | фоновые задачи (Gemini, Google, Notion) | ~100-200 МБ |
| `reminders` | отправка напоминаний | ~100 МБ |
| `caddy` | HTTPS и прокси | ~30 МБ |

Итого около 0,7-1 ГБ в покое. Тяжёлой работы на самой VM нет: модель живёт у Google (Gemini по API). Поэтому **1-2 vCPU и 2 ГБ RAM + 2 ГБ swap** достаточно для пилота на десятки пользователей, диск 25-40 ГБ SSD. Сборка образа (`npm ci`, `tsc`) на 1 ГБ может упасть по памяти: с 2 ГБ и swap нормально. В [PILOT_HOSTING.md](PILOT_HOSTING.md) рекомендовано 4 ГБ; если сомневаетесь, берите 2 ГБ и смотрите `docker stats`, увеличить VM потом легко.

Выбор провайдера (Казахстан, закон о персональных данных, гранты) разобран в [PILOT_HOSTING.md](PILOT_HOSTING.md). Нужен Ubuntu 24.04 LTS (или 22.04), публичный IPv4, доступ по SSH-ключу.

## 1. Первый вход и защита сервера

Заходим как root один раз и сразу делаем отдельного пользователя.

```bash
ssh root@IP_СЕРВЕРА
adduser deploy            # придумайте пароль, он нужен только для sudo
usermod -aG sudo deploy
mkdir -p /home/deploy/.ssh && cp ~/.ssh/authorized_keys /home/deploy/.ssh/
chown -R deploy:deploy /home/deploy/.ssh && chmod 700 /home/deploy/.ssh
```

В новом окне проверьте `ssh deploy@IP_СЕРВЕРА` **до** следующего шага, иначе можно запереть себя.

### 1.1 Только SSH-ключи, без root и паролей
В `/etc/ssh/sshd_config.d/99-hardening.conf`:
```
PasswordAuthentication no
PermitRootLogin no
```
`sudo systemctl restart ssh`.
**Почему:** боты перебирают пароли root на каждом публичном IP круглосуточно (в логах `/var/log/auth.log` это видно через час после запуска). Слабый пароль = полный захват сервера, а на нём ключи Telegram, Google и Gemini. Ключ из 256 бит перебрать нельзя.

### 1.2 Фаервол: только 22, 80, 443
> **На Oracle Cloud (Ubuntu) этот раздел пропустите:** Oracle не рекомендует UFW на своих образах (VM может не загрузиться), там правила в `/etc/iptables/rules.v4`, см. А.5.
```bash
sudo ufw default deny incoming && sudo ufw default allow outgoing
sudo ufw allow 22/tcp && sudo ufw allow 80/tcp && sudo ufw allow 443/tcp
sudo ufw enable
```
**Почему:** если однажды в compose случайно появится `ports: "5432:5432"`, без фаервола Postgres окажется в интернете и его найдёт сканер за минуты (реальный сценарий: тысячи открытых Postgres и Redis взломаны именно так). Порт 80 нужен Caddy для получения сертификата.
Важно: Docker сам прописывает правила в iptables и может обойти ufw для опубликованных портов. Поэтому в нашем compose опубликованы только 80 и 443 у Caddy, а у БД нет `ports:` вообще. Не добавляйте их.

### 1.3 Автоматические обновления безопасности
```bash
sudo apt update && sudo apt install -y unattended-upgrades
sudo dpkg-reconfigure -plow unattended-upgrades
```
**Почему:** уязвимость в OpenSSL или ядре закрывается патчем за дни; если обновлять вручную раз в полгода, вы живёте с известной дырой, которую эксплуатируют готовыми скриптами. Время от времени `sudo reboot` после обновления ядра.

### 1.4 (рекомендуется) fail2ban и swap
```bash
sudo apt install -y fail2ban
sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
```
fail2ban банит IP после серии неудачных входов (против перебора). Swap спасает от убийства процессов при пике памяти.

## 2. Установка Docker из официального репозитория

Следуйте официальной инструкции для Ubuntu: https://docs.docker.com/engine/install/ubuntu/ (раздел «Install using the apt repository»; ставятся `docker-ce`, `docker-compose-plugin`). Не ставьте Docker из скриптов случайных сайтов: это root-доступ к серверу. Затем:
```bash
sudo usermod -aG docker deploy && newgrp docker
docker compose version
```
**Почему важно:** члены группы `docker` фактически root. Поэтому группа только у `deploy`, а вход только по ключу.

## 3. Домен и DNS

1. Купите домен (или поддомен вашего домена), например `brain.example.com`.
2. В DNS добавьте **A-запись**: `brain.example.com` → публичный IP VM. Проверка: `dig +short brain.example.com` показывает ваш IP (может занять до часа).
3. Без верной A-записи Caddy не получит сертификат (Let's Encrypt проверяет, что домен ведёт на вас).

## 4. Код и .env

```bash
sudo mkdir -p /opt/brain && sudo chown deploy:deploy /opt/brain
git clone <ваш-репозиторий> /opt/brain   # или scp/rsync папки проекта, без .env и node_modules
cd /opt/brain
cp .env.production.example .env && chmod 600 .env
nano .env
```
Заполните значения (имена и комментарии в [.env.production.example](../.env.production.example)):
- `SITE_HOST=brain.example.com`, `PUBLIC_ORIGIN=https://brain.example.com`.
- `POSTGRES_PASSWORD`: `openssl rand -hex 24` (только hex, иначе сломается URL).
- `INBOX_ENCRYPTION_KEY`: если переносите данные с ноутбука, **тот же ключ**, что на ноутбуке; иначе `openssl rand -base64 32`. Без ключа старые зашифрованные данные не прочитать, а бэкап без ключа бесполезен: сохраните ключ отдельно (менеджер паролей).
- `GOOGLE_OAUTH_REDIRECT_URI=https://brain.example.com/oauth/google/callback`, `NOTION_OAUTH_REDIRECT_URI=https://brain.example.com/oauth/notion/callback`.
- `VOICE_WEBHOOK_BASE_URL` (только если включаете звонки, [VOICE.md](VOICE.md)): **точно** такой же origin, как публичный, то есть `https://<YOUR_DOMAIN>` (та же схема и тот же хост, что в `SITE_HOST`, без порта, пути и слеша в конце). Twilio подписывает полный публичный URL запроса; любое отличие даёт 403 на каждом вебхуке голоса, а звонки молча не работают.

Что `deploy/Caddyfile.prod` отдаёт наружу (всё остальное: 404): `/oauth/(google|notion)/callback`; `GET|POST /webhooks/whatsapp` (тело до 3 МБ); `POST` на девять путей `/voice/...` (тело до 64 КБ); публичные страницы `/`, `/privacy`, `/terms`, `/style.css`. Маршруты WhatsApp и голоса безопасно держать включёнными заранее: пока соответствующий флаг выключен, приложение отвечает на них 404, а без верной подписи (Meta: `X-Hub-Signature-256`, Twilio: `X-Twilio-Signature`) отказывает. На всех ответах: `Strict-Transport-Security`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`; `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'` для API и вебхуков и `default-src 'none'; style-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'` для публичных страниц (защита от встраивания страницы в чужой фрейм и от подгрузки чужих скриптов, если когда-нибудь в HTML попадёт инъекция).
- Остальные ключи (Telegram, Gemini, OAuth client id/secret) скопируйте с ноутбука. `DATABASE_URL` можно оставить любым: compose подставляет адрес контейнера `db`.

**Почему секреты только в `.env` на сервере:** `.env` в git = любой, кто увидит репозиторий или его бэкап, получает токен бота и ключ Gemini (пример: боты сканируют GitHub за секунды после пуша и сразу тратят чужие API-квоты). `chmod 600`: другие пользователи сервера не прочтут файл. Не печатайте `.env` в чат и логи.

## 5. Первый запуск

```bash
cd /opt/brain
docker compose -f compose.prod.yaml build
docker compose -f compose.prod.yaml up -d db migrate   # создаёт таблицы, migrate завершится сам
docker compose -f compose.prod.yaml logs migrate | tail
```
**Не запускайте пока `poller`**, пока не прочитали раздел 6. Сначала поднимем всё, кроме него:
```bash
docker compose -f compose.prod.yaml up -d http caddy worker reminders
docker compose -f compose.prod.yaml ps
curl -I https://brain.example.com/privacy     # 200 после заполнения плейсхолдеров, сертификат автоматически
```
Миграции применяются сервисом `migrate` при каждом `up`; вручную: `docker compose -f compose.prod.yaml run --rm migrate`.

## 6. Переключение Telegram с ноутбука на сервер (важно: только ОДИН poller)

Бот на long polling постоянно спрашивает у Telegram `getUpdates`. Если опрашивают двое (ноутбук и сервер) с одним токеном:
- Telegram отвечает ошибкой 409 Conflict одному из них, а сообщения достаются то одному, то другому: часть ваших сообщений обработает **не тот** экземпляр, у которого другая база. Заметка «пропадёт» с точки зрения сервера.
- Две базы с одним ботом = дубли и расхождение напоминаний (два `reminders` пришлют одно уведомление дважды, либо ни один не пришлёт то, что записано в другой базе).

Порядок (пока данные переезжают, бот молчит 5-10 минут):
1. **На ноутбуке** остановите приём: poller, worker, reminders (сами процессы, остановка контейнеров БД не нужна). Подождите минуту, пока дойдут текущие задачи.
2. На ноутбуке снимите дамп (только чтение): `docker exec brain-db-1 pg_dump -U brain -d brain --no-owner --clean --if-exists | gzip > brain-laptop.sql.gz`.
3. Скопируйте на сервер: `scp brain-laptop.sql.gz deploy@IP:/opt/brain/`.
4. На сервере: `docker compose -f compose.prod.yaml stop worker reminders http`, затем `./deploy/restore.sh brain-laptop.sql.gz`.
5. Запустите всё: `docker compose -f compose.prod.yaml up -d` (теперь включая `poller`).
6. Напишите боту «привет»: ответ пришёл с сервера. `docker compose -f compose.prod.yaml logs -f poller` не должен показывать 409.
7. Ноутбук больше не запускает poller, worker, reminders (иначе вернётся двойной опрос). Чтобы это не случилось случайно, не включайте их, а `.env` ноутбука оставьте, но токен бота на ноутбуке для тестов замените на отдельного тестового бота.

## 7. OAuth: обновить redirect URI

Новый адрес колбэков нужно зарегистрировать у провайдеров (иначе `redirect_uri_mismatch`):
- **Google Cloud Console → Google Auth Platform → Clients → ваш Web client**: добавьте `https://brain.example.com/oauth/google/callback` (точное совпадение: схема, домен, путь, без слеша в конце). Старый `http://127.0.0.1:3000/...` можно оставить для локальных тестов. См. [GOOGLE_WORKSPACE_SETUP.md](GOOGLE_WORKSPACE_SETUP.md).
- **Notion → integration → OAuth redirect URI**: `https://brain.example.com/oauth/notion/callback`. См. [NOTION_OAUTH_SETUP.md](NOTION_OAUTH_SETUP.md).
- Эти же значения в `.env` (`GOOGLE_OAUTH_REDIRECT_URI`, `NOTION_OAUTH_REDIRECT_URI`), затем `docker compose -f compose.prod.yaml up -d` (перечитает .env).
- Токены Google с ноутбука продолжат работать (client id тот же), но переподключить Google стоит для проверки полного круга.

**Почему HTTPS обязателен:** код авторизации и state идут в адресной строке; по http их перехватит любой в той же Wi-Fi-сети или на пути трафика и привяжет чужой Google к себе. Google также не принимает `http://` для не-localhost.

## 8. Проверка, что всё живо

```bash
docker compose -f compose.prod.yaml ps                 # все Up/healthy, migrate Exited (0)
docker compose -f compose.prod.yaml logs --tail 50 poller worker reminders
curl -s https://brain.example.com/healthz              # закрыт Caddy (404): проверка внутри:
docker compose -f compose.prod.yaml exec http node -e "fetch('http://127.0.0.1:3000/healthz').then(r=>console.log(r.status))"
docker stats --no-stream                               # память
sudo ss -tlnp | grep -E ':(80|443|5432)\b'             # слушают 80/443, 5432 нет
sudo reboot   # через минуту: всё поднялось само (restart: unless-stopped + Docker в автозапуске)
```
Тест напоминания: создайте напоминание на +2 минуты, перезагрузите сервер, убедитесь, что пришло ровно одно.

## 9. Бэкапы

```bash
sudo mkdir -p /var/backups/brain && sudo chown deploy:deploy /var/backups/brain
./deploy/backup.sh                      # разовая проверка, файл brain-ГГГГММДДTЧЧММССZ.sql.gz
sudo cp deploy/brain-backup.service deploy/brain-backup.timer /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now brain-backup.timer
systemctl list-timers brain-backup.timer
```
(Вариант cron есть в комментарии `deploy/brain-backup.service`.) Хранится `BACKUP_KEEP_DAYS` (14) дней. Восстановление:
```bash
docker compose -f compose.prod.yaml stop poller worker reminders http
./deploy/restore.sh /var/backups/brain/brain-....sql.gz
docker compose -f compose.prod.yaml up -d
```
Обязательно:
- **Внешняя копия.** Бэкап на том же диске умрёт вместе с диском или VM. В `backup.sh` встроена необязательная загрузка в Oracle Object Storage (`BACKUP_OFFSITE=oci-s3`, см. А.11); для других хранилищ есть примеры rclone/rsync в комментарии в конце скрипта.
- **Ключ `INBOX_ENCRYPTION_KEY` храните отдельно** от дампов.
- **Раз в месяц делайте тестовое восстановление** в одноразовую БД: бэкап, который ни разу не восстанавливали, это гипотеза.
- Пример атаки, от которой это защищает: шифровальщик/ошибочная `DROP TABLE`/удалённая VM. Без бэкапа пользователи теряют заметки навсегда.
- Дампы содержат персональные данные: `umask 077` в скрипте, храните вне веб-директорий, внешнюю копию шифруйте.

## 10. Обновление и откат

Обновление: `git pull && docker compose -f compose.prod.yaml build && docker compose -f compose.prod.yaml up -d` (перед этим `./deploy/backup.sh`). Откат кода: `git checkout <предыдущий-коммит>` и повторить сборку. Миграции только вперёд, поэтому перед рискованной миграцией бэкап обязателен.

### Откат на ноутбук
1. На сервере: `docker compose -f compose.prod.yaml stop poller worker reminders` (сначала!).
2. Дамп: `./deploy/backup.sh`, скопируйте файл на ноутбук.
3. На ноутбуке восстановите в `brain-db-1` (`gunzip -c файл | docker exec -i brain-db-1 psql -U brain -d brain -v ON_ERROR_STOP=1`), запустите poller/worker/reminders.
4. На сервере `docker compose -f compose.prod.yaml down` (тома остаются), либо оставьте остановленным. Следите, чтобы никогда не работали два poller одновременно.
5. Redirect URI в Google и Notion вернуть на `http://127.0.0.1:3000/...` (или оставить оба).

## Частые проблемы

| Симптом | Причина |
|---|---|
| Caddy не получает сертификат | A-запись не указывает на IP, закрыты порты 80/443 у провайдера или в ufw |
| `redirect_uri_mismatch` | URI в консоли Google и в `.env` не совпадают символ в символ |
| В логах poller 409 Conflict | Работает второй poller (ноутбук, старый контейнер) |
| `Set POSTGRES_PASSWORD` при `up` | Нет значения в `.env` рядом с `compose.prod.yaml` |
| Сборка падает без причины | Не хватило памяти: добавьте swap (п. 1.4) |
