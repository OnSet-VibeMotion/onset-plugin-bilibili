import { afterEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runOperation, validateRequest } from '../src/app';
import { AccountStore, newAccountID } from '../src/accounts';
import type { BrowserConnection, Page } from '../src/cdp';
import { AlreadyPublished, type preparePage } from '../src/prepare';

const roots: string[] = [];
function temp() { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onset-bilibili-app-')); roots.push(dir); return dir; }
afterEach(() => { for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
function setup() {
  const request = { project_root: temp(), data_dir: temp(), params: {} as Record<string, unknown>, settings: {}, browser: { endpoint: 'http://127.0.0.1:3210/', token: 'a'.repeat(64) } };
  const account = new AccountStore(request.data_dir).saveLoggedIn({ id: newAccountID(), name: '工作号', user_id: 'w1' }).account;
  const disconnect = vi.fn(), navigate = vi.fn(), close = vi.fn(async () => {}), forget = vi.fn(async () => ({}));
  const state = vi.fn(async () => ({ open: true, visible: true }));
  const evaluate = vi.fn(async (): Promise<unknown> => null);
  const prepare = vi.fn<typeof preparePage>(async () => []);
  const deps = {
    open: vi.fn(async () => ({ disconnect, state, close }) as unknown as BrowserConnection),
    page: vi.fn(async () => ({ navigate, evaluate, raw: vi.fn(), origin: 'https://member.bilibili.com' }) as unknown as Page),
    draft: vi.fn(async () => ({ title: '标题', content: '正文', tags: [], video: '/movie.mp4', covers: { '16:10': '/cover.png' }, videoHash: 'abc' })),
    prepare,
    avatar: vi.fn(async () => 'data:image/png;base64,iVBORw0KGgo='),
    sleep: vi.fn(async () => {}),
    bridge: vi.fn(() => ({ request: vi.fn(), forget, disconnect: vi.fn() })) as unknown as typeof import('../src/browser').connectBridge,
    loginTimeout: 60_000,
  };
  return { request, account, deps, disconnect, navigate, close, forget, state, evaluate };
}
it('账号列表给设置画卡片：头像、昵称、打开与移除；不打开浏览器、不写项目', async () => {
  const { request, deps, account } = setup();
  const listed = await runOperation('accounts', request, () => {}, deps);
  expect(deps.open).not.toHaveBeenCalled();
  expect(listed.items).toEqual([{ title: '工作号', detail: expect.stringMatching(/^登录于 /), actions: [
    { label: '打开', op: 'open_account', params: { account: account.id } },
    { label: '移除', op: 'remove_account', params: { account: account.id }, confirm: '移除「工作号」后要重新登录，确定吗？' },
  ] }]);
  expect(fs.readdirSync(request.project_root)).toEqual([]);
});
it('账号列表也给插件页面（onset.list）：编号、名字与头像，不含登录状态，不写项目', async () => {
  const { request, deps, account } = setup();
  const listed = await runOperation('accounts', request, () => {}, deps) as { accounts?: Record<string, unknown>[] };
  expect(listed.accounts).toEqual([{ id: account.id, name: '工作号', created_at: account.created_at }]);
  expect(fs.readdirSync(request.project_root)).toEqual([]);
});
it('一键登录：打开登录页，等用户登录好，读出昵称与头像记下来，关掉页面回到片场', async () => {
  const { request, deps, evaluate, close, navigate } = setup();
  request.project_root = '';
  evaluate.mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce({ name: 'B 站创作者', avatar: 'https://i0.hdslb.com/a.jpg', user_id: 'u9' });
  const result = await runOperation('login', request, () => {}, deps);
  expect(deps.open).toHaveBeenCalledWith('', expect.objectContaining({ label: '登录', hint: '请在下方登录 B 站，登录后会自动回到片场' }));
  expect(navigate).not.toHaveBeenCalled();
  expect(deps.avatar).toHaveBeenCalledWith('https://i0.hdslb.com/a.jpg');
  expect(result).toMatchObject({ status: 'logged_in', message: '已登录：B 站创作者' });
  expect(close).toHaveBeenCalledOnce();
  const store = new AccountStore(request.data_dir);
  expect(Object.fromEntries(store.list().map(a => [a.user_id, [a.name, a.avatar]]))).toEqual({
    w1: ['工作号', undefined],
    u9: ['B 站创作者', 'data:image/png;base64,iVBORw0KGgo='],
  });
});
it('同一个账号重新登录：换掉旧的那条', async () => {
  const { request, deps, evaluate } = setup();
  evaluate.mockResolvedValue({ name: '工作号改名', avatar: '', user_id: 'w1' });
  expect((await runOperation('login', request, () => {}, deps)).message).toBe('「工作号改名」重新登录好了');
  expect(new AccountStore(request.data_dir).list().map(a => a.name)).toEqual(['工作号改名']);
  expect(deps.avatar).not.toHaveBeenCalled();
});
it('用户收起登录页或一直不登录：不留半截账号，删掉新开的存储', async () => {
  const { request, deps, state, close, evaluate } = setup();
  state.mockResolvedValueOnce({ open: true, visible: true }).mockResolvedValueOnce({ open: true, visible: false });
  await expect(runOperation('login', request, () => {}, deps)).rejects.toThrow('返回片场时还没确认 B 站登录');
  expect(close).toHaveBeenCalledOnce();
  expect(new AccountStore(request.data_dir).list().map(a => a.name)).toEqual(['工作号']);
  expect(fs.readdirSync(path.join(request.data_dir, 'accounts')).filter(n => /^[0-9a-f-]{36}$/.test(n))).toHaveLength(1);
  // 页面还在加载、跳转中读不到也不算失败；超时才放弃。
  evaluate.mockRejectedValue(Error('Execution context was destroyed'));
  await expect(runOperation('login', request, () => {}, { ...deps, loginTimeout: -1 })).rejects.toThrow('十分钟');
});
it('移除账号：先请片场关掉它开着的页面，再删资料与登录状态', async () => {
  const { request, deps, account, forget } = setup();
  fs.mkdirSync(path.join(request.data_dir, 'web-sessions', account.id), { recursive: true });
  request.params = { account: account.id };
  expect((await runOperation('remove_account', request, () => {}, deps)).message).toBe('已移除「工作号」');
  expect(forget).toHaveBeenCalledWith(account.id);
  expect(fs.existsSync(path.join(request.data_dir, 'web-sessions', account.id))).toBe(false);
  expect(new AccountStore(request.data_dir).list()).toEqual([]);
});
it('上传操作最后交给用户，断开自动化连接而保留浏览器', async () => {
  const { request, account, deps, disconnect, evaluate } = setup();
  evaluate.mockResolvedValue({ user_id: account.user_id });
  request.params = { account: account.id };
  deps.prepare.mockImplementationOnce(async (_page, _draft, onProgress) => { onProgress(0.5, '正在上传'); return []; });
  const result = await runOperation('prepare', request, () => {}, deps);
  expect(result.status).toBe('ready_to_publish'); expect(disconnect).toHaveBeenCalledOnce();
  expect(deps.prepare).toHaveBeenCalledOnce();
  const state = JSON.parse(fs.readFileSync(path.join(request.project_root, 'production/bilibili/state.json'), 'utf8'));
  expect(state.status).toBe('ready_to_publish'); expect(state.account.id).toBe(account.id);
  expect(state.video_sha256).toBe('abc');
});
/** 准备操作里先读登录资料（与所选账号一致），前面可以排几次页面检查的结果。 */
function loggedIn(evaluate: ReturnType<typeof setup>['evaluate'], userId: string | undefined, ...first: unknown[]) {
  evaluate.mockResolvedValue({ user_id: userId });
  for (const value of first) evaluate.mockResolvedValueOnce(value);
}
it('视频交给 B 站页面后记下成片摘要，供下次续接', async () => {
  const { request, account, deps, evaluate } = setup(); request.params = { account: account.id };
  loggedIn(evaluate, account.user_id);
  deps.prepare.mockImplementationOnce(async (_page, _draft, _progress, options) => { options?.onUpload?.(); return []; });
  await runOperation('prepare', request, () => {}, deps);
  expect(deps.prepare.mock.calls[0][3]).toMatchObject({ resume: false, again: false });
  expect(new AccountStore(request.data_dir).lastUpload(account.id)).toBe('abc');
  expect(fs.readdirSync(request.project_root)).toEqual(['production']);
  expect(fs.readdirSync(path.join(request.data_dir, 'accounts', account.id))).toContain('upload.json');
});
it('窗口还停在同一个成片的编辑区时接着上次的上传，不跳回上传页', async () => {
  const { request, account, deps, navigate, evaluate, disconnect } = setup(); request.params = { account: account.id };
  new AccountStore(request.data_dir).recordUpload(account.id, 'abc');
  deps.open.mockResolvedValueOnce({ disconnect, reused: true } as unknown as BrowserConnection);
  loggedIn(evaluate, account.user_id, true, { state: 'uploading', text: '上传中 40%', percent: 40 });
  await runOperation('prepare', request, () => {}, deps);
  expect(navigate).not.toHaveBeenCalled();
  expect(deps.prepare.mock.calls[0][3]).toMatchObject({ resume: true });
});
it('插件没记过指纹时，编辑区里视频时长与成片对得上（例如在 B 站里点了「继续编辑」）也接着用', async () => {
  for (const [seconds, resumed] of [[531.466667, true], [301.739, false]] as const) {
    const { request, account, deps, navigate, evaluate, disconnect } = setup(); request.params = { account: account.id };
    deps.draft.mockResolvedValueOnce({ title: '标题', content: '正文', tags: [], video: '/movie.mp4', covers: {}, videoHash: 'abc', videoDuration: 531_467 } as never);
    deps.open.mockResolvedValueOnce({ disconnect, reused: true } as unknown as BrowserConnection);
    loggedIn(evaluate, account.user_id, true, { state: 'ready', text: '上传完成', percent: null }, seconds);
    await runOperation('prepare', request, () => {}, deps);
    expect(navigate).toHaveBeenCalledTimes(resumed ? 0 : 1);
    expect(deps.prepare.mock.calls[0][3]).toMatchObject({ resume: resumed });
  }
});
it('换了成片、页面已离开编辑区或上传失败时回到上传页重新上传', async () => {
  for (const [recorded, editor, state] of [['old', true, 'ready'], ['abc', false, 'ready'], ['abc', true, 'failed']] as const) {
    const { request, account, deps, navigate, evaluate, disconnect } = setup(); request.params = { account: account.id };
    new AccountStore(request.data_dir).recordUpload(account.id, recorded);
    deps.open.mockResolvedValueOnce({ disconnect, reused: true } as unknown as BrowserConnection);
    loggedIn(evaluate, account.user_id, ...(editor ? [editor, { state, text: '', percent: null }] : [editor]));
    await runOperation('prepare', request, () => {}, deps);
    expect(navigate).toHaveBeenCalledWith('https://member.bilibili.com/york/videoup');
    expect(deps.prepare.mock.calls[0][3]).toMatchObject({ resume: false });
  }
});
it('视频交给 B 站后才盖遮罩显示进度，登录与找上传入口时不盖；做完或失败都揭开', async () => {
  for (const fail of [false, true]) {
    const { request, account, deps, disconnect, evaluate } = setup(); request.params = { account: account.id };
    loggedIn(evaluate, account.user_id);
    const busy = vi.fn(async () => {}), idle = vi.fn(async () => {});
    deps.open.mockResolvedValueOnce({ disconnect, busy, idle } as unknown as BrowserConnection);
    deps.prepare.mockImplementationOnce(async (_page, _draft, onProgress, options) => {
      onProgress(0.1, '正在打开 B 站视频投稿页');
      expect(busy).not.toHaveBeenCalled();
      options?.onUpload?.();
      onProgress(0.4, '正在上传视频 57%，请保留 B 站窗口');
      if (fail) throw Error('B 站显示视频上传失败');
      return [];
    });
    const run = runOperation('prepare', request, () => {}, deps);
    if (fail) await expect(run).rejects.toThrow('上传失败'); else await run;
    expect(busy.mock.calls).toEqual([['正在上传视频', 0.2], ['正在上传视频 57%，请保留 B 站窗口', 0.4]]);
    expect(idle).toHaveBeenCalledOnce();
  }
});
it('B 站弹出验证时揭开遮罩交给用户，验证期间的进度不再盖上，验证完按最近的进度重新盖上', async () => {
  const { request, account, deps, disconnect, evaluate } = setup(); request.params = { account: account.id };
  loggedIn(evaluate, account.user_id);
  const calls: unknown[] = [];
  const busy = vi.fn(async (...args: unknown[]) => { calls.push(['busy', ...args]); }), idle = vi.fn(async () => { calls.push('idle'); });
  deps.open.mockResolvedValueOnce({ disconnect, busy, idle } as unknown as BrowserConnection);
  deps.prepare.mockImplementationOnce(async (_page, _draft, onProgress, options) => {
    options?.onUpload?.();
    onProgress(0.3, '正在上传视频 29%，请保留 B 站窗口');
    options?.onPause?.();
    onProgress(0.3, 'B 站要求验证：请在 B 站窗口完成验证，完成后自动继续');
    options?.onResume?.();
    onProgress(0.55, '正在填写标题、简介和标签');
    return [];
  });
  await runOperation('prepare', request, () => {}, deps);
  expect(calls).toEqual([
    ['busy', '正在上传视频', 0.2],
    ['busy', '正在上传视频 29%，请保留 B 站窗口', 0.3],
    'idle',
    ['busy', '正在上传视频 29%，请保留 B 站窗口', 0.3],
    ['busy', '正在填写标题、简介和标签', 0.55],
    'idle',
  ]);
});
it('续接上次的上传时一开始就盖遮罩；旧片场不认遮罩命令时照常完成', async () => {
  const { request, account, deps, evaluate, disconnect } = setup(); request.params = { account: account.id };
  new AccountStore(request.data_dir).recordUpload(account.id, 'abc');
  const busy = vi.fn(async () => { throw Error('网页操作无效'); }), idle = vi.fn(async () => { throw Error('网页操作无效'); });
  deps.open.mockResolvedValueOnce({ disconnect, reused: true, busy, idle } as unknown as BrowserConnection);
  loggedIn(evaluate, account.user_id, true, { state: 'uploading', text: '上传中', percent: null });
  await expect(runOperation('prepare', request, () => {}, deps)).resolves.toMatchObject({ status: 'ready_to_publish' });
  expect(busy).toHaveBeenCalledWith('接着上次的上传', 0.2);
  expect(idle).toHaveBeenCalledOnce();
});
it('成片已经投过时不算失败，状态写成 already_published；「仍然上传」带 again', async () => {
  const { request, account, deps, evaluate } = setup(); request.params = { account: account.id };
  loggedIn(evaluate, account.user_id);
  deps.prepare.mockRejectedValueOnce(new AlreadyPublished({ title: '标题', duration: 1000, time: 1795007766, state: '开放浏览', reviewing: false, is_private: false }));
  const result = await runOperation('prepare', request, () => {}, deps);
  expect(result).toMatchObject({ status: 'already_published', message: expect.stringContaining('已经投到这个 B 站账号了') });
  expect(JSON.parse(fs.readFileSync(path.join(request.project_root, 'production/bilibili/state.json'), 'utf8')).status).toBe('already_published');
  expect(deps.prepare.mock.calls[0][3]).toMatchObject({ again: false });
  request.params = { account: account.id, again: true };
  await runOperation('prepare', request, () => {}, deps);
  expect(deps.prepare.mock.calls[1][3]).toMatchObject({ again: true });
  request.params = { account: account.id, again: '1' };
  await runOperation('prepare', request, () => {}, deps);
  expect(deps.prepare.mock.calls[2][3]).toMatchObject({ again: true });
  expect(() => validateRequest({ ...request, params: { account: account.id, publish: '1' } })).toThrow('不支持参数 publish');
});
it('封面等操作失败时保留窗口并写失败状态，不冒充已填写', async () => {
  const { request, account, deps, disconnect, evaluate } = setup(); request.params = { account: account.id };
  evaluate.mockResolvedValue({ user_id: account.user_id });
  deps.prepare.mockRejectedValueOnce(Error('封面失败'));
  await expect(runOperation('prepare', request, () => {}, deps)).rejects.toThrow('封面失败');
  expect(disconnect).toHaveBeenCalledOnce();
  expect(JSON.parse(fs.readFileSync(path.join(request.project_root, 'production/bilibili/state.json'), 'utf8')).status).toBe('error');
});
it('先校验素材，再开浏览器，错误时不会上传', async () => {
  const { request, account, deps } = setup(); request.params = { account: account.id };
  deps.draft.mockRejectedValueOnce(Error('成片已变动'));
  await expect(runOperation('prepare', request, () => {}, deps)).rejects.toThrow('成片已变动');
  expect(deps.open).not.toHaveBeenCalled();
});
it('没打开项目且未传 video 时账号操作不写任何项目；上传给出明确提示', async () => {
  const { request, deps, account, state } = setup();
  state.mockResolvedValue({ open: true, visible: false });
  const project = request.project_root;
  request.project_root = '';
  request.params = { account: account.id };
  await runOperation('open_account', request, () => {}, deps);
  await expect(runOperation('prepare', request, () => {}, deps)).rejects.toThrow('请先打开片场项目，或直接传入视频路径（video）进行独立上传');
  expect(fs.readdirSync(project)).toEqual([]);
  expect(deps.draft).not.toHaveBeenCalled();
});
it('无项目直传：传 video 时不依赖 project_root，状态写入 data_dir/standalone-state.json', async () => {
  const { request, deps, account, disconnect, evaluate } = setup();
  loggedIn(evaluate, account.user_id);
  const project = request.project_root;
  const mediaDir = temp();
  const video = path.join(mediaDir, 'solo.mp4');
  const cover = path.join(mediaDir, 'solo.jpg');
  fs.writeFileSync(video, 'solo-video-content');
  fs.writeFileSync(cover, 'solo-cover-content');
  request.project_root = '';
  request.params = { account: account.id, video, cover, title: '独立 B 站视频', content: '无项目直传简介', tags: 'AI,效率', again: true };
  const result = await runOperation('prepare', request, () => {}, deps);
  expect(result).toMatchObject({ status: 'ready_to_publish', video_sha256: expect.stringMatching(/^[a-f0-9]{64}$/) });
  expect(disconnect).toHaveBeenCalledOnce();
  expect(deps.draft).not.toHaveBeenCalled();
  expect(deps.prepare).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ title: '独立 B 站视频', content: '无项目直传简介', tags: ['AI', '效率'], video: fs.realpathSync(video), covers: { '16:10': fs.realpathSync(cover) } }),
    expect.any(Function),
    expect.objectContaining({ again: true }),
  );
  expect(fs.readdirSync(project)).toEqual([]);
  const standalone = JSON.parse(fs.readFileSync(path.join(request.data_dir, 'standalone-state.json'), 'utf8'));
  expect(standalone).toMatchObject({ status: 'ready_to_publish', mode: 'projectless', operation: 'prepare', account: { id: account.id, name: account.name }, video_sha256: result.video_sha256 });
});
it('无项目直传失败时记录 error 到 standalone-state.json，不崩溃也不写项目目录', async () => {
  const { request, deps, account, evaluate } = setup();
  loggedIn(evaluate, account.user_id);
  const mediaDir = temp();
  const video = path.join(mediaDir, 'solo.mp4');
  fs.writeFileSync(video, 'solo-video');
  request.project_root = '';
  request.params = { account: account.id, video, title: '失败测试' };
  deps.prepare.mockRejectedValueOnce(Error('独立上传失败'));
  await expect(runOperation('prepare', request, () => {}, deps)).rejects.toThrow('独立上传失败');
  const standalone = JSON.parse(fs.readFileSync(path.join(request.data_dir, 'standalone-state.json'), 'utf8'));
  expect(standalone).toMatchObject({ status: 'error', message: '独立上传失败', mode: 'projectless' });
});
it('打开指定账号，只打开页面，不读取项目视频', async () => {
  const { request, account, deps, state } = setup(); request.params = { account: account.id };
  state.mockResolvedValue({ open: true, visible: false });
  await runOperation('open_account', request, () => {}, deps);
  expect(deps.draft).not.toHaveBeenCalled(); expect(deps.prepare).not.toHaveBeenCalled();
});
it('拒绝不合法协议输入、未知操作和自动发布要求', async () => {
  for (const input of [null, [], {}, { project_root: '../bad', data_dir: '/tmp' },
    { project_root: '/tmp', data_dir: '/tmp', params: { auto_publish: true } },
    { project_root: '/tmp', data_dir: '/tmp', params: { name: '手填的备注' } },
    { project_root: '/tmp', data_dir: '/tmp', params: { account: 3 } },
    { project_root: '/tmp', data_dir: '/tmp', params: { again: 123 } },
    { project_root: '/tmp', data_dir: '/tmp', params: { content: 'bad\0text' } },
    { project_root: '/tmp', data_dir: '/tmp', browser: { endpoint: 'https://remote.example/', token: 'secret' } },
  ]) expect(() => validateRequest(input)).toThrow();
  expect(validateRequest({ project_root: '', data_dir: '/tmp', params: { account: 'a1', again: true, video: '/v.mp4', cover: '/c.jpg', title: '标题', content: '字'.repeat(1500), tags: 'AI,视频' } }).params.again).toBe(true);
  const { request, deps } = setup();
  await expect(runOperation('publish', request, () => {}, deps)).rejects.toThrow('操作');
  expect(deps.open).not.toHaveBeenCalled();
});

