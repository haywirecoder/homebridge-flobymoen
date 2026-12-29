'use strict';

const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const { test } = require('node:test');
const axios = require('axios');

// The plugin creates its own HTTP client when it loads, so replace it first.
const http = {};
let httpOptions;
axios.create = options => { httpOptions = options; return http; };

const EXPIRES = { token: 'token', tokenExpiration: 86400, tokenPayload: { user: { user_id: 'user' } } };
const named = () => new Proxy({}, { get: (target, name) => target[name] ??= { name } });

class FakeService {
    updateCharacteristic() { return this; }
    setCharacteristic() { return this; }
    getCharacteristic() { return { on() { return this; } }; }
    addLinkedService() {}
}

class FakeAccessory {
    services = new Map();
    constructor(displayName, UUID) { Object.assign(this, { displayName, UUID }); }
    getService(type) { return type.name === 'AccessoryInformation' ? new FakeService() : this.services.get(type); }
    addService(type) { this.services.set(type, new FakeService()); return this.services.get(type); }
    removeService() {}
}

const reading = id => ({
    id,
    nickname: id,
    deviceType: 'puck_oem',
    serialNumber: `serial-${id}`,
    location: { id: 'home' },
    lastHeardFromTime: new Date().toISOString(),
    notifications: { pending: { criticalCount: 0, warningCount: 0 } },
    telemetry: { current: { tempF: 68, humidity: 40 } },
    fwProperties: { telemetry_water: false },
    battery: { level: 90 },
    isConnected: true
});
const httpError = status => Object.assign(new Error(`status ${status}`), { response: { status } });

// Starts the platform the way Homebridge does. `broken` maps 'login', 'list' or a device id to an error status.
async function start(t, { devices = ['basement', 'kitchen'], cached = [], broken = {}, config = {} } = {}) {
    t.mock.timers.enable({ apis: ['setTimeout'] });

    const calls = { login: 0, list: 0 };
    const fail = name => { if (broken[name]) throw httpError(broken[name]); };
    http.post = async () => { calls.login++; fail('login'); return { data: EXPIRES }; };
    http.get = async url => {
        if (url.includes('/users/')) {
            calls.list++;
            fail('list');
            return { data: { locations: [{ id: 'home', devices: devices.map(id => ({ id })) }] } };
        }
        const id = url.split('/').pop();
        calls[id] = (calls[id] ?? 0) + 1;
        fail(id);
        return { data: reading(id) };
    };

    const names = new Set(cached);
    const api = Object.assign(new EventEmitter(), {
        platformAccessory: FakeAccessory,
        user: { persistPath: () => undefined },
        registerPlatformAccessories: (plugin, platform, list) => list.forEach(({ UUID }) => names.add(UUID)),
        unregisterPlatformAccessories: (plugin, platform, list) => list.forEach(({ UUID }) => names.delete(UUID))
    });
    let Platform;
    require('../index')({
        hap: { Service: named(), Characteristic: named(), uuid: { generate: id => id } },
        registerPlatform: (plugin, name, constructor) => { Platform = constructor; }
    });

    const log = { info() {}, warn() {}, debug() {}, error() {} };
    const platform = new Platform(log, { auth: { username: 'user', password: 'pass' }, disableCache: true, ...config }, api);
    for (const id of cached) platform.configureAccessory(new FakeAccessory(id, id));

    const settle = async () => { for (let i = 0; i < 100; i++) await Promise.resolve(); };
    api.emit('didFinishLaunching');
    await settle();

    return {
        broken, calls, platform,
        accessories: () => [...names].sort(),
        wait: async seconds => { t.mock.timers.tick(seconds * 1000); await settle(); }
    };
}

for (const [what, status] of [['login', 503], ['list', 503], ['list', 401]]) {
    test(`recovers when the ${what} request fails with ${status} at startup`, async t => {
        const home = await start(t, { cached: ['basement', 'kitchen'], broken: { [what]: status } });
        await home.wait(10);
        assert.equal(home.platform.flo.flo_devices.length, 0);
        assert.deepEqual(home.accessories(), ['basement', 'kitchen']);

        delete home.broken[what];
        await home.wait(20);
        assert.equal(home.platform.flo.flo_devices.length, 2);
        assert.deepEqual(home.accessories(), ['basement', 'kitchen']);

        const { basement } = home.calls;
        await home.wait(90);
        assert.equal(home.calls.basement, basement + 1, 'polling has started');
    });
}

test('logs in again when Flo rejects a token at startup', async t => {
    const home = await start(t, { broken: { list: 401 } });
    assert.equal(home.calls.login, 1);
    delete home.broken.list;
    await home.wait(10);
    assert.equal(home.calls.login, 2);
    assert.equal(home.platform.flo.flo_devices.length, 2);
});

test('keeps a sensor that fails to load, and adds it later', async t => {
    const home = await start(t, { cached: ['basement', 'kitchen'], broken: { basement: 502 } });
    assert.deepEqual(home.accessories(), ['basement', 'kitchen']);
    assert.deepEqual(home.platform.flo.flo_devices.map(({ deviceid }) => deviceid), ['kitchen']);

    delete home.broken.basement;
    await home.wait(10);
    assert.deepEqual(home.platform.flo.flo_devices.map(({ deviceid }) => deviceid), ['kitchen', 'basement']);
    assert.equal(home.platform.flo.listenerCount('kitchen'), 1, 'the working sensor is not set up twice');

    const { basement, kitchen } = home.calls;
    await home.wait(90);
    assert.equal(home.calls.basement, basement + 1);
    assert.equal(home.calls.kitchen, kitchen + 1, 'there is only one polling loop');
});

test('removes accessories that are excluded or no longer in the account', async t => {
    const home = await start(t, { cached: ['basement', 'kitchen', 'old'], config: { excludedDevices: ['serial-kitchen'] } });
    assert.deepEqual(home.accessories(), ['basement']);
    const { list } = home.calls;
    await home.wait(600);
    assert.equal(home.calls.list, list, 'no more attempts after everything has loaded');
});

test('waits at most five minutes between attempts', async t => {
    const home = await start(t, { broken: { list: 503 } });
    for (let i = 0; i < 6; i++) await home.wait(300);
    const { list } = home.calls;
    await home.wait(299);
    assert.equal(home.calls.list, list);
    await home.wait(1);
    assert.equal(home.calls.list, list + 1);
});

test('every request has a time limit', () => {
    assert.ok(httpOptions.timeout > 0);
});
