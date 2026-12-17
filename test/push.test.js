// Mobile push notifications: device registration and FCM HTTP v1 sends on open/click hits,
// against a local stand-in for Google's token endpoint and FCM.
// Run with: npm test
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 5198;
const MOCK_PORT = 5197;
const BASE = `http://127.0.0.1:${PORT}`;
const MOCK = `http://127.0.0.1:${MOCK_PORT}`;
const EMAIL = 'push@example.com';
const OTHER_EMAIL = 'other@example.com';
const PASSWORD = 'correct horse battery';
const ACCOUNT_ID = 'P1U2S3H4';
const DEAD_TOKEN = 'dead-device-token';

let workdir, server, mock, serverLog = '';
const fcmRequests = [];
const tokenRequests = [];
const {publicKey, privateKey} = crypto.generateKeyPairSync('rsa', {modulusLength: 2048});

function startMock() {
    return new Promise(resolve => {
        mock = http.createServer((req, res) => {
            let body = '';
            req.on('data', d => body += d);
            req.on('end', () => {
                if(req.url === '/token') {
                    tokenRequests.push(new URLSearchParams(body));
                    res.writeHead(200, {'Content-Type': 'application/json'});
                    res.end(JSON.stringify({access_token: 'mock-access-token', expires_in: 3600}));
                } else if(req.url === '/v1/projects/test-project/messages:send') {
                    const parsed = JSON.parse(body);
                    fcmRequests.push({auth: req.headers.authorization, message: parsed.message});
                    if(parsed.message.token === DEAD_TOKEN) {
                        res.writeHead(404, {'Content-Type': 'application/json'});
                        res.end(JSON.stringify({error: {code: 404, status: 'NOT_FOUND', details: [{'@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode: 'UNREGISTERED'}]}}));
                    } else {
                        res.writeHead(200, {'Content-Type': 'application/json'});
                        res.end(JSON.stringify({name: 'projects/test-project/messages/1'}));
                    }
                } else {
                    res.writeHead(404);
                    res.end();
                }
            });
        });
        mock.listen(MOCK_PORT, '127.0.0.1', resolve);
    });
}

function waitForServer() {
    return new Promise((resolve, reject) => {
        const deadline = Date.now() + 10000;
        const tick = async () => {
            try {
                await fetch(BASE + '/robots.txt');
                resolve();
            } catch(e) {
                if(Date.now() > deadline) reject(new Error('server did not start:\n' + serverLog));
                else setTimeout(tick, 100);
            }
        };
        tick();
    });
}

before(async () => {
    await startMock();
    workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'mailspring-api-push-test-'));
    for(const f of ['index.js', 'manage.js', 'push.js', 'package.json']) fs.copyFileSync(path.join(ROOT, f), path.join(workdir, f));
    fs.cpSync(path.join(ROOT, 'static'), path.join(workdir, 'static'), {recursive: true});
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(workdir, 'node_modules'));

    const serviceAccountFile = path.join(workdir, 'service-account.json');
    fs.writeFileSync(serviceAccountFile, JSON.stringify({
        type: 'service_account',
        project_id: 'test-project',
        client_email: 'push@test-project.iam.gserviceaccount.com',
        private_key: privateKey.export({type: 'pkcs8', format: 'pem'}),
        token_uri: `${MOCK}/token`
    }));

    for(const email of [EMAIL, OTHER_EMAIL]) {
        execFileSync('node', ['manage.js', 'user', 'add', '--fullName', 'Push Tester', '--email', email, '--password', PASSWORD], {cwd: workdir});
    }
    server = spawn('node', ['index.js'], {cwd: workdir, env: {
        ...process.env,
        API_PORT: String(PORT),
        LOG_LEVEL: 'debug',
        FCM_SERVICE_ACCOUNT_FILE: serviceAccountFile,
        FCM_API_URL: MOCK
    }});
    server.stdout.on('data', d => serverLog += d);
    server.stderr.on('data', d => serverLog += d);
    await waitForServer();
});

after(() => {
    server.kill();
    mock.close();
    fs.rmSync(workdir, {recursive: true, force: true});
});

async function login(email) {
    const resp = await fetch(BASE + '/login', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({emailAddress: email, password: PASSWORD})
    });
    assert.equal(resp.status, 200);
    return (await resp.json()).token;
}

function api(token, p, {method = 'GET', body} = {}) {
    return fetch(BASE + p, {
        method,
        headers: {
            Authorization: 'Basic ' + Buffer.from(token + ':').toString('base64'),
            'Content-Type': 'application/json'
        },
        body: body === undefined ? undefined : JSON.stringify(body)
    });
}

const encodeOpenTrackingToken = params =>
    Buffer.from(JSON.stringify(params)).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function waitFor(predicate, timeout = 3000) {
    const deadline = Date.now() + timeout;
    while(Date.now() < deadline) {
        const found = predicate();
        if(found) return found;
        await new Promise(r => setTimeout(r, 25));
    }
    throw new Error('timed out; FCM requests: ' + JSON.stringify(fcmRequests) + '\n' + serverLog);
}

test('device registration requires a session and a token', async () => {
    const anonymous = await fetch(BASE + '/api/push/devices', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({token: 'x'})});
    assert.equal(anonymous.status, 401);

    const token = await login(EMAIL);
    assert.equal((await api(token, '/api/push/devices', {method: 'POST', body: {}})).status, 400);
    const ok = await api(token, '/api/push/devices', {method: 'POST', body: {token: 'device-a'}});
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), {success: true, enabled: true});
});

