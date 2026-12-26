import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
const stub = 'export default { sendNotification: async (s,body,options) => { globalThis.__deliveryOptions = options; return {statusCode:201}; }}';
const hook = registerHooks({resolve(name,ctx,next) {
  if (name === "web-push") return {url:"data:text/javascript,"+encodeURIComponent(stub),shortCircuit:true};
  return next(name,ctx);
}});
const { sendWebPush } = await import("../app/lib/push/sendWebPush.ts");
hook.deregister();
test("timely notifications set urgency without extending the life of market alerts",async t => {
  for (const [key,value] of Object.entries({
    NEXT_PUBLIC_VAPID_PUBLIC_KEY:"fixture",VAPID_PRIVATE_KEY:"fixture",VAPID_SUBJECT:"mailto:test@example.invalid",
  })) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  }
  t.after(() => { delete globalThis.__deliveryOptions; });
  for (const [tag,ttl,urgency] of [
    ["signalx-prime-1234",60,"high"],["signalx-buy-m",60,"high"],["signalx-result-m",60,"high"],
    ["signalx-price-target-t",60,"high"],["signalx-learning-2026-12-28",300,"high"],
    ["signalx-push-test",300,"high"],["signalx-general",60,"normal"],
  ]) {
    const response = await sendWebPush({endpoint:"https://invalid.invalid",auth:"fixture",p256dh:"fixture"},
      {title:"test",body:"",url:"/",tag});
    assert.equal(response.ok,true);
    assert.equal(globalThis.__deliveryOptions.TTL,ttl);
    assert.equal(globalThis.__deliveryOptions.urgency,urgency);
  }
});
