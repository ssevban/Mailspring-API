// Push notifications to the mobile app over FCM HTTP v1, authenticated with a Firebase
// service account (https://firebase.google.com/docs/cloud-messaging/send/v1-api).
// Disabled unless FCM_SERVICE_ACCOUNT_FILE points at the service account JSON.
import crypto from 'crypto';
import fs from 'fs';

const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';

// FCM answers these for a token that will never work again; anything else (quota, 5xx,
// network) is transient and the token stays.
// https://firebase.google.com/docs/reference/fcm/rest/v1/ErrorCode
const DEAD_TOKEN_ERRORS = ['UNREGISTERED', 'SENDER_ID_MISMATCH'];

function base64url(input) {
    return Buffer.from(input).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function createFcmSender({serviceAccountFile, apiUrl, logger}) {
    const account = JSON.parse(fs.readFileSync(serviceAccountFile, 'utf8'));
    for(const key of ['project_id', 'client_email', 'private_key', 'token_uri']) {
        if(!account[key]) throw new Error(`FCM service account file is missing "${key}"`);
    }
    let cachedToken = null;
    let pendingExchange = null;

    async function exchangeToken() {
        const now = Math.floor(Date.now() / 1000);
        const header = base64url(JSON.stringify({alg: 'RS256', typ: 'JWT'}));
        const claims = base64url(JSON.stringify({
            iss: account.client_email,
            scope: FCM_SCOPE,
            aud: account.token_uri,
            iat: now,
            exp: now + 3600
        }));
        const signature = crypto.sign('RSA-SHA256', Buffer.from(`${header}.${claims}`), account.private_key);
        const assertion = `${header}.${claims}.${base64url(signature)}`;

        const resp = await fetch(account.token_uri, {
            method: 'POST',
            headers: {'Content-Type': 'application/x-www-form-urlencoded'},
            body: new URLSearchParams({grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion})
        });
        const body = await resp.json().catch(() => ({}));
        if(!resp.ok || !body.access_token) {
            throw new Error(`FCM token exchange failed: ${resp.status} ${JSON.stringify(body)}`);
        }
        cachedToken = {value: body.access_token, expiresAt: Date.now() + (body.expires_in || 3600) * 1000};
        return cachedToken.value;
    }

    // An open fans out to every device at once; they share one exchange.
    function accessToken() {
        if(cachedToken && cachedToken.expiresAt > Date.now() + 60000) return Promise.resolve(cachedToken.value);
        if(!pendingExchange) {
            pendingExchange = exchangeToken().finally(() => { pendingExchange = null; });
        }
        return pendingExchange;
    }

    // Resolves to 'sent', 'dead' (the token should be forgotten) or 'failed'.
    async function send(deviceToken, data) {
        const resp = await fetch(`${apiUrl}/v1/projects/${account.project_id}/messages:send`, {
            method: 'POST',
            headers: {Authorization: `Bearer ${await accessToken()}`, 'Content-Type': 'application/json'},
            // Data-only, so the app builds the notification itself; high priority so Doze
            // delivers it immediately.
            body: JSON.stringify({message: {token: deviceToken, data, android: {priority: 'high'}}})
        });
        if(resp.ok) return 'sent';

        const body = await resp.json().catch(() => ({}));
        const details = (body.error && body.error.details) || [];
        const errorCode = details.map(d => d.errorCode).find(Boolean) || (body.error && body.error.status);
        if(DEAD_TOKEN_ERRORS.includes(errorCode)) return 'dead';
        logger.warn(`FCM send failed: ${resp.status} ${errorCode || ''}`);
        return 'failed';
    }

    return {send};
}

// Values in an FCM data payload must be strings.
export function trackingPushData({type, accountId, messageId, recipient, count, url, timestamp}) {
    const data = {
        type,
        accountId: String(accountId),
        messageId: String(messageId),
        recipient: recipient || '',
        count: String(count),
        timestamp: String(timestamp)
    };
    if(url) data.url = url;
    return data;
}
