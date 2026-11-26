# Deploy to AWS EC2

Этот сценарий поднимает шесть приложений и их зависимости через Docker Compose
на одном EC2 x86_64. Базы, Redis, Kafka и gateway доступны по сети Compose.
Caddy принимает HTTPS, SSE и WebSocket на одном домене. Данные Compose и
сертификаты хранятся на зашифрованном корневом EBS. Оба шарда и их реплики
работают на одном инстансе, поэтому остановка EC2 затрагивает весь стек.

## Подготовка перед первым запуском

1. Выберите регион, существующую VPC и публичную подсеть с маршрутом через
   Internet Gateway. В AWS IAM добавьте OIDC-провайдер
   `https://token.actions.githubusercontent.com` с audience `sts.amazonaws.com`,
   если его ещё нет. [Документация AWS по OIDC](https://docs.aws.amazon.com/IAM/latest/UserGuide/id_roles_providers_create_oidc.html)
2. Когда решите запускать инфраструктуру, примените
   [cloudformation.yaml](cloudformation.yaml) с именем стека `nestjs-aws`,
   подтверждением создания IAM-ресурсов (`CAPABILITY_IAM`) и параметрами
   `VpcId`, `PublicSubnetId`, `GitHubRepository` (`OWNER/REPO`).
   Шаблон создаст EC2, Elastic IP, security group с TCP 80/443 и роли для SSM и
   GitHub Actions. Автоматический bootstrap установит Docker и Compose.
3. Создайте DNS-запись A для API-домена, указывающую на выход `PublicIp`. Для
   выдачи сертификата DNS должен разрешаться публично и порты 80/443 должны
   быть доступны. Администрируйте EC2 через Session Manager. Дождитесь
   завершения `sudo cloud-init status --wait` и проверьте
   `sudo docker compose version` (Compose 2.24.4+ для тегов override).
4. Перенесите на EC2 перечисленные файлы из проверенной ветки `master` с
   сохранением структуры, например через архив и Session Manager. На локальной
   машине выполните:

   ```bash
   git archive HEAD docker-compose.yml deploy/aws docker/orders-postgres docker/kafka > nestjs-aws.tar
   base64 -w0 nestjs-aws.tar
   ```

   В Session Manager выполните `sudo -i`, затем распакуйте архив из строки
   Base64. При обновлении этих файлов повторите перенос перед следующей
   выкладкой. Точка запуска workflow находится в `/opt/nestjs`.

   ```bash
   cd /opt/nestjs
   base64 -d <<'BASE64' | tar -xf -
   PASTE_ARCHIVE_BASE64_HERE
   BASE64
   install -m 0600 deploy/aws/.env.example .env.aws
   ```

   Команду `install` используйте только для первичной настройки. В
   `.env.aws` задайте свой домен, `APP_IMAGE_REPOSITORY=ghcr.io/owner/repository`
   в нижнем регистре и заполните все шесть секретов. Сгенерируйте отдельное
   значение для каждого через `openssl rand -hex 32`. PayPal опционален. Если
   настроите его, укажите публичные HTTPS URL возврата и отмены.
5. Если пакет GHCR приватный, авторизуйте Docker на хосте от root с токеном,
   которому дано чтение пакета (`read:packages`). Передайте токен через
   `docker login ghcr.io --username USER --password-stdin`. Для публичного
   пакета этот шаг можно пропустить.
6. В GitHub создайте environment `aws` с разрешением на деплой только из
   `master`. В переменные environment запишите `AWS_REGION`,
   `AWS_INSTANCE_ID` из выхода `InstanceId` и `AWS_DEPLOY_ROLE_ARN` из
   `GitHubDeployRoleArn`. Workflow получает временные AWS credentials через
   OIDC. Ключи AWS в GitHub secrets не требуются.

## Выкладка и проверка

Выберите полный SHA коммита, для которого CI успешно опубликовал
`ghcr.io/owner/repository:sha-<commit>`. Запустите workflow **Deploy to AWS**
с этим SHA через **Run workflow** на `master`. Для ручного запуска через
Session Manager используйте от root:

```bash
cd /opt/nestjs
bash deploy/aws/deploy.sh FULL_COMMIT_SHA
```

Скрипт скачивает образ, создаёт Kafka-топики, запускает сервисы и ждёт их
готовности. Проверки готовности используют порты приложений из `.env.aws`.
Затем скрипт проверяет HTTPS через прокси, включая запрос
`/api/v1/product` через gateway к Products. Последний успешный SHA
записывается в `deploy/aws/.deployed-sha`. После первой выкладки
[создайте администратора](../../README.md#авторизация) через сервис `users`,
используя эту конфигурацию Compose. Проверку HTTPS и WebSocket можно повторить
в [Bruno](../../bruno-websocket/README.md), задав `https://` и `wss://` в
соответствующих URL.

Для команд Compose на EC2 используйте из `/opt/nestjs`:

```bash
export RELEASE_SHA="$(cat deploy/aws/.deployed-sha)"
compose=(docker compose -p nestjs-aws --env-file .env.aws
  -f docker-compose.yml -f deploy/aws/compose.yaml)
"${compose[@]}" ps
"${compose[@]}" logs --tail=100 gateway
# ADMIN_EMAIL, ADMIN_NAME и ADMIN_PASSWORD предварительно экспортируются в сессии.
"${compose[@]}" exec -T -e ADMIN_EMAIL -e ADMIN_NAME -e ADMIN_PASSWORD users \
  node dist/typeorm/apps/users/src/scripts/create-admin.cli.js
```

Перед обновлением сохраните текущий SHA и резервную копию данных. Для отката
повторите выкладку с ранее работавшим SHA после проверки совместимости схемы.
Миграции выполняются при запуске сервисов и не откатываются заменой образа.
При удалении стека EBS сохраняется для восстановления. Для повторного запуска
на новом EC2 данные надо перенести или восстановить из резервной копии.
