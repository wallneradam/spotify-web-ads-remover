const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const { setImmediate: nextTurn } = require('node:timers/promises');

function deferred() {
    let resolve, reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
}

function fixture() {
    const calls = [];
    const headers = deferred();
    const body = deferred();
    const track = uri => ({ metadata: { uri, name: uri } });
    const state = (id, index) => ({ state_id: id, track: index,
        transitions: { advance: null }, restrictions: {}, disallow_seeking: false });
    const current = { state_machine_id: 'current',
        tracks: [track('spotify:track:music'), track('spotify:ad:pending')],
        states: [state('music', 0), state('ad', 1)] };
    const future = { state_machine_id: 'future', tracks: [track('spotify:track:next')],
        states: [state('filler-0', 0), state('filler-1', 0), state('next', 0)] };
    const context = vm.createContext({
        console: { log() {}, error() {} }, structuredClone,
        MutationObserver: class { observe() {} }, CustomEvent: class {},
        document: { documentElement: {}, dispatchEvent() {} }, setTimeout() {},
        wsHook: {}, window: { fetch(url, init) {
            const request = JSON.parse(init.body);
            calls.push(request.state_ref);
            if (request.state_ref.state_id === 'ad') {
                return Promise.resolve({ status: 200, json: async () => ({
                    state_machine: future, updated_state_ref: { state_index: 2 }
                }) });
            }
            return headers.promise;
        } }
    });
    const injected = path.join(__dirname, '..', 'injected');
    vm.runInContext(fs.readFileSync(path.join(injected, 'utils.js'), 'utf8'), context);
    vm.runInContext(fs.readFileSync(process.env.AD_REMOVAL_SOURCE ||
        path.join(injected, 'ads_removal.js'), 'utf8'), context);
    return { context, current, calls, headers, body };
}

test('playback queue waits for restoration headers and JSON', async () => {
    const { context, current, calls, headers, body } = fixture();
    let finished = false;
    let followingStarted = false;
    const manipulation = context.statesManipuationQueue.enqueue(async () => {
        const result = await context.manipulateStateMachine(current, 0, false);
        finished = true;
        return result;
    });
    const following = context.statesManipuationQueue.enqueue(async () => { followingStarted = true; });
    try {
        await nextTurn();
        assert.equal(calls.length, 2);
        assert.equal(calls[1].state_machine_id, 'current');
        assert.equal(calls[1].state_id, 'music');
        assert.equal(finished, false);
        assert.equal(followingStarted, false);
        headers.resolve({ status: 200, json: () => body.promise });
        await nextTurn();
        assert.equal(finished, false, 'Restoration includes reading its response body');
        assert.equal(followingStarted, false);
    } finally {
        headers.resolve({ status: 200, json: () => body.promise });
        body.resolve({ state_machine: current, updated_state_ref: { state_index: 0 } });
        await Promise.all([manipulation, following]);
    }
    assert.equal(finished, true);
    assert.equal(followingStarted, true);
});

test('restoration failure reaches the caller and releases the queued operation', async () => {
    const { context, current, headers, body } = fixture();
    const manipulation = context.statesManipuationQueue.enqueue(
        () => context.manipulateStateMachine(current, 0, false));
    const rejection = assert.rejects(manipulation, /restore response failed/);
    let followingStarted = false;
    const following = context.statesManipuationQueue.enqueue(async () => { followingStarted = true; });
    await nextTurn();
    headers.resolve({ status: 200, json: () => body.promise });
    body.reject(new Error('restore response failed'));
    await rejection;
    await following;
    assert.equal(followingStarted, true);
});

