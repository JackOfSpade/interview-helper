import assert from 'node:assert/strict';
import { EventEmitter, getEventListeners } from 'node:events';
import { PassThrough } from 'node:stream';
import { fetchOfficialPosting, isPublicOfficialAddress, OFFICIAL_FETCH_MAX_BYTES } from '../../electron/ipc/officialPostingFetch.js';

const publicLookup = async () => [{ address: '1.1.1.1', family: 4 }];
function transport(pages, requests = []) {
  return (url, options, callback) => {
    const req = new EventEmitter(); req.destroy = () => {}; req.end = () => queueMicrotask(() => {
      options.lookup(url.hostname, {}, (error, address, family) => {
        assert.equal(error, null); requests.push({ url: url.href, address, family, options });
        const page = pages.shift();
        if (!page) { req.emit('error', new Error('unexpected request')); return; }
        const response = new PassThrough(); response.statusCode = page.status || 200;
        response.headers = { 'content-type': 'text/html; charset=utf-8', ...page.headers };
        callback(response);
        if (page.pending) return;
        for (const chunk of page.chunks || [page.body || 'posting']) response.write(chunk);
        response.end();
      });
    });
    return req;
  };
}

export default [
  {
    name: 'Official posting fetch never follows a redirect to plain HTTP',
    async run() {
      await assert.rejects(fetchOfficialPosting('https://careers.northwind.test/', { lookup: publicLookup,
        request: transport([{ status: 302, headers: { location: 'http://careers.northwind.test/us/' } }]) }), { code: 'unsafe-url' });
    },
  },
  {
    name: 'Official posting fetch reads documents only: scripts, stylesheets, images and binaries are refused',
    async run() {
      for (const type of ['application/javascript', 'text/javascript', 'text/css', 'text/plain', 'image/svg+xml', 'application/octet-stream']) {
        await assert.rejects(fetchOfficialPosting('https://careers.northwind.test/asset', { lookup: publicLookup,
          request: transport([{ body: 'x', headers: { 'content-type': type } }]) }), { code: 'unsupported-content-type' }, type);
      }
    },
  },
  {
    name: 'Official posting HTTP failures report a gone posting apart from every other status',
    async run() {
      for (const [status, code] of [[401, 'fetch-failed'], [403, 'fetch-failed'], [429, 'fetch-failed'], [503, 'fetch-failed'], [404, 'closed'], [410, 'closed']]) {
        await assert.rejects(fetchOfficialPosting('https://careers.northwind.test/job', {
          lookup: publicLookup, request: transport([{ status }]),
        }), { code });
      }
    },
  },
  {
    name: 'Official posting DNS and transport failures expose no raw errors and keep cancellation distinct',
    async run() {
      let requests = 0;
      await assert.rejects(fetchOfficialPosting('https://careers.northwind.test/job', {
        lookup: async () => { throw Object.assign(new Error('private resolver details'), { code: 'ENOTFOUND' }); },
        request: () => { requests += 1; throw new Error('must not request after failed DNS'); },
      }), error => {
        assert.equal(error.code, 'fetch-failed');
        assert.doesNotMatch(error.message, /private resolver details/u); return true;
      });
      assert.equal(requests, 0);
      for (const failure of ['request-throw', 'request-error', 'response-error', 'response-aborted', 'response-close']) {
        const request = (_url, _options, callback) => {
          if (failure === 'request-throw') throw new Error('private transport details');
          const req = new EventEmitter(); req.destroy = () => {};
          req.end = () => queueMicrotask(() => {
            if (failure === 'request-error') { req.emit('error', new Error('private transport details')); return; }
            const response = new PassThrough(); response.statusCode = 200; response.headers = { 'content-type': 'text/html' };
            callback(response); response.write('partial');
            if (failure === 'response-error') response.emit('error', new Error('private transport details'));
            else if (failure === 'response-aborted') response.emit('aborted');
            else response.destroy();
          });
          return req;
        };
        await assert.rejects(fetchOfficialPosting('https://careers.northwind.test/job', { lookup: publicLookup, request }), error => {
          assert.equal(error.code, 'fetch-failed', failure);
          assert.doesNotMatch(error.message, /private transport details/u); return true;
        });
      }
      const controller = new AbortController();
      const pending = fetchOfficialPosting('https://careers.northwind.test/job', {
        lookup: () => new Promise(() => {}), signal: controller.signal,
      });
      controller.abort();
      await assert.rejects(pending, error => {
        assert.equal(error.code, 'worker-aborted'); return true;
      });
      assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
    },
  },
  {
    name: 'Official posting fetch pins every validated DNS hop and preserves TLS hostname through redirects',
    async run() {
      const requests = []; const hosts = [];
      const result = await fetchOfficialPosting('https://careers.northwind.test/role', {
        lookup: async host => { hosts.push(host); return [{ address: hosts.length === 1 ? '1.1.1.1' : '8.8.8.8', family: 4 }]; },
        request: transport([{ status: 302, headers: { location: 'https://jobs.northwind.test/position' } }, { body: '<main>Raw posting</main>' }], requests),
      });
      assert.deepEqual(hosts, ['careers.northwind.test', 'jobs.northwind.test']);
      assert.deepEqual(requests.map(row => row.address), ['1.1.1.1', '8.8.8.8']);
      assert.equal(requests[0].url, 'https://careers.northwind.test/role');
      assert.equal(requests[0].options.agent, false);
      assert.equal(result.body, '<main>Raw posting</main>');
      assert.equal(result.url, 'https://jobs.northwind.test/position');
    },
  },
  {
    name: 'Official posting fetch rejects internal addresses, credentials, non-HTTPS, LinkedIn and hostile redirect hops',
    async run() {
      for (const ip of ['0.0.0.0', '10.1.2.3', '127.1.2.3', '169.254.1.2', '172.16.2.1', '192.168.1.1', '100.64.0.1', '224.0.0.1', '::1', '::ffff:127.0.0.1', 'fe80::1', 'fc00::1',
        '192.0.0.1', '192.0.2.1', '192.88.99.2', '198.51.100.1', '203.0.113.1', '2001::1', '2001:0::1', '2001:2::1', '2001:db8::1', '2002::1', '3fff::1', '3fff:fff::1']) {
        assert.equal(isPublicOfficialAddress(ip), false, ip);
      }
      assert.equal(isPublicOfficialAddress('2606:4700:4700::1111'), true);
      assert.equal(isPublicOfficialAddress('2001:4860:4860::8888'), true);
      for (const url of ['http://northwind.test/job', 'https://user:pass@northwind.test/job', 'https://127.0.0.1/job', 'https://[::1]/job', 'https://www.linkedin.com/jobs/view/123',
        'https://www.linkedin.com./jobs/view/123', 'https://linkedin.com./jobs/view/123', 'https://northwind.test:8443/job']) {
        await assert.rejects(fetchOfficialPosting(url, { lookup: publicLookup, request: () => { throw new Error('must not request'); } }), /unsafe-(?:url|address)/u);
      }
      await assert.rejects(fetchOfficialPosting('https://careers.northwind.test/job', {
        lookup: async () => [{ address: '1.1.1.1', family: 4 }, { address: '10.0.0.1', family: 4 }],
      }), /unsafe-address/u);
      await assert.rejects(fetchOfficialPosting('https://careers.northwind.test/job', {
        lookup: publicLookup, request: transport([{ status: 302, headers: { location: 'https://169.254.169.254/latest' } }]),
      }), /unsafe-address/u);
    },
  },
  {
    name: 'Official posting fetch aborts oversize streams, bad MIME and encoding, expired deadlines, loops and cancellation',
    async run() {
      await assert.rejects(fetchOfficialPosting('https://user:pass@careers.northwind.test/job', {
        lookup: publicLookup, request: () => { throw new Error('must not request credentials'); },
      }), { code: 'unsafe-url' });
      const fetchPage = page => fetchOfficialPosting('https://careers.northwind.test/job', { lookup: publicLookup, request: transport([page]) });
      await assert.rejects(fetchPage({ chunks: [Buffer.alloc(OFFICIAL_FETCH_MAX_BYTES), Buffer.from('x')] }), /oversize/u);
      await assert.rejects(fetchPage({ headers: { 'content-length': OFFICIAL_FETCH_MAX_BYTES + 1 } }), /oversize/u);
      await assert.rejects(fetchPage({ headers: { 'content-type': 'application/pdf' } }), /unsupported-content-type/u);
      await assert.rejects(fetchPage({ headers: { 'content-encoding': 'gzip' } }), /unsupported-content-type/u);
      await assert.rejects(fetchPage({ chunks: [Buffer.from([0xc3, 0x28])] }), /invalid-text/u);
      await assert.rejects(fetchPage({ body: '\0' }), /invalid-text/u);
      await assert.rejects(fetchPage({ body: 'Posting\u001b[2Jtext' }), /invalid-text/u);
      await assert.rejects(fetchPage({ status: 410 }), /closed/u);
      await assert.rejects(fetchOfficialPosting('https://careers.northwind.test/job', {
        lookup: publicLookup, request: transport(Array.from({ length: 6 }, () => ({ status: 302, headers: { location: '/again' } }))),
      }), /unsafe-url/u);
      let clock = 0;
      await assert.rejects(fetchOfficialPosting('https://careers.northwind.test/job', { now: () => { clock += 16_000; return clock; } }), /fetch-timeout/u);
      const controller = new AbortController();
      const pending = fetchOfficialPosting('https://careers.northwind.test/job', {
        lookup: () => new Promise(() => {}), signal: controller.signal,
      });
      controller.abort(); await assert.rejects(pending, /worker-aborted/u);
    },
  },
  {
    name: 'Official posting fetch rechecks the DNS deadline and destroys canceled or prematurely closed streams with no retained caller abort listener',
    async run() {
      let clock = 0; let requests = 0;
      await assert.rejects(fetchOfficialPosting('https://careers.northwind.test/job', {
        now: () => clock,
        lookup: async () => { clock = 15_000; return publicLookup(); },
        request: () => { requests += 1; throw new Error('deadline must precede transport'); },
      }), /fetch-timeout/u);
      assert.equal(requests, 0);
      for (const canceled of [true, false]) {
        const controller = new AbortController(); let response; let destroys = 0;
        const request = (_url, _options, callback) => {
          const req = new EventEmitter(); req.destroy = () => { destroys += 1; };
          req.end = () => queueMicrotask(() => {
            response = new PassThrough(); response.statusCode = 200; response.headers = { 'content-type': 'text/html' };
            callback(response); response.write('partial');
            if (canceled) controller.abort(); else response.destroy();
          });
          return req;
        };
        await assert.rejects(fetchOfficialPosting('https://careers.northwind.test/job', { lookup: publicLookup, request, signal: controller.signal }),
          canceled ? /worker-aborted/u : /fetch-failed/u);
        assert.equal(response.destroyed, true); assert.equal(destroys, 1);
        assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
      }
      const requestsAtCap = [];
      const atCap = await fetchOfficialPosting('https://careers.northwind.test/job', {
        lookup: publicLookup,
        request: transport([...Array.from({ length: 5 }, () => ({ status: 302, headers: { location: '/next' } })), { body: 'At the redirect cap.' }], requestsAtCap),
      });
      assert.equal(atCap.body, 'At the redirect cap.'); assert.equal(requestsAtCap.length, 6);
    },
  },
];
