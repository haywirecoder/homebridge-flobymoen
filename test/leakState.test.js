'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const axios = require('axios');

// The plugin creates its own HTTP client when it loads, so replace it first.
const http = {};
axios.create = () => http;

const FloEngine = require('../flomain');
const WaterSensor = require('../accessories/waterSensor');

const START = Date.now() - 10 * 60000;
const HOUR = 3600000;
const Characteristic = {
    LeakDetected: { LEAK_DETECTED: 1, LEAK_NOT_DETECTED: 0 },
    StatusTampered: { TAMPERED: 1, NOT_TAMPERED: 0 }
};
for (const name of ['Manufacturer', 'Model', 'SerialNumber', 'FirmwareRevision', 'StatusLowBattery', 'BatteryLevel']) {
    Characteristic[name] = { name };
}
const Service = { AccessoryInformation: 'info', LeakSensor: 'leak', Battery: 'battery' };

// What Flo returns for one leak sensor.
const reading = ({ minute = 0, water = false, critical = 0, start = START }) => ({
    id: 'sensor',
    nickname: 'Basement',
    deviceType: 'puck_oem',
    location: { id: 'home' },
    lastHeardFromTime: new Date(start + minute * 60000).toISOString(),
    notifications: { pending: { criticalCount: critical, warningCount: 0 } },
    telemetry: { current: { tempF: 68, humidity: 40 } },
    fwProperties: { telemetry_water: water },
    battery: { level: 90 },
    isConnected: true
});

class FakeService {
    values = new Map();
    updateCharacteristic(characteristic, value) { this.values.set(characteristic, value); return this; }
    setCharacteristic(characteristic, value) { return this.updateCharacteristic(characteristic, value); }
    getCharacteristic() { return { on() { return this; } }; }
    addLinkedService() {}
}

// Starts the plugin's engine and sensor against a fake Flo API.
async function start(first, clearOnNoLeak = false) {
    const log = { info() {}, warn() {}, debug() {}, error(...args) { assert.fail(args.join(' ')); } };
    const flo = new FloEngine(log, { auth: { username: 'user', password: 'pass' } });
    let current = first;

    flo.auth_token = { token: 'token', user_id: 'user', expiry: Date.now() + HOUR, header: { headers: {} } };
    http.get = async url => ({
        data: structuredClone(url.includes('/users/') ? { locations: [{ id: 'home', devices: [{ id: 'sensor' }] }] } : current)
    });
    await flo.discoverDevices();

    const services = { info: new FakeService(), leak: new FakeService(), battery: new FakeService() };
    const sensor = new WaterSensor(flo, flo.flo_devices[0], log, { clearOnNoLeak, showTemperatureAndHumidity: false },
        Service, Characteristic, { generate: id => id });
    sensor.setAccessory({ getService: name => services[name] });

    return {
        flo,
        leak: () => services.leak.values.get(Characteristic.LeakDetected) === 1,
        tampered: () => services.leak.values.get(Characteristic.StatusTampered) === 1,
        poll: async next => { current = reading(next); assert.equal(await flo.refreshDevice(0), true); }
    };
}

test('clears the leak when the alert is cleared before the sensor checks in again', async () => {
    const home = await start(reading({}));
    assert.equal(home.leak(), false);
    await home.poll({ minute: 1, water: true, critical: 1 });
    assert.equal(home.leak(), true);
    await home.poll({ minute: 2, critical: 1 });
    assert.equal(home.leak(), true, 'the alert is still open');
    await home.poll({ minute: 2 });
    assert.equal(home.leak(), false);
});

test('keeps reporting a leak while the sensor is wet, even if the alert is cleared', async () => {
    const home = await start(reading({ water: true, critical: 1 }));
    await home.poll({ water: true });
    assert.equal(home.leak(), true);
});

test('follows only the water reading when clearOnNoLeak is on', async () => {
    const home = await start(reading({ critical: 1 }), true);
    assert.equal(home.leak(), false);
    await home.poll({ minute: 1, water: true, critical: 1 });
    assert.equal(home.leak(), true);
    await home.poll({ minute: 2, critical: 1 });
    assert.equal(home.leak(), false);
});

test('reports a change in the water reading without a new check-in time', async () => {
    const home = await start(reading({}), true);
    await home.poll({ water: true });
    assert.equal(home.leak(), true);
});

for (const clearOnNoLeak of [false, true]) {
    test(`reports a sensor that is already wet at startup (clearOnNoLeak: ${clearOnNoLeak})`, async () => {
        const home = await start(reading({ water: true, critical: 1 }), clearOnNoLeak);
        assert.equal(home.leak(), true);
    });
}

test('does not update HomeKit when nothing changed', async () => {
    const home = await start(reading({}));
    let updates = 0;
    home.flo.on('sensor', () => updates++);
    await home.poll({});
    assert.equal(updates, 0);
});

test('clearing an alert does not bring an offline sensor back online', async () => {
    const old = { start: START - 5 * HOUR };
    const home = await start(reading({ ...old, critical: 1 }));
    await home.poll({ ...old, critical: 1 });
    assert.equal(home.tampered(), true);
    await home.poll(old);
    assert.equal(home.leak(), false);
    assert.equal(home.tampered(), true);
    await home.poll({ ...old, minute: 299 });
    assert.equal(home.tampered(), false);
});