function replacementFixture() {
    const requests = [];
    let response = {};
    const context = vm.createContext({
        console: { log() {}, error() {} }, structuredClone,
        MutationObserver: class { observe() {} }, CustomEvent: class {},
        document: { documentElement: {}, dispatchEvent() {} }, setTimeout() {},
        wsHook: {}, window: { fetch: async (url, init) => {
            requests.push({ url, body: JSON.parse(init.body) });
            return new Response(JSON.stringify(response));
        } }
    });
    const injected = path.join(__dirname, '..', 'injected');
    vm.runInContext(fs.readFileSync(path.join(injected, 'utils.js'), 'utf8'), context);
    vm.runInContext(fs.readFileSync(process.env.AD_REMOVAL_SOURCE ||
        path.join(injected, 'ads_removal.js'), 'utf8'), context);
    const client = { state_machine_id: 'old-machine',
        state_id: '_future_+music-machine+music-state', paused: false };
    const server = { state_machine_id: 'music-machine', state_id: 'music-state', paused: false };
    const command = previous => ({ type: 'replace_state', prev_state_ref: { ...previous },
        state_ref: { state_index: 2, paused: false }, state_machine: {
            state_machine_id: 'replacement',
            tracks: [{ metadata: { uri: 'spotify:track:next', name: 'Next song' } }],
            states: [0, 1, 2].map(index => ({ state_id: `next-${index}`, track: 0,
                transitions: { advance: null }, restrictions: {}, disallow_seeking: false }))
        } });
    const fetchState = async (ref, source = 'progress', commands, reader = 'json', update = {}) => {
        response = commands ? { commands } : update;
        const result = await context.window.fetch('https://spclient.wg.spotify.com/track-playback/v1/devices/test/' +
            (commands ? 'state_conflict' : 'state'), { method: 'PUT', headers: {},
            body: JSON.stringify({ state_ref: ref, debug_source: source, rejected_state_refs: [] }) });
        return result[reader]();
    };
    const socketCommand = async (previous, payload = command(previous)) => {
        const event = { data: JSON.stringify({ payloads: [payload] }) };
        return JSON.parse((await context.wsHook.after(event)).data).payloads[0];
    };
    // Spotify's _isCurrentStateRef compares all three fields without alias normalization.
    const acceptedBySDK = (previous, current = client) =>
        previous.state_machine_id === current.state_machine_id &&
        previous.state_id === current.state_id && previous.paused === current.paused;
    return { requests, client, server, command, fetchState, socketCommand, acceptedBySDK, getStates: context.getStates };
}

test('conflict recovery uses the SDK predecessor for a translated future state', async () => {
    const f = replacementFixture();
    const result = await f.fetchState(f.client, 'progress', [f.command(f.server)]);
    assert.equal(f.requests[0].body.state_ref.state_machine_id, f.server.state_machine_id);
    assert.equal(f.requests[0].body.state_ref.state_id, f.server.state_id);
    assert.equal(f.acceptedBySDK(result.commands[0].prev_state_ref), true,
        'A recovered music command must load instead of generating another state_conflict');
    assert.equal(result.commands[0].state_machine.tracks[0].metadata.uri, 'spotify:track:next');
    assert.equal(result.commands[0].state_machine.states[2].state_id, 'next-2');
    assert.equal(f.client.state_id, '_future_+music-machine+music-state');
});

test('regular state updates still retain the requested client ID', async () => {
    const f = replacementFixture();
    const update = await f.fetchState(f.client, 'progress', null, 'json', {
        state_machine: f.command(f.client).state_machine, updated_state_ref: { state_index: 2 }
    });
    assert.equal(update.state_machine.states[update.updated_state_ref.state_index].state_id, f.client.state_id);
});

test('modify_current_state after conflict recovery addresses the selected song', async () => {
    const f = replacementFixture();
    const result = await f.fetchState(f.client, 'state_conflict', [f.command(f.server)]);
    const { state_machine: machine, state_ref: target } = result.commands[0];
    await f.fetchState({
        state_machine_id: machine.state_machine_id,
        state_id: machine.states[target.state_index].state_id,
        paused: target.paused
    }, 'modify_current_state');
    assert.deepEqual(f.requests.at(-1).body.state_ref, {
        state_machine_id: 'replacement', state_id: 'next-2', paused: false
    });
});

test('dealer replacement uses the SDK predecessor for a translated future state', async () => {
    const f = replacementFixture();
    await f.fetchState(f.client);
    const result = await f.socketCommand(f.server);
    assert.equal(f.acceptedBySDK(result.prev_state_ref), true);
});

