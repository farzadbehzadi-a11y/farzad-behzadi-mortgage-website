// Unit test for api/contact.js: RAS Lend first, email as the backup. No network, no browser.
const assert = require('node:assert/strict');
const { createHandler } = require('../api/contact.js');

const valid = {
  fullName: 'Mina Rahimi',
  email: 'mina@example.test',
  phone: '(604) 555-0177',
  message: 'Renewal in March',
  consent: true,
  consentText: 'I agree…',
  consentAt: '2026-12-14T04:00:00.000Z',
  submissionId: 'abc-123'
};

function fakeRes() {
  return {
    statusCode: 0, body: null, headers: {},
    setHeader(k, v) { this.headers[k] = v; },
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; }
  };
}

/** fetch stub: answers in order from `replies`, records every call. */
function fakeFetch(replies) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    const r = replies.shift();
    if (r instanceof Error) throw r;
    return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.json || {} };
  };
  fn.calls = calls;
  return fn;
}

async function run(body, env, replies) {
  const fetchImpl = fakeFetch(replies);
  const res = fakeRes();
  const origError = console.error;
  console.error = () => {};
  try {
    await createHandler({ env, fetchImpl })({ method: 'POST', body }, res);
  } finally {
    console.error = origError;
  }
  return { res, calls: fetchImpl.calls };
}

const ENV = { RAS_LEND_API_KEY: 'rl_test', RESEND_API_KEY: 're_test' };

(async () => {
  {
    const { res, calls } = await run(valid, ENV, [{ status: 202 }]);
    assert.equal(res.statusCode, 200);
    assert.equal(calls.length, 1, 'no email when RAS Lend accepts');
    assert.equal(calls[0].url, 'https://ras-lend.vercel.app/api/v1/leads');
    assert.equal(calls[0].headers.Authorization, 'Bearer rl_test');
    assert.deepEqual(calls[0].body, {
      name: 'Mina Rahimi',
      email: 'mina@example.test',
      phone: '(604) 555-0177',
      message: 'Renewal in March',
      source: 'WEBSITE',
      externalId: 'site-abc-123',
      consents: ['CALL', 'AUTOMATED_CALL', 'SMS', 'EMAIL'].map((channel) => ({ channel, text: 'I agree…', source: 'website:/#contact' }))
    });
    console.log('PASS: sends the lead to RAS Lend');
  }
  {
    const { res, calls } = await run(valid, ENV, [{ status: 200 }]);
    assert.equal(res.statusCode, 200);
    assert.equal(calls.length, 1);
    console.log('PASS: a duplicate (200) counts as delivered');
  }
  {
    const { res, calls } = await run(valid, ENV, [{ status: 422, json: { issues: [{ path: 'phone' }] } }, { status: 202 }]);
    assert.equal(res.statusCode, 200);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].body.phone, undefined);
    assert.equal(calls[1].body.message, 'Renewal in March\n\nPhone (as typed): (604) 555-0177');
    console.log('PASS: an unreadable phone is moved into the message instead of losing the lead');
  }
  {
    const { res, calls } = await run(valid, ENV, [{ status: 500 }, { status: 200 }]);
    assert.equal(res.statusCode, 200);
    assert.equal(calls[1].url, 'https://api.resend.com/emails');
    assert.equal(calls[1].headers.Authorization, 'Bearer re_test');
    assert.deepEqual(calls[1].body.to, ['farzad@behzadilending.ca']);
    assert.equal(calls[1].body.reply_to, 'mina@example.test');
    assert.match(calls[1].body.text, /Renewal in March/);
    console.log('PASS: emails Farzad when RAS Lend fails');
  }
  {
    const { res, calls } = await run({ ...valid, message: '<script>x</script>' }, ENV, [new Error('network down'), { status: 200 }]);
    assert.equal(res.statusCode, 200);
    assert.doesNotMatch(calls[1].body.html, /<script>/);
    console.log('PASS: a network error falls back to email, and the email HTML is escaped');
  }
  {
    const { res, calls } = await run(valid, { RESEND_API_KEY: 're_test' }, [{ status: 200 }]);
    assert.equal(res.statusCode, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://api.resend.com/emails');
    console.log('PASS: without a RAS Lend key it goes straight to email');
  }
  {
    const { res } = await run(valid, ENV, [{ status: 500 }, { status: 500 }]);
    assert.equal(res.statusCode, 502);
    console.log('PASS: 502 only when both fail');
  }
  {
    const { res, calls } = await run({ ...valid, consent: false }, ENV, []);
    assert.equal(res.statusCode, 400);
    assert.equal(calls.length, 0);
    const missing = await run({ ...valid, email: '' }, ENV, []);
    assert.equal(missing.res.statusCode, 400);
    console.log('PASS: rejects a submission without consent or email');
  }
  {
    const res = fakeRes();
    await createHandler({ env: ENV, fetchImpl: fakeFetch([]) })({ method: 'GET' }, res);
    assert.equal(res.statusCode, 405);
    console.log('PASS: POST only');
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
