// Run with: node --test scripts/test_receivable_notifications.cjs
// Execute the page's real script with a simulated DOM and HTTP responses.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const root = path.resolve(__dirname, '..');
const page = fs.readFileSync(path.join(root, 'adm/templates/adm/receivable.html'), 'utf8');
const base = fs.readFileSync(path.join(root, 'adm/templates/adm/base/base.html'), 'utf8');
const source = page.split('{% block extrajs %}')[1].split('<script>')[1].split('</script>')[0]
    .replace(/{% url ["']adm:([^"']+)["'] %}/g, '/$1');
const statusUrl = '/receivable_notifications_status';
const controlUrl = '/receivable_notifications_control';
const buttons = [
    ['send-cobranza-button', 'receivable_send_cobranza', 'due_today'],
    ['send-due-tomorrow-button', 'receivable_send_due_tomorrow', 'due_tomorrow'],
    ['send-due-5-days-button', 'receivable_send_due_5_days', 'due_5_days'],
    ['send-overdue-pending-button', 'receivable_send_overdue_pending', 'overdue_pending'],
];
const settle = async () => {
    for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve));
};
const job = (key, status = 'running') => ({ job_key: key, status, totals: {}, recipients: [] });

async function setup() {
    const elements = new Map();
    for (const [, id] of page.matchAll(/\bid="([^"]+)"/g)) {
        elements.set(id, {
            innerHTML: '', textContent: '', listeners: {},
            querySelector: () => ({ value: 'form-csrf' }),
            addEventListener(event, handler) { this.listeners[event] = handler; },
        });
    }
    const state = { jobs: {}, calls: [], shown: 0, timers: new Set(), fail: null };
    const context = {
        document: {
            cookie: '',
            querySelectorAll: () => [],
            querySelector: () => ({ value: 'form-csrf' }),
            getElementById: id => {
                assert.ok(elements.has(id), `Missing page element: ${id}`);
                return elements.get(id);
            },
        },
        console: { error() {} },
        setInterval(callback) { state.timers.add(callback); return callback; },
        clearInterval(callback) { state.timers.delete(callback); },
        fetch: async (url, options = {}) => {
            state.calls.push({ url, ...options });
            if (state.fail === url) return { ok: false, json: async () => ({ success: false }) };
            let data = { success: true, message: 'Iniciado' };
            if (url === statusUrl) {
                data = { success: true, jobs: state.jobs,
                    has_running: Object.values(state.jobs).some(j => ['running', 'paused'].includes(j.status)) };
            } else if (url === '/receivable_notify_all') {
                state.jobs.due_today = job('due_today');
            } else if (url !== controlUrl) {
                const button = buttons.find(([, endpoint]) => url === '/' + endpoint);
                assert.ok(button, `Unexpected endpoint: ${url}`);
                state.jobs[button[2]] = job(button[2]);
            }
            return { ok: true, json: async () => data };
        },
    };
    // Model the actual base template order, so moving Bootstrap below extrajs fails.
    if (base.indexOf('/js/bootstrap.bundle.min.js') < base.indexOf('{% block extrajs %}')) {
        context.bootstrap = { Modal: class { show() { state.shown++; } } };
    }
    vm.runInNewContext(source, context);
    await settle();
    state.calls.length = 0;
    return {
        state, elements,
        async click(id, event = 'click') {
            assert.equal(typeof elements.get(id).listeners[event], 'function', `${id} must be connected`);
            await elements.get(id).listeners[event]({ preventDefault() {} });
            await settle();
        },
    };
}

for (const [id, endpoint, key] of buttons) {
    test(`${id}: sends the correct request and controls the newly selected job`, async () => {
        const ui = await setup();
        // Select an old completed job before starting the requested one.
        ui.state.jobs.due_today = job('due_today', 'completed');
        await ui.click('send-cobranza-button');
        ui.state.jobs.due_today.status = 'completed';
        ui.state.calls.length = 0;
        await ui.click(id);
        const request = ui.state.calls.find(call => call.method === 'POST');
        assert.equal(request.url, '/' + endpoint);
        assert.equal(request.headers['X-CSRFToken'], 'form-csrf');
        assert.equal(request.body, '{}');
        assert.ok(ui.state.shown > 0);
        for (const [control, action] of [['job-pause-btn', 'pause'], ['job-resume-btn', 'resume'], ['job-stop-btn', 'stop']]) {
            await ui.click(control);
            const controlRequest = ui.state.calls.filter(call => call.url === controlUrl).at(-1);
            assert.deepEqual(JSON.parse(controlRequest.body), { job_key: key, action });
            assert.equal(controlRequest.headers['X-CSRFToken'], 'form-csrf');
        }
    });

    test(`${id}: an existing job prevents another send`, async () => {
        const ui = await setup();
        ui.state.jobs.due_5_days = job('due_5_days', 'paused');
        await ui.click(id);
        assert.equal(ui.state.calls.some(call => call.method === 'POST'), false);
        assert.match(ui.elements.get('cobranza-status').innerHTML, /proceso en ejecución/);
        assert.equal(ui.state.shown, 1);
    });

    test(`${id}: request failures are visible`, async () => {
        const ui = await setup();
        ui.state.fail = '/' + endpoint;
        await ui.click(id);
        assert.match(ui.elements.get('cobranza-status').innerHTML, /alert-danger/);
    });
}

test('Notificar todos starts its endpoint and selects an active job instead of the old one', async () => {
    const ui = await setup();
    await ui.click('send-due-tomorrow-button');
    ui.state.jobs.due_tomorrow.status = 'completed';
    await ui.click('notify-all-form', 'submit');
    const request = ui.state.calls.find(call => call.url === '/receivable_notify_all');
    assert.equal(request.method, 'POST');
    assert.equal(request.headers['X-CSRFToken'], 'form-csrf');
    assert.deepEqual(JSON.parse(request.body), { force: true });
    await ui.click('job-pause-btn');
    const control = ui.state.calls.filter(call => call.url === controlUrl).at(-1);
    assert.equal(JSON.parse(control.body).job_key, 'due_today');
});

test('Notificar todos reports request failures', async () => {
    const ui = await setup();
    ui.state.fail = '/receivable_notify_all';
    await ui.click('notify-all-form', 'submit');
    assert.match(ui.elements.get('cobranza-status').innerHTML, /alert-danger/);
});

test('Status failures prevent starting an unverified duplicate job', async () => {
    const ui = await setup();
    ui.state.fail = statusUrl;
    await ui.click('send-due-tomorrow-button');
    assert.equal(ui.state.calls.some(call => call.method === 'POST'), false);
    assert.match(ui.elements.get('cobranza-status').textContent, /No se pudo verificar/);
});

test('Control errors appear inside the modal', async () => {
    const ui = await setup();
    await ui.click('send-due-tomorrow-button');
    ui.state.fail = controlUrl;
    await ui.click('job-pause-btn');
    assert.match(ui.elements.get('notification-job-summary').textContent, /No se pudo cambiar/);
});

test('Opening and closing progress starts and stops polling', async () => {
    const ui = await setup();
    await ui.click('notificationProgressModal', 'shown.bs.modal');
    assert.equal(ui.state.timers.size, 1);
    await ui.click('notificationProgressModal', 'hidden.bs.modal');
    assert.equal(ui.state.timers.size, 0);
});