it('重新打开账号保留用户修改过的页面，不跳回首页', async () => {
  const { request, account, deps, navigate } = setup();
  request.params = { account: account.id };
  deps.open.mockResolvedValueOnce({ disconnect: vi.fn(), reused: true } as unknown as BrowserConnection);
  await runOperation('open_account', request, () => {}, deps);
  expect(navigate).not.toHaveBeenCalled();
});
it('旧客户端缺内嵌页面连接时明确报错，不启动外部浏览器', async () => {
  const { request, account } = setup();
  request.params = { account: account.id };
  await expect(runOperation('open_account', { ...request, browser: undefined })).rejects.toThrow(/更新片场/);
});

it('登录成功后等待资料加载，再保存昵称和头像', async () => {
  const { request, deps, evaluate } = setup();
  evaluate.mockResolvedValueOnce({ name: '', avatar: '', user_id: 'u9' })
    .mockResolvedValueOnce({ name: 'B 站创作者', avatar: '', user_id: 'u9' })
    .mockResolvedValueOnce({ name: '', avatar: 'https://i0.hdslb.com/avatar.png', user_id: 'u9' });
  expect((await runOperation('login', request, () => {}, deps)).account).toMatchObject({
    name: 'B 站创作者', user_id: 'u9', avatar: 'data:image/png;base64,iVBORw0KGgo=',
  });
  expect(evaluate).toHaveBeenCalledTimes(3);
});
it('已登录但始终没有昵称，不保存占位账号并清理临时会话', async () => {
  const { request, deps, evaluate, forget } = setup();
  evaluate.mockResolvedValue({ name: '', avatar: '', user_id: 'u9' });
  await expect(runOperation('login', request, () => {}, deps)).rejects.toThrow('昵称');
  expect(new AccountStore(request.data_dir).list().map(a => a.name)).toEqual(['工作号']);
  expect(forget).toHaveBeenCalledOnce();
});
it('打开旧账号时刷新昵称和头像，沿用现有会话编号', async () => {
  const { request, account, deps, evaluate } = setup();
  request.params = { account: account.id };
  evaluate.mockResolvedValue({ name: '工作号新昵称', avatar: 'https://i0.hdslb.com/a.jpg', user_id: 'w1' });
  const result = await runOperation('open_account', request, () => {}, deps);
  const expected = { ...account, name: '工作号新昵称', avatar: 'data:image/png;base64,iVBORw0KGgo=' };
  expect(result.account).toEqual(expected);
  expect(new AccountStore(request.data_dir).get(account.id)).toEqual(expected);
});
it('在打开的原账号窗口里重新登录后，自动更新同一个账号', async () => {
  const { request, account, deps, evaluate, close, forget, navigate } = setup();
  request.params = { account: account.id };
  evaluate.mockResolvedValueOnce(null).mockRejectedValueOnce(Error('页面正在跳转')).mockResolvedValueOnce(null)
    .mockResolvedValue({ name: '重新登录的工作号', avatar: 'https://i0.hdslb.com/a.jpg', user_id: 'w1' });
  const result = await runOperation('open_account', request, () => {}, deps);
  expect(result).toMatchObject({ status: 'login_refreshed', account: { ...account, name: '重新登录的工作号' } });
  expect(new AccountStore(request.data_dir).list()).toEqual([result.account]);
  expect(deps.open).toHaveBeenCalledExactlyOnceWith(expect.any(String), expect.objectContaining({ account: account.id }));
  expect(close).not.toHaveBeenCalled();
  expect(forget).not.toHaveBeenCalled();
  expect(navigate).not.toHaveBeenCalled();
});
it('收起账号窗口时结束登录检查并保留原账号和浏览器会话', async () => {
  const { request, account, deps, state, close, forget } = setup();
  request.params = { account: account.id };
  state.mockResolvedValueOnce({ open: true, visible: true }).mockResolvedValue({ open: true, visible: false });
  expect(await runOperation('open_account', request, () => {}, deps)).toMatchObject({ status: 'login_pending', account });
  expect(new AccountStore(request.data_dir).get(account.id)).toEqual(account);
  expect(close).not.toHaveBeenCalled();
  expect(forget).not.toHaveBeenCalled();
});
it('打开旧账号看到其他用户时，保留原来的账号资料', async () => {
  const { request, account, deps, evaluate } = setup();
  request.params = { account: account.id };
  evaluate.mockResolvedValue({ name: '其他用户', avatar: 'https://i0.hdslb.com/a.jpg', user_id: 'other' });
  await expect(runOperation('open_account', request, () => {}, deps)).rejects.toThrow('当前登录的 B 站账号与「工作号」不同');
  expect(new AccountStore(request.data_dir).get(account.id)).toEqual(account);
  expect(deps.avatar).not.toHaveBeenCalled();
});
it('旧账号缺少 UID，头像暂未载入时仍记录已确认的昵称与 UID', async () => {
  const { request, deps, evaluate } = setup();
  const store = new AccountStore(request.data_dir);
  const account = store.saveLoggedIn({ id: newAccountID(), name: '旧账号' }).account;
  request.params = { account: account.id };
  evaluate.mockResolvedValueOnce({ name: '已确认的昵称', avatar: '', user_id: 'u9' });
  await runOperation('open_account', request, () => {}, deps);
  expect(store.get(account.id)).toEqual({ ...account, name: '已确认的昵称', user_id: 'u9' });
  expect(deps.avatar).not.toHaveBeenCalled();
});
it('打开账号时只有 UID，应提示资料还未刷新', async () => {
  const { request, account, deps, evaluate } = setup();
  request.params = { account: account.id };
  evaluate.mockResolvedValue({ name: '', avatar: '', user_id: account.user_id });
  expect(await runOperation('open_account', request, () => {}, deps)).toMatchObject({
    status: 'profile_pending', account,
  });
});

it('上传前发现浏览器切换了账号时停止', async () => {
  const { request, account, deps, evaluate } = setup();
  request.params = { account: account.id };
  evaluate.mockResolvedValue({ user_id: 'other', name: '其他用户', avatar: '' });
  await expect(runOperation('prepare', request, () => {}, deps)).rejects.toThrow(/当前登录的 B 站账号/);
  expect(deps.prepare).not.toHaveBeenCalled();
});

it('返回片场时确认跳转中的登录，保存已登录账号', async () => {
  const { request, deps, evaluate, state, close, forget } = setup();
  state.mockResolvedValueOnce({ open: true, visible: true }).mockResolvedValue({ open: true, visible: false });
  evaluate.mockResolvedValueOnce(null).mockResolvedValueOnce(null)
    .mockResolvedValueOnce({ name: '扫码账号', user_id: 'u9', avatar: '' });
  expect(await runOperation('login', request, () => {}, deps)).toMatchObject({
    status: 'logged_in', account: { name: '扫码账号', user_id: 'u9' },
  });
  expect(close).toHaveBeenCalledOnce();
  expect(forget).not.toHaveBeenCalled();
});