test('open and click hits push a data message to every device of the identity', async () => {
    const token = await login(EMAIL);
    await api(token, '/api/push/devices', {method: 'POST', body: {token: 'device-a'}});
    await api(token, '/api/push/devices', {method: 'POST', body: {token: 'device-b'}});
    const otherToken = await login(OTHER_EMAIL);
    await api(otherToken, '/api/push/devices', {method: 'POST', body: {token: 'device-other'}});

    const hmid = 'PUSH-OPEN@getmailspring.com';
    await api(token, `/metadata/${ACCOUNT_ID}/MSGPUSH/open-tracking`, {method: 'POST', body: {objectType: 'message', version: 1, value: {uid: hmid, open_count: 0, open_data: []}}});
    await api(token, `/metadata/${ACCOUNT_ID}/MSGPUSH/link-tracking`, {method: 'POST', body: {objectType: 'message', version: 1, value: {uid: hmid, links: [{url: 'https://example.com/a', click_count: 0, click_data: []}]}}});

    fcmRequests.length = 0;
    const pixel = await fetch(`${BASE}/o/${encodeOpenTrackingToken({messageId: hmid, accountId: ACCOUNT_ID, recipient: 'bob@example.com'})}.png`);
    assert.equal(pixel.status, 200);
    await waitFor(() => fcmRequests.length >= 2);
    await new Promise(r => setTimeout(r, 200));

    assert.deepEqual(fcmRequests.map(r => r.message.token).sort(), ['device-a', 'device-b']);
    for(const r of fcmRequests) {
        assert.equal(r.auth, 'Bearer mock-access-token');
        assert.equal(r.message.android.priority, 'high');
        assert.equal(r.message.notification, undefined);
        assert.equal(r.message.data.type, 'open');
        assert.equal(r.message.data.accountId, ACCOUNT_ID);
        assert.equal(r.message.data.messageId, hmid);
        assert.equal(r.message.data.recipient, 'bob@example.com');
        assert.equal(r.message.data.count, '1');
        assert.match(r.message.data.timestamp, /^\d+$/);
    }

    fcmRequests.length = 0;
    const click = await fetch(`${BASE}/link/${encodeURIComponent(hmid)}/0?redirect=${encodeURIComponent('https://example.com/a')}&recipient=${encodeURIComponent(Buffer.from('bob@example.com').toString('base64'))}`, {redirect: 'manual'});
    assert.equal(click.status, 302);
    await waitFor(() => fcmRequests.length >= 2);
    for(const r of fcmRequests) {
        assert.equal(r.message.data.type, 'click');
        assert.equal(r.message.data.url, 'https://example.com/a');
        assert.equal(r.message.data.count, '1');
        assert.equal(r.message.data.recipient, 'bob@example.com');
    }
});