for (const [field, value] of [['state_machine_id', 'another-machine'], ['state_id', 'another-state'], ['paused', true]]) {
    test(`replacement preserves an unrelated predecessor ${field}`, async () => {
        const f = replacementFixture();
        await f.fetchState(f.client);
        const previous = { ...f.server, [field]: value };
        const socket = await f.socketCommand(previous);
        const conflict = await f.fetchState(f.client, 'progress', [f.command(previous)]);
        for (const result of [socket, conflict.commands[0]]) {
            assert.deepEqual(JSON.parse(JSON.stringify(result.prev_state_ref)), previous);
            assert.equal(f.acceptedBySDK(result.prev_state_ref), false);
        }
    });
}

test('normal playback clears an older alias for the same server state', async () => {
    const f = replacementFixture();
    await f.fetchState(f.client);
    await f.fetchState(f.server);
    const result = await f.socketCommand(f.server);
    assert.equal(f.acceptedBySDK(result.prev_state_ref, f.server), true);
});

test('ended-track finalization does not replace the active SDK alias', async () => {
    const f = replacementFixture();
    await f.fetchState(f.client);
    await f.fetchState({ ...f.client, state_machine_id: 'ended-machine' }, 'track_data_finalized');
    const result = await f.socketCommand(f.server);
    assert.equal(f.acceptedBySDK(result.prev_state_ref), true);
});

test('a newer client alias for the same server state replaces the older one', async () => {
    const f = replacementFixture();
    await f.fetchState(f.client);
    const newer = { ...f.client, state_machine_id: 'newer-machine' };
    await f.fetchState(newer);
    const result = await f.socketCommand(f.server);
    assert.equal(f.acceptedBySDK(result.prev_state_ref, newer), true);
    assert.equal(f.acceptedBySDK(result.prev_state_ref, f.client), false);
});

test('a normal ended-track report does not retire the active alias', async () => {
    const f = replacementFixture();
    await f.fetchState(f.client);
    await f.fetchState(f.server, 'track_data_finalized');
    const result = await f.socketCommand(f.server);
    assert.equal(f.acceptedBySDK(result.prev_state_ref), true);
});

test('alias history remains bounded and retains the newest reference', async () => {
    const f = replacementFixture();
    await f.fetchState(f.client);
    for (let index = 0; index < 64; index++) {
        await f.fetchState({ ...f.client, state_id: `_future_+music-machine+other-${index}` });
    }
    const old = await f.socketCommand(f.server);
    assert.deepEqual(old.prev_state_ref, f.server);
    const newest = await f.socketCommand({ ...f.server, state_id: 'other-63' });
    assert.equal(newest.prev_state_ref.state_id, '_future_+music-machine+other-63');
});

test('text reader receives the rewritten playback state', async () => {
    const f = replacementFixture();
    const result = JSON.parse(await f.fetchState(f.client, 'progress', [f.command(f.server)], 'text'));
    assert.equal(result.commands[0].state_machine.states[2].state_id, 'next-2');
    assert.ok(f.acceptedBySDK(result.commands[0].prev_state_ref));
});

test('updates without a state ID reach the original fetch', async () => {
    const f = replacementFixture();
    for (const reference of [null, {}, undefined]) {
        assert.deepEqual(await f.fetchState(reference, 'video_visibility_changed'), {});
    }
    assert.equal(f.requests.length, 3);
});

async function advanceMusic(f, client, source, machine, stateID) {
    const next = f.command(client).state_machine;
    next.state_machine_id = machine;
    next.states[2].state_id = stateID;
    const update = await f.fetchState(client, source, null, 'json', {
        state_machine: next, updated_state_ref: { state_index: 2, paused: false }
    });
    return { state_machine_id: update.state_machine.state_machine_id,
        state_id: update.state_machine.states[2].state_id, paused: false };
}

