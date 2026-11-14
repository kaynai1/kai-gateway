// Cloudflare Worker：每天定时请求网关的 /cron/checkin，把暂停中的 InstaBox 唤醒并签到。
// 环境变量：GW_URL（如 https://xxxx.instabox.run）、GW_CRON_TOKEN（与服务器上一致）
// wrangler.toml 里配 [triggers] crons = ["5 16 * * *", "5 2 * * *"]  // UTC，即北京时间 00:05 和 10:05（Qoder 10 点换日）
export default {
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(hit(env));
  },
  async fetch(_req, env) {
    return new Response(await hit(env));
  },
};
async function hit(env) {
  // 机器刚唤醒可能返回 503，重试几次
  for (let i = 0; i < 5; i++) {
    const r = await fetch(`${env.GW_URL}/cron/checkin`, { headers: { "x-cron-token": env.GW_CRON_TOKEN } });
    if (r.status !== 503 && r.status !== 409) return await r.text();
    await new Promise((s) => setTimeout(s, 15000));
  }
  return "gave up";
}
