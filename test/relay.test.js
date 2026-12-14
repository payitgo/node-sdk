const test = require("node:test");
const assert = require("node:assert");
const http = require("node:http");
const { Payitgo, PayitgoError } = require("../dist");

const KEY = "8334dfeae25b9b200b75995e6e55cf8c3602120c1920bfef7a4ff8900b620881";
// A gateway key the way a merchant would paste it: it must never come back or be echoed.
const GATEWAY_KEY = "GW-AAAA-BBBB-CCCC-5678";

const RELAY = {
  enabled: true,
  livemode: true,
  url: "https://api.payitgo.co/relay/v1",
  key: {
    last4: "5678",
    set_at: "2026-12-01T09:30:00Z",
    next: { last4: "9abc", usable_at: "2026-12-15T10:00:00Z" },
  },
};

// Records each request and answers with the next queued [status, body].
async function fakeGateway(t) {
  const requests = [];
  const replies = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : undefined;
      requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      const [status, reply] = replies.shift() ?? [500, { error: "no reply queued" }];
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(reply));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const payitgo = new Payitgo(KEY, { baseUrl: `http://127.0.0.1:${server.address().port}/`, maxRetries: 0 });
  return { payitgo, requests, reply: (status, body) => replies.push([status, body]) };
}

test("relay.get reads the mode's relay, with the waiting key", async (t) => {
  const { payitgo, requests, reply } = await fakeGateway(t);
  reply(200, { relay: RELAY });
  const relay = await payitgo.relay.get();
  assert.equal(requests[0].method, "GET");
  assert.equal(requests[0].url, "/v1/relay");
  assert.equal(requests[0].headers.authorization, `Bearer ${KEY}`);
  assert.equal(requests[0].body, undefined);
  assert.deepEqual(relay, RELAY);
  assert.equal(relay.enabled, true);
  assert.equal(relay.url, "https://api.payitgo.co/relay/v1");
  assert.equal(relay.key.last4, "5678");
  assert.equal(relay.key.set_at, "2026-12-01T09:30:00Z");
  assert.equal(relay.key.next.last4, "9abc");
  assert.equal(relay.key.next.usable_at, "2026-12-15T10:00:00Z");
});

test("relay.get: a key with no waiting key has no next, a mode with no key has key null", async (t) => {
  const { payitgo, reply } = await fakeGateway(t);
  reply(200, { relay: { ...RELAY, key: { last4: "5678", set_at: "2026-12-01T09:30:00Z" } } });
  const kept = await payitgo.relay.get();
  assert.equal(kept.key.last4, "5678");
  assert.equal(kept.key.next, undefined);

  reply(200, { relay: { enabled: true, livemode: false, url: RELAY.url, key: null } });
  const none = await payitgo.relay.get();
  assert.equal(none.key, null);
  assert.equal(none.livemode, false);
});

test("relay.setKey puts the key and returns the relay", async (t) => {
  const { payitgo, requests, reply } = await fakeGateway(t);
  reply(200, { relay: RELAY });
  const relay = await payitgo.relay.setKey(GATEWAY_KEY);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, "PUT");
  assert.equal(requests[0].url, "/v1/relay/key");
  assert.equal(requests[0].headers.authorization, `Bearer ${KEY}`);
  assert.equal(requests[0].headers["content-type"], "application/json");
  assert.deepEqual(requests[0].body, { key: GATEWAY_KEY });
  assert.deepEqual(relay, RELAY);
  assert.equal(relay.key.next.usable_at, "2026-12-15T10:00:00Z");
  assert.equal(JSON.stringify(relay).includes(GATEWAY_KEY), false);
});

test("relay.setKey: a key used at once has no next", async (t) => {
  const { payitgo, reply } = await fakeGateway(t);
  reply(200, { relay: { ...RELAY, livemode: false, key: { last4: "5678", set_at: "2026-12-14T09:30:00Z" } } });
  const relay = await payitgo.relay.setKey(GATEWAY_KEY);
  assert.equal(relay.key.last4, "5678");
  assert.equal(relay.key.next, undefined);
});

test("relay.setKey refuses an empty key without a request, and never names the key", async (t) => {
  const { payitgo, requests } = await fakeGateway(t);
  for (const bad of ["", "   ", undefined, null, 42]) {
    await assert.rejects(payitgo.relay.setKey(bad), (e) => e instanceof PayitgoError && e.status === 400 && e.message === "payitgo: key is required");
  }
  assert.equal(requests.length, 0);
});

test("relay errors carry the API's message and status, and never the key", async (t) => {
  const { payitgo, reply } = await fakeGateway(t);
  const forbidden = "a read-only key cannot change the relay";
  reply(403, { error: forbidden });
  await assert.rejects(payitgo.relay.setKey(GATEWAY_KEY), (e) => {
    assert.ok(e instanceof PayitgoError);
    assert.equal(e.status, 403);
    assert.equal(e.message, forbidden);
    assert.equal(e.message.includes(GATEWAY_KEY), false);
    return true;
  });
  reply(403, { error: "a storefront's key cannot read the relay" });
  await assert.rejects(payitgo.relay.get(), (e) => e instanceof PayitgoError && e.status === 403);
  reply(400, { error: "your gateway did not accept the key" });
  await assert.rejects(payitgo.relay.setKey(GATEWAY_KEY), (e) => e instanceof PayitgoError && e.status === 400 && !e.message.includes(GATEWAY_KEY));
  reply(502, { error: "your gateway did not answer: try again in a moment" });
  await assert.rejects(payitgo.relay.setKey(GATEWAY_KEY), (e) => e instanceof PayitgoError && e.status === 502);
});