test('the service account JWT is signed with the private key and asks for the FCM scope', async () => {
    await waitFor(() => tokenRequests.length >= 1);
    // One exchange serves every send until the access token nears expiry.
    assert.equal(tokenRequests.length, 1);
    const params = tokenRequests[0];
    assert.equal(params.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');

    const [header, claims, signature] = params.get('assertion').split('.');
    const valid = crypto.verify('RSA-SHA256', Buffer.from(`${header}.${claims}`), publicKey, Buffer.from(signature, 'base64url'));
    assert.ok(valid);
    const decoded = JSON.parse(Buffer.from(claims, 'base64url').toString());
    assert.equal(decoded.iss, 'push@test-project.iam.gserviceaccount.com');
    assert.equal(decoded.scope, 'https://www.googleapis.com/auth/firebase.messaging');
    assert.equal(decoded.aud, `${MOCK}/token`);
});

test('a token FCM reports as UNREGISTERED is removed', async () => {
    const token = await login(EMAIL);
    await api(token, '/api/push/devices', {method: 'POST', body: {token: DEAD_TOKEN}});

    const hmid = 'PUSH-DEAD@getmailspring.com';
    await api(token, `/metadata/${ACCOUNT_ID}/MSGDEAD/open-tracking`, {method: 'POST', body: {objectType: 'message', version: 1, value: {uid: hmid, open_count: 0, open_data: []}}});

    fcmRequests.length = 0;
    await fetch(`${BASE}/o/${encodeOpenTrackingToken({messageId: hmid, accountId: ACCOUNT_ID})}.png`);
    await waitFor(() => serverLog.includes('Removed a push device'));

    fcmRequests.length = 0;
    await fetch(`${BASE}/o/${encodeOpenTrackingToken({messageId: hmid, accountId: ACCOUNT_ID})}.png`);
    await waitFor(() => fcmRequests.length >= 2);
    await new Promise(r => setTimeout(r, 200));
    assert.ok(!fcmRequests.some(r => r.message.token === DEAD_TOKEN));
});

test('a device can be unregistered only by its own identity', async () => {
    const token = await login(EMAIL);
    const otherToken = await login(OTHER_EMAIL);
    await api(token, '/api/push/devices', {method: 'POST', body: {token: 'device-c'}});

    await api(otherToken, '/api/push/devices', {method: 'DELETE', body: {token: 'device-c'}});
    const hmid = 'PUSH-UNREG@getmailspring.com';
    await api(token, `/metadata/${ACCOUNT_ID}/MSGUNREG/open-tracking`, {method: 'POST', body: {objectType: 'message', version: 1, value: {uid: hmid, open_count: 0, open_data: []}}});

    fcmRequests.length = 0;
    await fetch(`${BASE}/o/${encodeOpenTrackingToken({messageId: hmid, accountId: ACCOUNT_ID})}.png`);
    await waitFor(() => fcmRequests.some(r => r.message.token === 'device-c'));

    const del = await api(token, '/api/push/devices', {method: 'DELETE', body: {token: 'device-c'}});
    assert.equal(del.status, 200);
    fcmRequests.length = 0;
    await fetch(`${BASE}/o/${encodeOpenTrackingToken({messageId: hmid, accountId: ACCOUNT_ID})}.png`);
    await waitFor(() => fcmRequests.length >= 2);
    await new Promise(r => setTimeout(r, 200));
    assert.ok(!fcmRequests.some(r => r.message.token === 'device-c'));
});
