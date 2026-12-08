import assert from 'node:assert/strict';
import { createHarness } from './helpers/harness.mjs';

const moduleFlag = process.argv.indexOf('--playwright-module');
const { origin, check, finish } = await createHarness({
  playwrightModule: moduleFlag >= 0 ? process.argv[moduleFlag + 1] : process.env.CF_MONITOR_PLAYWRIGHT_MODULE,
});

try {
  await check('main-path', 'login, dashboard and node detail', async (page, data) => {
    data.authenticated = false;
    const history = Array.from({ length: 3 }, (_, index) => ({
      time: new Date(Date.now() - (3 - index) * 60000).toISOString(),
      cpu: 20 + index, ram: 1024, ram_total: 2048, disk: 1024, disk_total: 4096,
      load: 0.5, temp: null, net_in: 0, net_out: 0,
    }));
    data.handlers.push(async ({ path, json }) => {
      if (path !== '/api/records/load') return false;
      await json(history);
      return true;
    });

    await page.goto(origin + '/login');
    await page.getByRole('textbox', { name: '用户名', exact: true }).fill('synthetic-owner');
    await page.locator('#login-password').fill('synthetic-password');
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await page.waitForURL(url => url.pathname === '/admin');
    await page.locator('.admin-node-card').getByText('Alpha Server', { exact: true }).waitFor();
    assert.equal(data.authenticated, true);
    assert.ok(data.calls.some(call => call.path === '/api/login' && call.method === 'POST'));

    await page.goto(origin + '/');
    const card = page.locator('#node-a');
    await card.locator('.rt-Badge').getByText('在线', { exact: true }).waitFor();
    await card.locator('.lp-metric').filter({ hasText: 'CPU' }).getByText('20%', { exact: true }).waitFor();
    await card.locator('.node-card-link').click();
    await page.waitForURL(url => url.pathname === '/instance/node-a');
    await page.getByRole('heading', { name: 'Alpha Server', exact: true }).waitFor();
    await page.getByText('采样 3 个点', { exact: true }).waitFor();
    await page.getByRole('region', { name: 'CPU', exact: true }).locator('.recharts-area-curve').waitFor();
    await page.getByRole('button', { name: '返回', exact: true }).click();
    await card.getByText('Alpha Server', { exact: true }).waitFor();
  });
} finally {
  await finish();
}