test('switching playlists after an ad keeps the new target and translates only the predecessor', async () => {
    const { context, current, headers } = fixture();
    headers.resolve({ status: 200, json: async () => ({
        state_machine: current, updated_state_ref: { state_index: 0 }
    }) });
    const skipped = await context.manipulateStateMachine(current, 0, false);
    const next = skipped.states[1];
    assert.equal(skipped.tracks[next.track].metadata.uri, 'spotify:track:next');
    assert.equal(next.state_id, '_future_+future+next');

    const f = replacementFixture();
    const ref = { state_machine_id: skipped.state_machine_id, state_id: next.state_id, paused: false };
    const playing = await advanceMusic(f, ref, 'started_playing', 'active', 'song');
    const previous = { state_machine_id: 'active', state_id: 'song', paused: false };
    const change = f.command(previous);
    change.state_machine.tracks[0].metadata.uri = 'spotify:track:other-playlist';
    const switched = await f.socketCommand(previous, change);
    assert.ok(f.acceptedBySDK(switched.prev_state_ref, playing));
    assert.deepEqual(switched.state_machine, change.state_machine);
    const target = { state_machine_id: 'replacement', state_id: 'next-2', paused: false };
    await f.fetchState(target, 'started_playing');
    assert.deepEqual(f.requests.at(-1).body.state_ref, target);
});

test('incomplete future IDs pass through without overwriting the playback reference', async () => {
    const f = replacementFixture();
    for (const id of ['_future_++song', '_future_+machine+', '_future_+machine']) {
        const ref = { ...f.client, state_id: id };
        const updated = await advanceMusic(f, ref, 'started_playing', 'started', 'playing');
        assert.deepEqual(f.requests.at(-1).body.state_ref, ref);
        await f.fetchState(updated);
        assert.deepEqual(f.requests.at(-1).body.state_ref, updated);
    }
});

test('Pause after an ad and two music updates matches the SDK without conflict or reload', async () => {
    const f = replacementFixture();
    const started = await advanceMusic(f, f.client, 'started_playing', 'started', 'playing');
    const current = await advanceMusic(f, started, 'played_threshold_reached', 'threshold', 'active');
    const previous = { state_machine_id: 'threshold', state_id: 'active', paused: false };
    const pause = f.command(previous);
    pause.state_ref.paused = true;
    pause.state_machine.states[2].initial_playback_position = 191000;
    const received = await f.socketCommand(previous, pause);
    assert.ok(f.acceptedBySDK(received.prev_state_ref, current), 'SDK must accept the Pause predecessor');
    assert.equal(received.state_ref.paused, true);
    assert.deepEqual(received.state_machine, pause.state_machine);
    assert.equal(f.requests.length, 2);
});

test('outgoing reports follow the refreshed server state even when paused', async () => {
    const f = replacementFixture();
    const current = await advanceMusic(f, f.client, 'started_playing', 'started', 'playing');
    await f.fetchState({ ...current, paused: true }, 'pause');
    assert.deepEqual(f.requests.at(-1).body.state_ref,
        { state_machine_id: 'started', state_id: 'playing', paused: true });
    await f.fetchState(f.client, 'track_data_finalized');
    assert.deepEqual(f.requests.at(-1).body.state_ref, f.server);
});

test('a late finalization cannot replace the active Pause predecessor', async () => {
    const f = replacementFixture();
    const current = await advanceMusic(f, f.client, 'started_playing', 'started', 'playing');
    const previous = { state_machine_id: 'started', state_id: 'playing', paused: false };
    await advanceMusic(f, { ...f.client, state_id: '_future_+ended+old' }, 'track_data_finalized', 'started', 'playing');
    assert.ok(f.acceptedBySDK((await f.socketCommand(previous)).prev_state_ref, current));
    const paused = { ...previous, paused: true };
    assert.deepEqual((await f.socketCommand(paused)).prev_state_ref, paused);
});

test('internal state lookup follows the updated machine without changing another track', async () => {
    const f = replacementFixture();
    const current = await advanceMusic(f, f.client, 'started_playing', 'started', 'playing');
    await f.getStates(current.state_machine_id, current.state_id);
    assert.deepEqual(f.requests.at(-1).body.state_ref,
        { state_machine_id: 'started', state_id: 'playing', paused: false });
    await f.getStates(current.state_machine_id, '_future_+another+other');
    assert.deepEqual(f.requests.at(-1).body.state_ref,
        { state_machine_id: 'another', state_id: 'other', paused: false });
});
