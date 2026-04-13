# UIS Bitrix Callback Webhook

Minimal standalone Node.js service that receives a Bitrix24 outgoing webhook and starts a UIS callback scenario.

## What It Does

1. Receives the webhook from a Bitrix24 robot or business process
2. Validates a shared `secret`
3. Reads `document_id` and `auth` from the Bitrix payload
4. Calls `crm.deal.get` in Bitrix24 to fetch the deal phone
5. Calls `UIS start.scenario_call`

## Routes

- `GET /health`
- `GET|POST /integrations/uis-callback`

## Environment Variables

Required:

- `BITRIX_WEBHOOK_SECRET`
- `UIS_CALL_API_ACCESS_TOKEN`
- `UIS_VIRTUAL_PHONE_NUMBER`
- `UIS_SCENARIO_ID`

Optional:

- `BITRIX_CALLBACK_PHONE_FIELD`
- `UIS_EMPLOYEE_MESSAGE_TTS`
- `UIS_CONTACT_MESSAGE_TTS`
- `UIS_CALL_API_LOGIN`
- `UIS_CALL_API_PASSWORD`

`BITRIX_CALLBACK_PHONE_FIELD` should be the deal field code that contains the client phone, for example `UF_CRM_1234567890`.

## Local Run

```bash
npm install
npm run build
npm start
```

Health check:

```bash
curl http://127.0.0.1:4000/health
```

## Bitrix24 Robot URL

Use this URL in the outgoing webhook robot:

```text
http://YOUR_SERVER_IP/integrations/uis-callback?secret=YOUR_SECRET
```

You do not need to pass `deal_id` in the URL if Bitrix24 sends the standard webhook payload with:

- `document_id[2]`
- `auth[client_endpoint]`
- `auth[access_token]`

## Ubuntu 22.04 Quick Deploy

```bash
apt update
apt install -y git curl nginx ca-certificates
cd /tmp
curl -fsSLO https://nodejs.org/dist/v24.14.1/node-v24.14.1-linux-x64.tar.xz
tar -xJf node-v24.14.1-linux-x64.tar.xz -C /usr/local --strip-components=1
mkdir -p /opt/uis-bitrix-callback-webhook
git clone YOUR_REPO_URL /opt/uis-bitrix-callback-webhook
cd /opt/uis-bitrix-callback-webhook
npm install
npm run build
```

Create env file:

```bash
cat >/etc/uis-bitrix-callback-webhook.env <<'EOF'
HOST=127.0.0.1
PORT=4000
BITRIX_WEBHOOK_SECRET=replace-with-random-secret
UIS_CALL_API_ACCESS_TOKEN=replace-with-uis-token
UIS_VIRTUAL_PHONE_NUMBER=74951234567
UIS_SCENARIO_ID=12345
BITRIX_CALLBACK_PHONE_FIELD=UF_CRM_CALLBACK_PHONE
EOF
```

Create systemd service:

```bash
cat >/etc/systemd/system/uis-bitrix-callback-webhook.service <<'EOF'
[Unit]
Description=UIS Bitrix Callback Webhook
After=network.target

[Service]
Type=simple
User=root
WorkingDirectory=/opt/uis-bitrix-callback-webhook
EnvironmentFile=/etc/uis-bitrix-callback-webhook.env
ExecStart=/usr/local/bin/node /opt/uis-bitrix-callback-webhook/dist/server.js
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable uis-bitrix-callback-webhook
systemctl restart uis-bitrix-callback-webhook
```

Create nginx config:

```bash
cat >/etc/nginx/sites-available/uis-bitrix-callback-webhook <<'EOF'
server {
    listen 80;
    server_name 155.212.247.172;

    location / {
        proxy_pass http://127.0.0.1:4000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
EOF
ln -sf /etc/nginx/sites-available/uis-bitrix-callback-webhook /etc/nginx/sites-enabled/uis-bitrix-callback-webhook
nginx -t
systemctl restart nginx
```

## Important

- Add your server IP to the UIS API allowlist
- Rotate the UIS token if it was exposed anywhere
- Generate `BITRIX_WEBHOOK_SECRET` yourself, for example:

```bash
openssl rand -hex 32
```
