// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
'use strict';

const net = require('net');

// An empty request list listens for the status sent on connection.
module.exports = function request(sock, list, want = m => /-reply$/.test(m.ev)) {
    return new Promise((resolve, reject) => {
        const s = net.connect(sock), replies = [];
        const timer = setTimeout(() => {
            s.destroy();
            reject(new Error('no replies to ' + JSON.stringify(list)));
        }, 5000);
        let buf = '';
        s.setEncoding('utf8');
        s.on('connect', () => {
            if (list.length) s.write(list.map(o => JSON.stringify(o) + '\n').join(''));
        });
        s.on('data', d => {
            buf += d;
            const lines = buf.split('\n');
            buf = lines.pop();
            for (const line of lines) {
                let m;
                try { m = JSON.parse(line); } catch (e) { continue; }
                if (!m || !want(m)) continue;
                replies.push(m);
                if (replies.length === (list.length || 1)) {
                    clearTimeout(timer);
                    s.end();
                    resolve(replies);
                    return;
                }
            }
        });
        s.on('error', e => { clearTimeout(timer); reject(e); });
    });
};

module.exports.client = function client(sock, { interval, latest }) {
    const s = net.connect(sock), msgs = [];
    let buf = '';
    s.setEncoding('utf8');
    s.on('data', d => {
        buf += d;
        const lines = buf.split('\n');
        buf = lines.pop();
        for (const line of lines) {
            try { msgs.push(JSON.parse(line)); } catch (e) { /* not ours */ }
        }
    });
    async function wait(what, test, from = 0) {
        for (let t = 0; t < 8000; t += interval) {
            const matches = msgs.slice(from).filter(test);
            if (matches.length) return matches[latest ? matches.length - 1 : 0];
            await new Promise(resolve => setTimeout(resolve, interval));
        }
        throw new Error('no ' + what);
    }
    return { s, msgs, wait };
};
